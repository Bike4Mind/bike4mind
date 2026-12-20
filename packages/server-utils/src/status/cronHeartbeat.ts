import { StatusCronHeartbeat, type IStatusCronHeartbeatDoc } from '@bike4mind/database';
import { PROBE_STALE_INTERVALS } from './schedule';

/**
 * Scheduled jobs that record a heartbeat, with the interval each is expected to run at.
 * Must stay in step with the schedules in infra/cron.ts and their self-host twins in apps/workers/src/selfhost.
 */
export const CRON_HEARTBEAT_JOBS = {
  generationJobSweep: { intervalSec: 300 },
  questTimeoutSweep: { intervalSec: 300 },
  voiceHoldSweep: { intervalSec: 300 },
  creditHoldSweep: { intervalSec: 900 },
  exploreScores: { intervalSec: 900 },
} as const;

export type CronHeartbeatName = keyof typeof CRON_HEARTBEAT_JOBS;

/** A slow store delays the wrapped job by at most this long, per write. */
export const HEARTBEAT_WRITE_TIMEOUT_MS = 1_000;

export interface CronHeartbeatStore {
  started(name: string, at: Date): Promise<void>;
  succeeded(name: string, at: Date, startedAt: Date): Promise<void>;
  failed(name: string, at: Date, errorClass: string, startedAt: Date): Promise<void>;
}

const CONNECTED = 1;

// Pipeline updates keep every timestamp monotonic, so a late write can never move one backwards.
async function upsert(name: string, stage: Record<string, unknown>): Promise<void> {
  // A write before the first connect would buffer, so a cold job simply skips it.
  if (StatusCronHeartbeat.db.readyState !== CONNECTED) return;
  await StatusCronHeartbeat.updateOne({ _id: name }, [{ $set: stage }], {
    upsert: true,
    runValidators: true,
    updatePipeline: true,
  });
}

const latest = (field: string, at: Date) => ({ $max: [`$${field}`, at] });

export const mongoHeartbeatStore: CronHeartbeatStore = {
  started: (name, at) => upsert(name, { lastStartedAt: latest('lastStartedAt', at) }),
  succeeded: (name, at, startedAt) =>
    upsert(name, { lastSucceededAt: latest('lastSucceededAt', at), lastStartedAt: latest('lastStartedAt', startedAt) }),
  failed: (name, at, errorClass, startedAt) =>
    upsert(name, {
      lastErrorClass: {
        $cond: [{ $gt: [at, { $ifNull: ['$lastFailedAt', new Date(0)] }] }, errorClass, '$lastErrorClass'],
      },
      lastFailedAt: latest('lastFailedAt', at),
      lastStartedAt: latest('lastStartedAt', startedAt),
    }),
};

export interface CronHeartbeatOptions {
  store?: CronHeartbeatStore;
  writeTimeoutMs?: number;
  now?: () => Date;
}

/** Runs a write that can neither throw nor outlast the timeout. */
async function bestEffort(write: () => Promise<void>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>(resolve => {
    timer = setTimeout(resolve, timeoutMs);
    timer.unref?.();
  });
  try {
    await Promise.race([
      Promise.resolve()
        .then(write)
        .catch(() => undefined),
      timeout,
    ]);
  } catch {
    // The store is never allowed to change the job's outcome.
  } finally {
    clearTimeout(timer);
  }
}

function errorClassOf(error: unknown): string {
  const name = error instanceof Error ? error.name : undefined;
  return name && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name) ? name : 'UnknownError';
}

/** Same signature and behaviour as `fn`; records its start, success and failure class on the side. */
export function withCronHeartbeat<Args extends unknown[], Result>(
  name: CronHeartbeatName,
  fn: (...args: Args) => Promise<Result>,
  options: CronHeartbeatOptions = {}
): (...args: Args) => Promise<Result> {
  const store = options.store ?? mongoHeartbeatStore;
  const timeoutMs = options.writeTimeoutMs ?? HEARTBEAT_WRITE_TIMEOUT_MS;
  const now = options.now ?? (() => new Date());

  return async (...args) => {
    const startedAt = now();
    // Not awaited: the finish writes carry the start time too, so this one must not delay the job.
    void bestEffort(() => store.started(name, startedAt), timeoutMs);
    let result: Result;
    try {
      result = await fn(...args);
    } catch (error) {
      await bestEffort(() => store.failed(name, now(), errorClassOf(error), startedAt), timeoutMs);
      throw error;
    }
    await bestEffort(() => store.succeeded(name, now(), startedAt), timeoutMs);
    return result;
  };
}

export type CronFreshness = 'fresh' | 'stale' | 'failing' | 'never_ran';

export interface CronFreshnessRow {
  name: CronHeartbeatName;
  status: CronFreshness;
  intervalSec: number;
  lastStartedAt: Date | null;
  lastSucceededAt: Date | null;
  lastFailedAt: Date | null;
  lastErrorClass: string | null;
}

type StoredHeartbeat = Pick<
  IStatusCronHeartbeatDoc,
  '_id' | 'lastStartedAt' | 'lastSucceededAt' | 'lastFailedAt' | 'lastErrorClass'
>;

const ALL_JOBS = Object.keys(CRON_HEARTBEAT_JOBS) as CronHeartbeatName[];

/**
 * Failing: the last failure is newer than the last success. Stale: the last success, or a start that never
 * finished, is older than the multiple of the interval that ages a probe result to unknown.
 * `expected` is the jobs scheduled on this deployment.
 */
export function evaluateCronFreshness(
  heartbeats: readonly StoredHeartbeat[],
  now: Date,
  expected: readonly CronHeartbeatName[] = ALL_JOBS
): CronFreshnessRow[] {
  const byName = new Map(heartbeats.map(heartbeat => [heartbeat._id, heartbeat]));
  return expected.map(name => {
    const { intervalSec } = CRON_HEARTBEAT_JOBS[name];
    const staleAfterMs = PROBE_STALE_INTERVALS * intervalSec * 1000;
    const stored = byName.get(name);
    const startedAt = stored?.lastStartedAt ?? null;
    const succeededAt = stored?.lastSucceededAt ?? null;
    const failedAt = stored?.lastFailedAt ?? null;
    const finishedMs = Math.max(succeededAt?.getTime() ?? -Infinity, failedAt?.getTime() ?? -Infinity);
    const startedNeverFinished =
      !!startedAt && startedAt.getTime() > finishedMs && now.getTime() - startedAt.getTime() > staleAfterMs;

    let status: CronFreshness = 'never_ran';
    if (failedAt && (!succeededAt || failedAt > succeededAt)) status = 'failing';
    else if (succeededAt) {
      const old = now.getTime() - succeededAt.getTime() > staleAfterMs;
      status = old || startedNeverFinished ? 'stale' : 'fresh';
    } else if (startedNeverFinished) status = 'stale';

    return {
      name,
      status,
      intervalSec,
      lastStartedAt: startedAt,
      lastSucceededAt: succeededAt,
      lastFailedAt: failedAt,
      lastErrorClass: stored?.lastErrorClass ?? null,
    };
  });
}

/** For the admin Ops signals view; reads one small collection. */
export async function readCronFreshness(
  now: Date = new Date(),
  expected: readonly CronHeartbeatName[] = ALL_JOBS
): Promise<CronFreshnessRow[]> {
  const heartbeats = await StatusCronHeartbeat.find({}).maxTimeMS(5_000).lean<StoredHeartbeat[]>();
  return evaluateCronFreshness(heartbeats, now, expected);
}
