import { MongoMemoryReplSet, MongoMemoryServer } from 'mongodb-memory-server';

// Coupled to the exact wording `mongodb-memory-server-core` emits for a port
// collision (`MongoInstance.ts`). A major version bump can change the message;
// then this regex stops matching and the wrapper degrades to a passthrough (the
// flake returns, but no real error is masked). Revisit on any major upgrade.
const PORT_IN_USE_PATTERN = /Port "\d*" already in use/i;
const MAX_START_ATTEMPTS = 5;
const RETRY_BACKOFF_MS = 50;

const isPortInUseError = (error: unknown): boolean => error instanceof Error && PORT_IN_USE_PATTERN.test(error.message);

const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

// Growing backoff with jitter: a fresh port is chosen on the next attempt, but
// jitter desynchronises workers that lost the race together so they don't retry
// in lockstep (the standard retry-storm mitigation).
const backoffMs = (attempt: number) => RETRY_BACKOFF_MS * attempt + Math.floor(Math.random() * RETRY_BACKOFF_MS);

/**
 * Bounded retry wrapper around a `mongodb-memory-server` factory (standalone or replica set) to
 * absorb the ephemeral-port race under parallel test execution.
 *
 * The library picks a free port then spawns `mongod` to bind it. That check-then-bind is racy:
 * when many suites start `mongod` concurrently, two workers can be handed the same just-freed
 * port and the loser dies with `Port "<n>" already in use`. The library has no retry. Each retry
 * re-runs the factory (fresh port selection), so a collision does not recur on the next attempt.
 * Only port-in-use is retried; every other startup error surfaces at once so real problems are
 * never masked - note that replica-set-specific failures (init or election timeout) are therefore
 * NOT retried and surface immediately.
 */
const withPortRetry = async <T>(start: () => Promise<T>): Promise<T> => {
  let lastError: unknown;

  for (let attempt = 1; attempt <= MAX_START_ATTEMPTS; attempt++) {
    try {
      return await start();
    } catch (error) {
      if (!isPortInUseError(error)) {
        throw error;
      }
      lastError = error;
      if (attempt < MAX_START_ATTEMPTS) {
        await delay(backoffMs(attempt));
      }
    }
  }

  throw lastError;
};

/**
 * Time budget for every test and hook in a suite that boots a real mongod through the factories
 * below. Declare it once per file, right after the imports:
 *
 *   vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });
 *
 * Both keys matter - mongod boots in a hook, and a `describe` option covers only tests. Prefer
 * this over per-test/per-hook third arguments: one lever per file, and no literal left behind to
 * silently pin a suite back to the old budget.
 *
 * The unit-test defaults these suites otherwise inherit are too tight for them. Booting mongod
 * costs an unavoidable cold start on the first write: Mongoose builds every model's index set on
 * connect (autoIndex is on by default - index-dependent suites need it; a suite that asserts nothing
 * about indexes can connect with `{ autoIndex: false }`) plus first-collection
 * creation. What matters is that the cost SCALES with how contended the runner is, which is what
 * makes the resulting failure intermittent rather than reproducible. Measured spread for a whole
 * file: 3-12s on a healthy CI run, 16-22s under this shard's file parallelism (see the note in
 * apps/client/vitest.config.mts), and past 35s on a busy dev machine. A 30s test budget and the
 * shared 30s hook budget sit inside that spread, so the suites cross it at random - which is why
 * one fails on a timeout, asserts nothing, and goes green on re-run of the same commit.
 *
 * This is not a hang mask - it is the correct budget for work that starts a database. A genuinely
 * hung test still fails, just later. In apps/client and packages/scripts keep it the single lever
 * for the whole class: raising their defaults instead would hand the same slack to ~1000 unit tests
 * that must stay tight, and `mongoTestTimeoutBudget.test.ts` in each fails the build if a real-Mongo
 * suite declares anything else. This package is the exception: most of its suites boot mongod, so
 * its vitest.config.ts sets this budget as the default and the per-file declaration is optional.
 */
