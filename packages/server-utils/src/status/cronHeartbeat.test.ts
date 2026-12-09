import { describe, expect, it, vi } from 'vitest';
import {
  CRON_HEARTBEAT_JOBS,
  evaluateCronFreshness,
  mongoHeartbeatStore,
  withCronHeartbeat,
  type CronHeartbeatStore,
} from './cronHeartbeat';
import { PROBE_STALE_INTERVALS } from './schedule';

vi.mock('@bike4mind/database', () => ({
  StatusCronHeartbeat: { db: { readyState: 0 }, updateOne: vi.fn(async () => ({})) },
}));

const at = new Date('2026-01-01T00:00:00.000Z');

function recordingStore(overrides: Partial<CronHeartbeatStore> = {}) {
  const calls: unknown[][] = [];
  const store: CronHeartbeatStore = {
    started: async (...args) => void calls.push(['started', ...args]),
    succeeded: async (...args) => void calls.push(['succeeded', ...args]),
    failed: async (...args) => void calls.push(['failed', ...args]),
    ...overrides,
  };
  return { store, calls };
}

describe('withCronHeartbeat', () => {
  it('returns what the job returns, calls it once, and passes its arguments through', async () => {
    const { store, calls } = recordingStore();
    const job = vi.fn(async (a: number, b: string) => ({ a, b }));
    const wrapped = withCronHeartbeat('generationJobSweep', job, { store, now: () => at });
    await expect(wrapped(3, 'x')).resolves.toEqual({ a: 3, b: 'x' });
    expect(job).toHaveBeenCalledTimes(1);
    expect(job).toHaveBeenCalledWith(3, 'x');
    expect(calls).toEqual([
      ['started', 'generationJobSweep', at],
      ['succeeded', 'generationJobSweep', at, at],
    ]);
  });

  it('rethrows the very same error, once, and records its class, never its message', async () => {
    class SentinelError extends Error {
      name = 'SentinelError';
    }
    const { store, calls } = recordingStore();
    const error = new SentinelError('sentinel-detail-7f3a');
    const job = vi.fn(async () => {
      throw error;
    });
    const wrapped = withCronHeartbeat('creditHoldSweep', job, { store, now: () => at });
    await expect(wrapped()).rejects.toBe(error);
    expect(job).toHaveBeenCalledTimes(1);
    expect(calls).toContainEqual(['failed', 'creditHoldSweep', at, 'SentinelError', at]);
    expect(JSON.stringify(calls)).not.toContain('sentinel-detail-7f3a');
    expect(calls.some(call => call[0] === 'succeeded')).toBe(false);
  });

  it('rethrows a thrown non-error and records an unknown class', async () => {
    const { store, calls } = recordingStore();
    const wrapped = withCronHeartbeat(
      'voiceHoldSweep',
      async () => {
        throw 'sentinel-detail-7f3a';
      },
      { store, now: () => at }
    );
    await expect(wrapped()).rejects.toBe('sentinel-detail-7f3a');
    expect(calls).toContainEqual(['failed', 'voiceHoldSweep', at, 'UnknownError', at]);
  });

  it('is not failed by a store that rejects or throws', async () => {
    const boom = async () => {
      throw new Error('store down');
    };
    const { store } = recordingStore({
      started: boom,
      succeeded: boom,
      failed: () => {
        throw new Error('store down');
      },
    });
    const okJob = vi.fn(async () => 'done');
    await expect(withCronHeartbeat('questTimeoutSweep', okJob, { store })()).resolves.toBe('done');
    expect(okJob).toHaveBeenCalledTimes(1);
    const error = new Error('job failed');
    const bad = withCronHeartbeat(
      'questTimeoutSweep',
      async () => {
        throw error;
      },
      { store }
    );
    await expect(bad()).rejects.toBe(error);
  });

  it('is delayed by no more than the write timeout when the store hangs', async () => {
    const hang = () => new Promise<void>(() => undefined);
    const { store } = recordingStore({ started: hang, succeeded: hang, failed: hang });
    const wrapped = withCronHeartbeat('questTimeoutSweep', async () => 7, { store, writeTimeoutMs: 25 });
    const start = Date.now();
    await expect(wrapped()).resolves.toBe(7);
    expect(Date.now() - start).toBeLessThan(1_000);
  });
});

describe('the Mongo store while disconnected', () => {
  it('skips every write instead of buffering it', async () => {
    const { StatusCronHeartbeat } = await import('@bike4mind/database');
    const update = vi.mocked(StatusCronHeartbeat.updateOne);
    await mongoHeartbeatStore.started('generationJobSweep', at);
    await mongoHeartbeatStore.succeeded('generationJobSweep', at, at);
    await mongoHeartbeatStore.failed('generationJobSweep', at, 'SentinelError', at);
    expect(update).not.toHaveBeenCalled();
  });

  it('writes once the model reports a connection', async () => {
    const { StatusCronHeartbeat } = await import('@bike4mind/database');
    const update = vi.mocked(StatusCronHeartbeat.updateOne);
    (StatusCronHeartbeat.db as { readyState: number }).readyState = 1;
    await mongoHeartbeatStore.started('generationJobSweep', at);
    expect(update).toHaveBeenCalledTimes(1);
    (StatusCronHeartbeat.db as { readyState: number }).readyState = 0;
  });
});

