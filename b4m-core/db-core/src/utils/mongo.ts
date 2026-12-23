import { Logger } from '@bike4mind/observability';
import mongoose, { ConnectOptions } from 'mongoose';

/**
 * Sleep utility for retry delays
 */
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Calculate exponential backoff delay with jitter
 * Base delay doubles each retry, with random jitter to prevent thundering herd
 */
const getBackoffDelay = (attempt: number, baseDelayMs = 1000, maxDelayMs = 30000): number => {
  // Exponential backoff: 1s, 2s, 4s, 8s, 16s, capped at maxDelayMs
  const exponentialDelay = Math.min(baseDelayMs * Math.pow(2, attempt), maxDelayMs);
  // Add random jitter (0-50% of the delay) to prevent thundering herd
  const jitter = Math.random() * 0.5 * exponentialDelay;
  return Math.floor(exponentialDelay + jitter);
};

/**
 * Check if an error is retryable (transient connection issues)
 */
const isRetryableError = (error: Error): boolean => {
  const retryableMessages = [
    'Client network socket disconnected',
    'before secure TLS connection', // Matches "disconnected before secure TLS connection was established"
    'TLS handshake failed',
    'Connection pool',
    'was cleared',
    'Could not connect to any servers',
    'connection timed out',
    'ECONNREFUSED',
    'ETIMEDOUT',
    'ENOTFOUND',
    'socket hang up',
    'getaddrinfo',
    'Server selection timed out',
  ];

  const errorMessage = error.message?.toLowerCase() || '';
  return retryableMessages.some(msg => errorMessage.includes(msg.toLowerCase()));
};

/**
 * Check if a MongoDB error is a transient transaction error that should be retried.
 * MongoDB recommends retrying operations with the TransientTransactionError label.
 *
 * @see https://www.mongodb.com/docs/manual/core/transactions-in-applications/#std-label-txn-retry
 */
export function isTransientTransactionError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;

  const mongoError = error as { code?: number; errorLabels?: string[] };

  // Check for TransientTransactionError label (MongoDB's official recommendation)
  if (mongoError.errorLabels?.includes('TransientTransactionError')) {
    return true;
  }

  // Fallback: check specific error codes that are transient
  const transientCodes = [
    112, // WriteConflict
    251, // NoSuchTransaction (transaction aborted/timed out)
  ];

  return transientCodes.includes(mongoError.code ?? -1);
}

/**
 * True when the driver refused a session because it was started on a different MongoClient than the
 * one running the query. `connectDB` calls `mongoose.connect` whenever the connection is not
 * `connected`, which builds a new MongoClient and leaves the old one behind, so a transaction whose
 * session predates that swap can never finish on the new client. Matched by name and message because
 * more than one copy of the driver can be installed.
 */
export function isStaleSessionClientError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const { name, message } = error as { name?: unknown; message?: unknown };
  return name === 'MongoInvalidArgumentError' && message === 'ClientSession must be from the same MongoClient';
}

// MongoPoolClearedError subclasses MongoNetworkError but carries its own name, so it is listed too.
const CONNECTION_LOST_ERROR_NAMES = [
  'MongoNetworkError',
  'MongoNetworkTimeoutError',
  'MongoPoolClearedError',
  'MongoServerSelectionError',
];

/**
 * True when the operation failed because the client had no usable server, not because the server
 * rejected it: mongoose's command-buffering timeout, a server-selection timeout, or a network error.
 * Matched by name because more than one copy of the driver can be installed.
 */
export function isConnectionLostError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const { name, message } = error as { name?: unknown; message?: unknown };
  if (typeof name !== 'string') return false;
  if (CONNECTION_LOST_ERROR_NAMES.includes(name)) return true;
  return name === 'MongooseError' && typeof message === 'string' && message.includes('buffering timed out');
}

// A failed socket is already invalidated by the driver, so an immediate retry lands on a fresh
// one. A server-selection timeout has already waited serverSelectionTimeoutMS, so retrying it only
// doubles the failure latency.
const NETWORK_RETRY_ERROR_NAMES = CONNECTION_LOST_ERROR_NAMES.filter(name => name !== 'MongoServerSelectionError');

/**
 * True when an operation died on its socket (reset, or no reply within socketTimeoutMS) - the case
 * where retrying once on a fresh connection is worth it. Excludes server selection, which has
 * already waited its full timeout. Matched by name because more than one copy of the driver can
 * be installed.
 */
