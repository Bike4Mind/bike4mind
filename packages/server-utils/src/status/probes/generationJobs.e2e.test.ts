import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { GenerationJobModel, StatusCronHeartbeat } from '@bike4mind/database';
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../../../database/src/__test__/createMongoServer';
import { mongoHeartbeatStore, readCronFreshness, withCronHeartbeat } from '../cronHeartbeat';
import {
  GENERATION_UNHANDLED_GRACE_MS,
  GENERATION_WINDOW_MS,
  generationCountsPipeline,
  isPlatformFailure,
  readGenerationJobCounts,
} from './generationJobs';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

let database: Awaited<ReturnType<typeof createMongoServer>>;

beforeAll(async () => {
  database = await createMongoServer();
  await mongoose.connect(database.getUri(), { autoIndex: false });
  await GenerationJobModel.createCollection();
  await GenerationJobModel.createIndexes();
});

afterAll(async () => {
  await mongoose.disconnect();
  await database?.stop();
});

beforeEach(async () => {
  await GenerationJobModel.deleteMany({});
  await StatusCronHeartbeat.deleteMany({});
});

const now = Date.parse('2026-01-01T12:00:00.000Z');
const minutesAgo = (minutes: number) => new Date(now - minutes * 60_000);

interface JobOptions {
  handled?: number | null;
  updated?: number;
  user?: string;
  code?: string;
  status?: number;
  kind?: string;
  provider?: string;
}

function job(state: string, options: JobOptions = {}) {
  const {
    handled = 1,
    updated = 1,
    user = 'sentinel-user-a',
    code,
    status,
    kind = 'image',
    provider = 'bfl',
  } = options;
  return {
    kind,
    ownerType: 'user',
    ownerId: user,
    requestedBy: user,
    source: 'api',
    state,
    payload: { providerId: provider },
    deadlineAt: minutesAgo(0),
    terminalHandledAt: handled === null ? null : minutesAgo(handled),
    updatedAt: minutesAgo(updated),
    ...(code
      ? { error: { code, message: 'sentinel-detail-7f3a', ...(status ? { providerStatus: status } : {}) } }
      : {}),
  };
}

const insert = (...jobs: ReturnType<typeof job>[]) => GenerationJobModel.collection.insertMany(jobs as never[]);
const read = () => readGenerationJobCounts(GENERATION_WINDOW_MS, now);

describe('readGenerationJobCounts', () => {
  it('counts handled jobs in the window, platform failures only, with the distinct requesters', async () => {
    await insert(
      job('succeeded', { handled: 1 }),
      job('succeeded', { handled: 29 }),
      job('succeeded', { handled: 31 }),
      job('failed', { handled: 2, code: 'provider_error', user: 'sentinel-user-a' }),
      job('failed', { handled: 3, user: 'sentinel-user-a' }),
      job('failed', { handled: 3, code: 'provider_timeout', user: 'sentinel-user-b' }),
      job('failed', { handled: 4, code: 'content_blocked', user: 'sentinel-user-c' }),
      job('failed', { handled: 4, code: 'provider_error', status: 400, user: 'sentinel-user-c' }),
      job('failed', { handled: 4, code: 'provider_error', status: 429, user: 'sentinel-user-d' }),
      job('failed', { handled: 40, code: 'provider_error', user: 'sentinel-user-e' }),
      job('blocked', { handled: 2, code: 'content_blocked' }),
      job('cancelled', { handled: 2, code: 'cancelled' }),
      job('running', { handled: null }),
      job('pending', { handled: null })
    );
    expect(await read()).toEqual({ succeeded: 2, failed: 4, failedUsers: 3 });
  });

  it('counts terminal jobs whose handling never stamped as failures, after a grace period', async () => {
    const graceMinutes = GENERATION_UNHANDLED_GRACE_MS / 60_000;
    await insert(
      job('succeeded', { handled: null, updated: graceMinutes + 1, user: 'sentinel-user-a' }),
      job('failed', { handled: null, updated: graceMinutes + 2, code: 'content_blocked', user: 'sentinel-user-b' }),
      job('cancelled', { handled: null, updated: 10, user: 'sentinel-user-c' }),
      job('blocked', { handled: null, updated: 20, user: 'sentinel-user-c' }),
      job('succeeded', { handled: null, updated: graceMinutes - 1 }),
      job('succeeded', { handled: null, updated: 31 }),
      job('running', { handled: null, updated: 10 })
    );
    expect(await read()).toEqual({ succeeded: 0, failed: 4, failedUsers: 3 });
  });

  it('judges only image jobs on the BFL backend', async () => {
    await insert(
      job('succeeded'),
      job('failed', { code: 'provider_error', kind: 'music', provider: 'sentinel-provider' }),
      job('failed', { code: 'provider_error', kind: 'speech', provider: 'sentinel-provider' }),
      job('failed', { code: 'provider_error', kind: 'video', provider: 'bfl' }),
      job('failed', { code: 'provider_error', kind: 'image', provider: 'openai' })
    );
    expect(await read()).toEqual({ succeeded: 1, failed: 0, failedUsers: 0 });
  });

  it.each([
    ['content_blocked', undefined],
    ['account_blocked', undefined],
    ['input_image_not_found', undefined],
    ['output_too_large', undefined],
    ['unsupported_input', undefined],
    ['provider_error', 400],
    ['provider_error', 404],
    ['provider_error', 408],
    ['provider_error', 429],
    ['provider_error', 500],
    ['provider_timeout', undefined],
    ['orphaned_submit', undefined],
    ['enqueue_failed', undefined],
    [undefined, undefined],
  ] as const)('classifies %s with provider status %s as the pure function does', async (code, status) => {
    await insert(job('failed', { code, status }));
    expect((await read()).failed).toBe(isPlatformFailure(code, status) ? 1 : 0);
  });

  it('answers both kinds of evidence from the state and terminalHandledAt index without a collection scan', async () => {
    const plan = await GenerationJobModel.aggregate(
      generationCountsPipeline(now, GENERATION_WINDOW_MS) as never[]
    ).explain('queryPlanner');
    const text = JSON.stringify(plan);
    expect(text).toContain('IXSCAN');
    expect(text).toContain('state_1_terminalHandledAt_1_updatedAt_1');
    expect(text).not.toContain('COLLSCAN');
  });
});