describe('evaluateCronFreshness', () => {
  const now = new Date('2026-01-01T12:00:00.000Z');
  const ago = (ms: number) => new Date(now.getTime() - ms);
  const interval = CRON_HEARTBEAT_JOBS.generationJobSweep.intervalSec * 1000;
  const limit = PROBE_STALE_INTERVALS * interval;
  const find = (rows: ReturnType<typeof evaluateCronFreshness>, name: string) => rows.find(row => row.name === name);

  it('lists every named job by default, never_ran when nothing is stored', () => {
    const rows = evaluateCronFreshness([], now);
    expect(rows.map(row => row.name)).toEqual(Object.keys(CRON_HEARTBEAT_JOBS));
    expect(rows.every(row => row.status === 'never_ran')).toBe(true);
  });

  it('lists only the jobs expected on the deployment', () => {
    const rows = evaluateCronFreshness([], now, ['creditHoldSweep']);
    expect(rows.map(row => row.name)).toEqual(['creditHoldSweep']);
  });

  it('is fresh up to the stale multiple of the interval and stale past it', () => {
    const rows = evaluateCronFreshness(
      [
        { _id: 'generationJobSweep', lastSucceededAt: ago(limit) },
        { _id: 'questTimeoutSweep', lastSucceededAt: ago(limit + 1) },
      ],
      now
    );
    expect(find(rows, 'generationJobSweep')?.status).toBe('fresh');
    expect(find(rows, 'questTimeoutSweep')?.status).toBe('stale');
  });

  it('scales the limit with each job interval', () => {
    const slow = CRON_HEARTBEAT_JOBS.creditHoldSweep.intervalSec * 1000;
    const rows = evaluateCronFreshness(
      [
        { _id: 'creditHoldSweep', lastSucceededAt: ago(2 * slow) },
        { _id: 'voiceHoldSweep', lastSucceededAt: ago(2 * slow) },
      ],
      now
    );
    expect(find(rows, 'creditHoldSweep')?.status).toBe('fresh');
    expect(find(rows, 'voiceHoldSweep')?.status).toBe('stale');
  });

  it('is failing when the last failure is newer than the last success, or there is no success', () => {
    const rows = evaluateCronFreshness(
      [
        { _id: 'voiceHoldSweep', lastFailedAt: ago(1_000), lastErrorClass: 'MongoServerError' },
        {
          _id: 'generationJobSweep',
          lastSucceededAt: ago(60_000),
          lastFailedAt: ago(1_000),
          lastErrorClass: 'RangeError',
        },
        { _id: 'questTimeoutSweep', lastSucceededAt: ago(1_000), lastFailedAt: ago(60_000) },
      ],
      now
    );
    expect(find(rows, 'voiceHoldSweep')).toMatchObject({ status: 'failing', lastErrorClass: 'MongoServerError' });
    expect(find(rows, 'generationJobSweep')).toMatchObject({ status: 'failing', lastErrorClass: 'RangeError' });
    expect(find(rows, 'questTimeoutSweep')?.status).toBe('fresh');
  });

  it('is stale when a run started long ago and never finished', () => {
    const rows = evaluateCronFreshness(
      [
        { _id: 'generationJobSweep', lastStartedAt: ago(limit + 1) },
        { _id: 'questTimeoutSweep', lastStartedAt: ago(limit - 1) },
      ],
      now
    );
    expect(find(rows, 'generationJobSweep')?.status).toBe('stale');
    expect(find(rows, 'questTimeoutSweep')?.status).toBe('never_ran');
  });

  it('keeps the start, success and failure times on the row', () => {
    const startedAt = ago(5_000);
    const succeededAt = ago(9_000);
    const failedAt = ago(20_000);
    expect(
      find(
        evaluateCronFreshness(
          [
            {
              _id: 'generationJobSweep',
              lastStartedAt: startedAt,
              lastSucceededAt: succeededAt,
              lastFailedAt: failedAt,
            },
          ],
          now
        ),
        'generationJobSweep'
      )
    ).toMatchObject({
      status: 'fresh',
      lastStartedAt: startedAt,
      lastSucceededAt: succeededAt,
      lastFailedAt: failedAt,
    });
  });

  it('ignores a stored name that is not on the list', () => {
    const rows = evaluateCronFreshness([{ _id: 'somethingElse', lastSucceededAt: now }], now);
    expect(rows).toHaveLength(Object.keys(CRON_HEARTBEAT_JOBS).length);
  });
});