export function isMongoNetworkError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const { name } = error as { name?: unknown };
  return typeof name === 'string' && NETWORK_RETRY_ERROR_NAMES.includes(name);
}

const pingServer = () => mongoose.connection.getClient().db().command({ ping: 1 });

/**
 * Makes the driver re-check its servers now instead of at the next heartbeat: a pending server
 * selection requests an immediate monitor check, and mongoose releases buffered commands as soon as
 * a primary is back.
 */
const reselectServer = async (logger?: Logger): Promise<void> => {
  try {
    await pingServer();
  } catch (error) {
    logger?.warn('Database ping failed while recovering the connection', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
};

const SERVERLESS_IDLE_TIME_MS = 30_000;
let lastConnectionCheck = 0;
let connectionAttempt: Promise<boolean> | undefined;

const isServerlessRuntime = () => Boolean(process.env.AWS_LAMBDA_FUNCTION_NAME || process.env.VERCEL);

const checkWarmConnection = async (logger: Logger): Promise<void> => {
  try {
    await pingServer();
  } catch (error) {
    if (!isMongoNetworkError(error)) throw error;
    // The driver invalidates failed network connections. Re-select without closing other requests' sockets.
    logger.warn('Database ping failed after inactivity, retrying on a healthy connection', {
      error: error instanceof Error ? error.message : String(error),
    });
    await pingServer();
  }
};

const ensureConnection = async (url: string, logger?: Logger, overrides?: ConnectOptions): Promise<boolean> => {
  logger ??= Logger.withMetadata({});
  if (mongoose.connection.readyState === 1) {
    if (isServerlessRuntime() && Date.now() - lastConnectionCheck >= SERVERLESS_IDLE_TIME_MS) {
      await checkWarmConnection(logger);
    }
    return true;
  }

  // Allow pool size to be configured via environment variable for better local dev performance
  const maxPoolSize = process.env.MONGODB_MAX_POOL_SIZE ? parseInt(process.env.MONGODB_MAX_POOL_SIZE, 10) : 2;

  const options: ConnectOptions = {
    // sst.config.ts sets the flag on stages whose deploy runs the DatabaseMigrator, which builds every
    // collection and index (apps/workers/src/database/manageDatabase.ts), so connecting skips them.
    ...(process.env.MONGODB_MIGRATOR_BUILDS_INDEXES === 'true'
      ? { autoIndex: false, autoCreate: false }
      : { autoIndex: true }),
    minPoolSize: isServerlessRuntime() ? 0 : 1,
    // One connection per request is likely enough; 2 may be more than needed.
    maxPoolSize,
    // Expire stale sockets for every serverless deployment, including Atlas.
    // Long-running processes retain the driver default; an explicit 0 disables expiry.
    ...((isServerlessRuntime() || process.env.MONGODB_MAX_IDLE_TIME_MS !== undefined) && {
      maxIdleTimeMS: parseInt(process.env.MONGODB_MAX_IDLE_TIME_MS || String(SERVERLESS_IDLE_TIME_MS), 10),
    }),
    // Connection timeout settings to handle Lambda cold starts and network issues
    serverSelectionTimeoutMS: 30000, // 30s to select a server (default is 30s)
    connectTimeoutMS: 30000, // 30s to establish initial connection
    socketTimeoutMS: 45000, // 45s for socket operations
    // Retry settings for transient failures
    retryWrites: true,
    retryReads: true,
    ...overrides,
  };

  // Retry configuration
  const maxRetries = parseInt(process.env.MONGODB_MAX_RETRIES || '3', 10);
  let lastError: Error | null = null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      if (attempt > 0) {
        const delay = getBackoffDelay(attempt - 1);
        logger.info(`MongoDB connection retry ${attempt}/${maxRetries} after ${delay}ms delay`);
        await sleep(delay);
      }

      await mongoose.connect(url, options);
      if (attempt > 0) {
        logger.info(`MongoDB connection succeeded on retry ${attempt}`);
      }

      return true;
    } catch (err: unknown) {
      const error = err as Error;
      lastError = error;

      if (attempt < maxRetries && isRetryableError(error)) {
        logger.warn(`MongoDB connection attempt ${attempt + 1}/${maxRetries + 1} failed: ${error.message}`);
      } else if (attempt < maxRetries) {
        // Non-retryable error, but we'll still retry in case it's transient
        logger.warn(
          `MongoDB connection attempt ${attempt + 1}/${maxRetries + 1} failed (non-retryable pattern): ${error.message}`
        );
      } else {
        // Final attempt failed
        logger.error(`MongoDB connection failed after ${maxRetries + 1} attempts: ${error.message}`);
      }
    }
  }

  // All retries exhausted
  throw new Error(
    `Database connection failed after ${maxRetries + 1} attempts: ${lastError?.message || 'Unknown error'}`
  );
};