export const MONGO_TEST_TIMEOUT_MS = 60_000;

/**
 * Standalone mongod behind the port-collision retry above. The default choice; reach for
 * `createMongoReplSet` only when transactionality is the thing under test.
 *
 * A suite that asserts on, drops, or recreates indexes - or whose code under test relies on a
 * unique index for correctness (Cache `key` behind the fixed-window limiter) - MUST settle the
 * model's autoIndex build first, right after connecting:
 *
 *   await mongoose.connect(server.getUri());
 *   await MyModel.init();
 *
 * The helpers do not turn autoIndex off (index-dependent suites need it), and Mongoose builds the
 * schema's declared indexes in the BACKGROUND on connect, resolving whenever the runner gets to
 * it. Without that `init()` await the build can land AFTER a hook has dropped an index or the
 * whole database, restoring exactly what the test needs absent. It surfaces as an assertion on an
 * index that should not exist yet, only under contention, and goes green on a re-run of the same
 * commit - see the two fabfilechunk index migration suites in packages/scripts for the pattern.
 */
export const createMongoServer = async (): Promise<MongoMemoryServer> =>
  withPortRetry(() => MongoMemoryServer.create());

/**
 * Single-node replica set. Use this instead of `createMongoServer` whenever a test needs REAL
 * transaction semantics.
 *
 * A standalone mongod cannot run a transaction at all: the first write inside the session fails
 * with `MongoServerError` code 20 ("Transaction numbers are only allowed on a replica set member
 * or mongos", which driver 7 reports as "This MongoDB deployment does not support retryable
 * writes"), and `withTransaction` does not classify that as transient, so it rethrows. A
 * transaction-shaped test against `createMongoServer` therefore errors out loudly - it does NOT
 * quietly pass with no transactional guarantee. If you are staring at a code-20 failure, this
 * helper is the fix.
 *
 * Slower to boot - reach for it only when transactionality is the thing under test.
 *
 * A suite that opens a transaction over the full model registry should also await
 * `settleAutoIndexBuilds(mongoose)` after connecting, and after its last model-registering import.
 */
export const createMongoReplSet = async (): Promise<MongoMemoryReplSet> =>
  withPortRetry(() => MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } }));

/**
 * Waits out the index builds Mongoose starts in the background for every registered model on
 * connect. Required before a suite opens its first transaction.
 *
 * Without it the failure is a deadlock, not slowness. The `@bike4mind/database` barrel registers
 * enough models that connect has more `createIndexes` in flight than the pool has connections (100
 * by default). A transaction opened meanwhile holds locks the builds queue behind, and each
 * blocked build pins a pooled connection. Once the pool drains, the transaction's next command waits for a connection
 * that only a finished build can return. Nothing moves until mongod reaps the transaction at
 * `transactionLifetimeLimitSeconds` (60s), so the test times out. It needs a contended runner for
 * the builds to still be running when the test starts, which is why it passes on re-run.
 *
 * Waiting out the full build costs tens of seconds on a contended runner. A suite that asserts
 * nothing about indexes should connect with `{ autoIndex: false }` first, which leaves only the
 * cheap collection creates for this helper to settle.
 *
 * Waits on `$init`, the build mongoose itself started, rather than asking for one: under
 * initModelsOnRequest.ts nothing is in flight, and this must not start the full build it exists to
 * wait out. `allSettled`, because
 * a few schemas declare an index mongod rejects, and a rejected build has released its connection.
 */
export const settleAutoIndexBuilds = async (odm: {
  modelNames: () => string[];
  model: (name: string) => { init: () => Promise<unknown>; $init?: Promise<unknown> };
}): Promise<void> => {
  await Promise.allSettled(odm.modelNames().map(name => odm.model(name).$init ?? odm.model(name).init()));
};