describe('withCronHeartbeat on the real store', () => {
  it('records a success that readCronFreshness reads as fresh, with the start time', async () => {
    await withCronHeartbeat('generationJobSweep', async () => 'done')();
    const rows = await readCronFreshness();
    expect(rows.find(row => row.name === 'generationJobSweep')).toMatchObject({ status: 'fresh' });
    expect(rows.find(row => row.name === 'generationJobSweep')?.lastStartedAt).toBeInstanceOf(Date);
    expect(rows.find(row => row.name === 'creditHoldSweep')?.status).toBe('never_ran');
  });

  it('records a failure class without the message, reads as failing, and leaves out unexpected jobs', async () => {
    const wrapped = withCronHeartbeat('voiceHoldSweep', async () => {
      throw new RangeError('sentinel-detail-7f3a');
    });
    await expect(wrapped()).rejects.toBeInstanceOf(RangeError);
    const stored = await StatusCronHeartbeat.findById('voiceHoldSweep').lean();
    expect(stored).toMatchObject({ lastErrorClass: 'RangeError' });
    expect(JSON.stringify(stored)).not.toContain('sentinel-detail-7f3a');
    const rows = await readCronFreshness(new Date(), ['voiceHoldSweep']);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'failing', lastErrorClass: 'RangeError' });
  });

  it('records the start from a finish write when the start write was lost', async () => {
    const startedAt = new Date('2026-01-01T00:00:00.000Z');
    await mongoHeartbeatStore.succeeded('questTimeoutSweep', new Date('2026-01-01T00:00:05.000Z'), startedAt);
    expect(await StatusCronHeartbeat.findById('questTimeoutSweep').lean()).toMatchObject({ lastStartedAt: startedAt });
  });

  it('never moves a timestamp or the failure class backwards', async () => {
    const early = new Date('2026-01-01T00:00:00.000Z');
    const late = new Date('2026-01-01T01:00:00.000Z');
    await mongoHeartbeatStore.failed('creditHoldSweep', late, 'LateError', late);
    await mongoHeartbeatStore.failed('creditHoldSweep', early, 'EarlyError', early);
    await mongoHeartbeatStore.started('creditHoldSweep', early);
    await mongoHeartbeatStore.succeeded('creditHoldSweep', late, late);
    await mongoHeartbeatStore.succeeded('creditHoldSweep', early, early);
    expect(await StatusCronHeartbeat.findById('creditHoldSweep').lean()).toMatchObject({
      lastStartedAt: late,
      lastSucceededAt: late,
      lastFailedAt: late,
      lastErrorClass: 'LateError',
    });
  });
});