/** `overrides` is merged last, e.g. `{ autoIndex: false }` for a read-only script. */
export const connectDB = async (url: string, logger?: Logger, overrides?: ConnectOptions): Promise<boolean> => {
  if (connectionAttempt) return connectionAttempt;

  // Cold starts and concurrent requests after a thaw must await the same connection check.
  connectionAttempt = ensureConnection(url, logger, overrides);
  try {
    const connected = await connectionAttempt;
    lastConnectionCheck = Date.now();
    return connected;
  } finally {
    connectionAttempt = undefined;
  }
};

export const getDB = () => {
  return mongoose;
};

interface TransactionState {
  afterCommit: Map<string, () => Promise<unknown>>;
  rollback?: { error: unknown };
}

const transactionBySession = new WeakMap<mongoose.mongo.ClientSession, TransactionState>();

/** Prevents a managed transaction from committing when its caller catches a partial write's error. */
export function markTransactionForRollback(session: mongoose.mongo.ClientSession, error: unknown): void {
  const state = transactionBySession.get(session);
  if (state) state.rollback ??= { error };
}

/**
 * Queues `work` to run once the withTransaction owning `session` commits; withTransaction awaits it
 * before returning, so a Lambda cannot freeze mid-way. Latest wins per `key`; an aborted run's work
 * is dropped. Returns false when withTransaction does not own `session`.
 */
export function runAfterCommit(
  session: mongoose.mongo.ClientSession,
  key: string,
  work: () => Promise<unknown>
): boolean {
  const queue = transactionBySession.get(session)?.afterCommit;
  if (!queue) return false;
  queue.set(key, work);
  return true;
}

/**
 * Runs `fn` outside the caller's transaction: its Mongoose queries take no ambient session from
 * `transactionAsyncLocalStorage`, so its writes commit on their own, are visible to concurrent requests at
 * once, and survive the caller's rollback or retry. Raw driver calls behave as they do anywhere else.
 */
export function outsideTransaction<T>(fn: () => Promise<T>): Promise<T> {
  // A real Mongoose internal, not in its public types (see withAlsSession below).
  const als = (mongoose as unknown as { transactionAsyncLocalStorage?: { exit<R>(callback: () => R): R } })
    .transactionAsyncLocalStorage;
  return als ? als.exit(fn) : fn();
}

/**
 * Execute a function within a MongoDB transaction with automatic retry on transient errors.
 *
 * Note: We have [transactionAsyncLocalStorage](https://mongoosejs.com/docs/transactions.html#asynclocalstorage)
 * enabled by default, so we don't need to pass in a session.
 *
 * **Important:** The callback function MUST be idempotent because it may be re-executed on retry.
 * Database writes are rolled back on failure, but external side effects (e.g., API calls) are not.
 *
 * Retry behavior:
 * - Retries on TransientTransactionError (e.g., WriteConflict)
 * - Uses exponential backoff with 25% jitter to prevent thundering herd
 * - Conservative retry count (2) since MongoDB driver already retries internally
 * - With `retryOnConnectionLoss`, also retries a lost connection (see `isConnectionLostError`) after
 *   forcing the driver to re-check its servers
 * - Also retries when the session was opened on a MongoClient that has since been replaced (see
 *   `isStaleSessionClientError`), after waiting for the replacement client to connect
 * - Propagates an unknown commit result so the caller can reconcile a write that may have committed
 *
 * @param fn - The transaction callback (must be idempotent)
 * @param options - Transaction options including optional logger and maxRetries
 * @returns The result of the transaction callback
 *
 * @see https://www.mongodb.com/docs/manual/core/transactions-in-applications/#std-label-txn-retry
 */
export const withTransaction = async <T>(
  fn: (session: mongoose.mongo.ClientSession) => Promise<T>,
  options?: Partial<mongoose.mongo.TransactionOptions> & {
    logger?: Logger;
    /** Shared retry budget for transient errors, replaced clients and opt-in connection loss (default: 2) */
    maxRetries?: number;
    /** Also retry when the connection was lost (default: false) */
    retryOnConnectionLoss?: boolean;
  }
): Promise<T> => {
  // The wrapper options sit alongside the driver's own, so peel them off before handing the rest to
  // `transaction` - the driver has no use for a logger or a retry budget.
  const { logger, maxRetries = 2, retryOnConnectionLoss = false, ...transactionOptions } = options ?? {};
  let lastError: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    let staleSessionError: unknown;
    try {
      let afterCommit = new Map<string, () => Promise<unknown>>();
      const result = await mongoose.connection.transaction(async session => {
        logger?.debug('Starting transaction...', { attempt: attempt + 1 });
        // Reset per callback run: the driver re-runs it in the same session on a transient commit error.
        afterCommit = new Map();
        const state: TransactionState = { afterCommit };
        transactionBySession.set(session, state);
        try {
          const result = await fn(session);
          if (state.rollback) throw state.rollback.error;
          logger?.debug('Transaction completed');
          return result;
        } catch (error) {
          // The driver keeps the owning client on the session but omits it from its public types.
          // A mismatch on an unchanged client is a caller error that another session cannot fix.
          if (
            isStaleSessionClientError(error) &&
            'client' in session &&
            session.client != null &&
            session.client !== mongoose.connection.getClient()
          ) {
            staleSessionError = error;
          }
          throw error;
        } finally {
          transactionBySession.delete(session);
        }
      }, transactionOptions);
      for (const work of afterCommit.values()) {
        try {
          await work();
        } catch (error) {
          logger?.warn('After-commit work failed', { error: error instanceof Error ? error.message : String(error) });
        }
      }
      return result;
    } catch (error) {
      lastError = error;

      const errorLabels = (error as { errorLabels?: unknown } | null)?.errorLabels;
      // The driver retries an ambiguous commit on the same session. Replaying the callback here
      // could repeat writes that already committed, even if the underlying error was a lost connection.
      if (Array.isArray(errorLabels) && errorLabels.includes('UnknownTransactionCommitResult')) throw error;

      const connectionLost = retryOnConnectionLoss && isConnectionLostError(error);
      const staleSessionClient = staleSessionError !== undefined && staleSessionError === error;
      if (!connectionLost && !staleSessionClient && !isTransientTransactionError(error)) {
        throw error;
      }

      // Don't retry if we've exhausted attempts
      if (attempt >= maxRetries) {
        logger?.warn(`Transaction failed after ${maxRetries + 1} attempts`, {
          error: error instanceof Error ? error.message : String(error),
          code: (error as { code?: number })?.code,
          errorLabels,
        });
        throw error;
      }

      if (staleSessionClient) {
        // Most callers pass no logger, and this retry is the only trace that a connection swap hit a write.
        (logger ?? Logger).warn('Transaction session belongs to a replaced MongoClient, retrying on the current one', {
          attempt: attempt + 1,
          maxRetries,
        });
        // The next attempt can still succeed if another reconnect starts after this one fails.
        try {
          await mongoose.connection.asPromise();
        } catch (error) {
          (logger ?? Logger).warn('Could not wait for the replacement MongoClient before retrying', {
            errorName: error instanceof Error ? error.name : undefined,
          });
        }
        continue;
      }

      if (connectionLost) {
        logger?.warn('Database connection lost, retrying transaction', {
          attempt: attempt + 1,
          maxRetries,
          error: error instanceof Error ? error.message : String(error),
        });
        await reselectServer(logger);
        continue;
      }

      // Exponential backoff with jitter (25%) to prevent thundering herd
      const baseDelay = 100 * Math.pow(2, attempt); // 100ms, 200ms
      const jitter = baseDelay * 0.25 * Math.random();
      const delayMs = Math.round(baseDelay + jitter);

      logger?.info(`TransientTransactionError, retrying in ${delayMs}ms`, {
        attempt: attempt + 1,
        maxRetries,
        code: (error as { code?: number })?.code,
        delayMs,
      });

      await sleep(delayMs);
    }
  }

  throw lastError;
};

export interface InputRecordValue {
  [key: string]:
    | string
    | number
    | null
    | {
        $oid?: string;
        $date?: { $numberLong: string };
        $numberInt?: string;
        $numberLong?: string;
      }
    | InputRecordValue
    | InputRecordValue[];
}

export interface OutputRecordValue {
  [key: string]: string | number | null | Date | mongoose.Types.ObjectId | OutputRecordValue | OutputRecordValue[];
}

export const mongoExportedRecordConverter = (record: InputRecordValue): OutputRecordValue | OutputRecordValue[] => {
  if (Array.isArray(record)) return record.map(mongoExportedRecordConverter) as OutputRecordValue[];
  if (typeof record !== 'object') return record;

  return Object.entries(record).reduce((acc, [key, value]) => {
    if (!value) {
      acc[key] = value;
    } else if (Array.isArray(value)) {
      acc[key] = value.map(mongoExportedRecordConverter) as OutputRecordValue[];
    } else if (typeof value !== 'object') {
      acc[key] = value;
    } else if (value.$oid) {
      acc[key] = new mongoose.Types.ObjectId(value.$oid as string);
    } else if (value.$date) {
      acc[key] = new Date(
        typeof value.$date === 'string' ? value.$date : parseInt((value.$date as { $numberLong: string }).$numberLong)
      );
    } else if (value.$numberInt) {
      acc[key] = parseInt(value.$numberInt as string);
    } else if (value.$numberLong) {
      acc[key] = parseInt(value.$numberLong as string);
    } else {
      acc[key] = mongoExportedRecordConverter(value);
    }
    return acc;
  }, {} as OutputRecordValue);
};

export function findModelByCollectionName(collectionName: string) {
  const modelNames = mongoose.modelNames();

  for (const modelName of modelNames) {
    const model = mongoose.model(modelName);
    if (model.collection.collectionName === collectionName) {
      return model;
    }
  }

  return null;
}

// Plugin-level config: none yet. Per-query behavior is set with query options instead:
// `includeDeleted: true` lets find AND update/replace queries reach tombstones (writes are guarded
// by default so a snapshot cannot resurrect one; counts are never filtered); `hardDelete: true`
// makes a delete real.
export interface SoftDeletePluginOptions {}

// Casts all string/ObjectId values inside a MongoDB operator object so every
// operator ($eq, $ne, $gt, $in, $nin, ...) reaches the raw driver as ObjectId.
function castIdOperators(q: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [op, val] of Object.entries(q)) {
    if (Array.isArray(val)) {
      result[op] = val.map(v => (typeof v === 'string' || v instanceof mongoose.Types.ObjectId ? convertId(v) : v));
    } else if (typeof val === 'string' || val instanceof mongoose.Types.ObjectId) {
      result[op] = convertId(val);
    } else {
      result[op] = val;
    }
  }
  return result;
}

// Casts _id values in a filter to ObjectId so the raw MongoDB driver (used by
// softDeletePlugin to avoid Mongoose 8's path-inference bug) receives the correct type.
// Handles bare scalars, all operator shapes ($eq/$ne/$gt/$in/... - via castIdOperators),
// and recurses into top-level $or/$and so CASL-generated nested _id conditions are cast.
// Idempotent: existing ObjectId values pass through unchanged via convertId.
function castIdFilter(filter: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = { ...filter };

  // Recurse into $or/$and branches - CASL's accessibleBy emits $or arrays that may
  // contain { _id: stringId } conditions when ability rules target individual documents.
  if (Array.isArray(result.$or)) {
    result.$or = result.$or.map(branch =>
      branch !== null && typeof branch === 'object' ? castIdFilter(branch as Record<string, unknown>) : branch
    );
  }
  if (Array.isArray(result.$and)) {
    result.$and = result.$and.map(branch =>
      branch !== null && typeof branch === 'object' ? castIdFilter(branch as Record<string, unknown>) : branch
    );
  }

  if (!('_id' in result)) return result;

  const idVal = result._id;
  if (idVal instanceof mongoose.Types.ObjectId || typeof idVal === 'string') {
    result._id = convertId(idVal);
  } else if (idVal !== null && typeof idVal === 'object' && !Array.isArray(idVal)) {
    result._id = castIdOperators(idVal as Record<string, unknown>);
  }
  // null and other non-castable values pass through - null is a valid "match nothing"
  // sentinel; anything else is invalid and will be rejected by the MongoDB driver.

  return result;
}

/**
 * Join a raw MongoDB driver call to the caller's transaction.
 *
 * `softDeletePlugin`'s statics soft-delete via `this.collection.updateOne` - the RAW driver, chosen
 * to sidestep Mongoose 8's "path 'userId' is matched twice" casting bug on CASL `$or` filters.
 * Mongoose's `transactionAsyncLocalStorage` injects the active session into Mongoose QUERIES only,
 * never raw-driver calls, so without this a soft delete inside `withTransaction` commits immediately
 * and escapes the transaction - it survives even when the surrounding writes roll back (org-groups
 * #1228, mechanism 1). Mirror Mongoose's own guard (query.js:2097 -
 * `!hasOwn(options, 'session') && als?.session != null`): inject the ALS session unless the caller
 * already set one, so an explicit `{ session }` still wins.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- plugin statics are typed against the `any` schema generic
function withAlsSession(model: mongoose.Model<any>, options: Record<string, unknown> | undefined) {
  // `transactionAsyncLocalStorage` is a real Mongoose internal but not in its public types;
  // narrow via `unknown` rather than `any` to keep the access typed. Shape mirrors the store
  // Mongoose sets in connection.transaction() (`{ session }`).
  const als = (
    model.db?.base as unknown as {
      transactionAsyncLocalStorage?: { getStore(): { session?: mongoose.mongo.ClientSession } | undefined };
    }
  )?.transactionAsyncLocalStorage;
  const alsSession = als?.getStore()?.session;
  if (alsSession != null && (!options || !Object.hasOwn(options, 'session'))) {
    return { ...options, session: alsSession };
  }
  return options;
}

/**
 * The `updatedAt` path a schema's `timestamps` option maintains, or null when it keeps none.
 * The raw-driver soft deletes below bypass Mongoose's timestamp hooks, so they set it themselves:
 * a delete is then visible to anyone paging changes by `updatedAt` (GET /api/v1/sessions
 * `updated_since` relies on this to return tombstones).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- plugin schemas are typed against the `any` generic
function timestampUpdatedAtPath(schema: mongoose.Schema<any>): string | null {
  const timestamps: unknown = schema.get('timestamps');
  if (timestamps === true) return 'updatedAt';
  if (!timestamps || typeof timestamps !== 'object') return null;
  const { updatedAt } = timestamps as { updatedAt?: unknown };
  if (updatedAt === false) return null;
  return typeof updatedAt === 'string' ? updatedAt : 'updatedAt';
}

export const softDeletePlugin = (
  // mongoose 8.24 defaults Document's _id to ObjectId; under the `any` schema
  // generic below, this.save() resolves _id to `unknown`, so the method return
  // must be Document<unknown> to unify (not the default Document<ObjectId>).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MongoDB schema types are inherently dynamic
  schema: mongoose.Schema<any, any, { softDelete: () => Promise<mongoose.Document<unknown>> }>,
  // options reserved for future configuration (see SoftDeletePluginOptions)
  _options?: SoftDeletePluginOptions
) => {
  // Add a 'deletedAt' field to the schema if it doesn't already exist
  schema.add({
    deletedAt: {
      type: Date,
      default: null,
    },
  });

  // Read lazily: the plugin may be applied before the schema's options are final.
  const softDeleteSet = (): Record<string, Date> => {
    const now = new Date();
    const updatedAtPath = timestampUpdatedAtPath(schema);
    return updatedAtPath ? { deletedAt: now, [updatedAtPath]: now } : { deletedAt: now };
  };

  // Define a 'softDelete' method to mark documents as soft-deleted
  schema.methods.softDelete = async function () {
    this.deletedAt = new Date();
    return this.save();
  };

  // Define a 'restore' method to restore soft-deleted documents
  schema.methods.restore = function () {
    this.deletedAt = null;
    return this.save();
  };

  schema.statics.deleteOne = function (filter, options) {
    const castFilter = castIdFilter(filter as Record<string, unknown>);
    // withAlsSession on BOTH paths: the raw driver escapes transactionAsyncLocalStorage, so a
    // hard OR soft delete inside withTransaction would otherwise commit immediately (#1228 mech 1).
    if (options && options.hardDelete) {
      return this.collection.deleteOne(castFilter, withAlsSession(this, options));
    }
    // Perform a soft delete by updating the `deletedAt` field.
    // Use raw MongoDB driver to bypass Mongoose 8's stricter path inference,
    // which throws "path 'userId' is matched twice" when CASL generates $or
    // filters containing both root userId and nested users.userId paths.
    const softDeleteFilter = { ...castFilter, deletedAt: null };
    Logger.debug('Soft deleting one document', { filter: softDeleteFilter });
    return this.collection
      .updateOne(softDeleteFilter, { $set: softDeleteSet() }, withAlsSession(this, options))
      .then((result: any) => ({
        ...result,
        deletedCount: result.modifiedCount,
      }));
  };

  schema.statics.deleteMany = function (filter, options) {
    const castFilter = castIdFilter(filter as Record<string, unknown>);
    if (options && options.hardDelete) {
      return this.collection.deleteMany(castFilter, withAlsSession(this, options));
    }
    // Perform a soft delete by updating the `deletedAt` field.
    // Use raw MongoDB driver to bypass Mongoose 8's path inference (see deleteOne above).
    const softDeleteFilter = { ...castFilter, deletedAt: null };
    Logger.debug('Soft deleting many documents', { filter: softDeleteFilter });
    return this.collection
      .updateMany(softDeleteFilter, { $set: softDeleteSet() }, withAlsSession(this, options))
      .then((result: any) => ({
        ...result,
        deletedCount: result.modifiedCount,
      }));
  };

  // Filter out soft-deleted documents by default; callers opt in via includeDeleted.
  schema.pre('find', function () {
    if (!this.getOptions().includeDeleted) {
      this.where({ deletedAt: null });
    }
  });

  schema.pre('findOne', function () {
    if (!this.getOptions().includeDeleted) {
      this.where({ deletedAt: null });
    }
  });

  // Same default for update and replace queries, so a whole-doc BaseRepository.update(snapshot) - which
  // $sets deletedAt: null - or a replacement that omits deletedAt (schema default null) cannot
  // resurrect a tombstone (SessionModel's explicit deletedAt: null filter is now redundant but kept).
  // Skipped for includeDeleted, for a caller filter with a top-level deletedAt (nested $or/$and is not
  // detected), and for update-verb upserts that leave deletedAt alone: a unique- or _id-keyed upsert
  // onto a tombstone would otherwise miss and E11000, so such an upsert can still write into a
  // tombstone without reviving it. Replace upserts, and update upserts that $set/$unset deletedAt
  // (e.g. repo.update(snapshot, { upsert: true })), stay guarded and fail closed with E11000 instead,
  // since matching the tombstone would revive it.
  // Known gaps: Model.bulkWrite fires no query middleware, so its ops are unguarded; and only an
  // object update's top-level/$set/$unset deletedAt is seen, so a pipeline-form update or a $rename
  // of deletedAt still upserts into (and revives) a tombstone. Neither has a caller today.
  schema.pre(
    ['findOneAndUpdate', 'updateOne', 'updateMany', 'findOneAndReplace', 'replaceOne'],
    { document: false, query: true },
    function () {
      const opts = this.getOptions();
      // Query#op is set at runtime for every verb but missing from Mongoose's typings.
      const { op } = this as unknown as { op: string };
      const isReplace = op === 'replaceOne' || op === 'findOneAndReplace';
      // $setOnInsert is not checked: it only applies when no doc matched, so it cannot revive one.
      const update = (this.getUpdate() ?? {}) as Record<string, Record<string, unknown> | undefined>;
      const touchesDeletedAt =
        update.deletedAt !== undefined ||
        update.$set?.deletedAt !== undefined ||
        update.$unset?.deletedAt !== undefined;
      // `!== undefined` rather than hasOwn: `deletedAt: undefined` constrains nothing once
      // ignoreUndefined drops it, so it must not count as the caller taking over.
      if (
        !opts.includeDeleted &&
        (!opts.upsert || isReplace || touchesDeletedAt) &&
        this.getFilter().deletedAt === undefined
      ) {
        this.where({ deletedAt: null });
      }
    }
  );

  // Document-level middleware for deleteOne/deleteMany
  schema.pre(['deleteOne', 'deleteMany'], { document: true, query: false }, async function () {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Mongoose middleware 'this' type is dynamic
    if ((this as any).getOptions?.().hardDelete) {
      return;
    }
    await this.softDelete();
  });

  schema.pre(['findOneAndDelete'], { document: false, query: true }, async function () {
    if (this.getOptions().hardDelete) {
      return;
    }
    // Auto-convert findOneAndDelete to soft delete instead of throwing
    // This is safer than throwing as it prevents accidental data loss
    const filter = this.getFilter();
    const queryOptions = this.getOptions();
    const castFilter = castIdFilter(filter as Record<string, unknown>);
    const softDeleteFilter = { ...castFilter, deletedAt: null };
    await this.model.collection.updateOne(
      softDeleteFilter,
      { $set: softDeleteSet() },
      queryOptions.session ? { session: queryOptions.session } : {}
    );
    // Skip the original delete operation by returning a null result
    // This means the operation won't return the deleted document
    // If you need the document, use findOneAndUpdate with { $set: { deletedAt: new Date() } } directly
    this.setQuery({ _id: null }); // Set impossible filter to prevent actual deletion
  });

  schema.index({ deletedAt: 1 }, { sparse: true, background: false });
};

/**
 * Convert string-form IDs to ObjectId automatically.
 */
export function convertId(id: string | mongoose.Types.ObjectId): mongoose.Types.ObjectId {
  return typeof id === 'string' ? new mongoose.Types.ObjectId(id) : id;
}

/**
 * Convert an array of string-form IDs to ObjectId automatically.
 */
export function convertIds(ids: Array<string | mongoose.Types.ObjectId>): Array<mongoose.Types.ObjectId> {
  return ids.map(convertId);
}

/**
 * Keeps only the ids that can address a row by `_id`.
 *
 * Session and project id arrays are declared `[{ type: String }]`, as is
 * `DataLakeAccessGrantModel.dataLakeId`, so any of them can hold an entry that
 * is not a stringified ObjectId. Passing one to an `_id` query rejects the WHOLE `$in` with a
 * CastError, losing every other row in the call - and the API error handler remaps that to a 404,
 * so it surfaces as a confusing "not found". Such an id could never have matched, so it is dropped
 * and named in the log, because a short result is otherwise indistinguishable from a complete one.
 *
 * `isObjectIdOrHexString`, not `isValidObjectId`: for string input the two agree, but the latter
 * also accepts a number and casts it to a fabricated id. Pinned against a real server in
 * packages/database/src/models/content/FabFileModel.objectIdCasting.integration.test.ts (the
 * predicate itself) and .../models/ai/DataLakeModel.objectIdCasting.integration.test.ts (the
 * grant arms, where dropping an id must not widen access).
 *
 * `artifactIds` must NOT be filtered with this - those are minted as
 * `artifact_<type>_<identifier>_<ts>_<index>` (see `createArtifactId` in @bike4mind/common, whose
 * doc owns that shape) and matched on a string `id` field rather than `_id`. Rows predating that
 * minter carry a shorter `artifact_<ts>_<rand>`; neither form is an ObjectId.
 */
export function usableObjectIds(
  ids: string[] | undefined,
  label: string,
  // Defaulted, not required: `@bike4mind/database` does not depend on @bike4mind/observability, so
  // its repositories cannot pass a logger. Callers that HAVE a request-scoped logger should pass
  // it - the global one carries no request metadata.
  logger: Pick<typeof Logger.globalInstance, 'warn'> = Logger.globalInstance
): string[] {
  // `?? []` keeps the old shape: these are optional document fields, and an `_id: { $in: undefined }`
  // query previously returned nothing rather than throwing.
  const all = ids ?? [];
  const usable = all.filter(id => mongoose.isObjectIdOrHexString(id));
  if (usable.length !== all.length) {
    // `usable: 0` against a non-empty `received` is the case worth watching: callers drop the arm
    // entirely rather than emit an `$in: []`, so access narrows with nothing else marking it.
    logger.warn(`[${label}] skipping ids that cannot address a row by _id`, {
      received: all.length,
      usable: usable.length,
      skipped: all.filter(id => !mongoose.isObjectIdOrHexString(id)),
    });
  }
  return usable;
}

/**
 * Compare two IDs, converting them to ObjectId if necessary.
 */
export function compareMongoIds(a: string | mongoose.Types.ObjectId, b: string | mongoose.Types.ObjectId) {
  return convertId(a).equals(convertId(b));
}

export async function safeDropIndex(collection: mongoose.Collection, indexName: string) {
  try {
    await collection.dropIndex(indexName);
    Logger.info('Dropped index', { indexName });
  } catch (error) {
    if (error instanceof mongoose.mongo.MongoError && error.code === 27) {
      Logger.info('Index not found (skipping)', { indexName });
    } else if (error instanceof mongoose.mongo.MongoError && error.code === 26) {
      // NamespaceNotFound: the collection itself does not exist yet, so there is no index
      // to drop - as "safe" a no-op as a missing index. Surfaced as a test-order flake:
      // a migration test calling this in beforeEach fails only when no earlier test in the
      // shard happened to create the collection.
      Logger.info('Collection not found (skipping)', { indexName });
    } else if (error instanceof Error && error.message?.includes('index not found')) {
      Logger.info('Index not found (skipping)', { indexName });
    } else {
      throw error;
    }
  }
}
