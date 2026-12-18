import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import type { MongoMemoryServer } from 'mongodb-memory-server';
import {
  AnalyticsUserDay,
  FeatureOperation,
  FeatureOperationCoverage,
  FeatureRelease,
  Quest,
  UniqueIndexMissingError,
  UsageEvent,
  generationJobRepository,
  recordFeatureAttempt,
  recordFeatureOutcome,
} from '@bike4mind/database';
import { FEATURE_REGISTRY_VERSION, type IGenerationJobDocument } from '@bike4mind/common';
import type { Logger } from '@bike4mind/observability';
import {
  recordFeatureOperationAttempt,
  settleFeatureOperationFromJob,
  settleFeatureOperationFromJobs,
  settleFeatureOperationFromQuest,
} from '@bike4mind/server-utils/analytics/featureOperations';
import { loadActiveUsers, POPULATION_USER_LIMIT } from './featureReleases';
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../../../packages/database/src/__test__/createMongoServer';
import {
  ADOPTION_CLIENTS,
  featureAdoptionQuerySchema,
  featureAdoptionResponseSchema,
} from '@client/app/utils/featureAdoption';
import {
  ADOPTION_USER_LIMIT,
  adoptionPipeline,
  adoptionWindow,
  getAdoptionReceipts,
  getFeatureAdoption,
  outcomesPipeline,
  summarizeAdoption,
} from './featureAdoption';
import { recordRequestFeatureAttempt } from './featureOperationAttempt';

vi.mock('@bike4mind/server-utils/analytics/signupCohort', async importOriginal => {
  const actual = await importOriginal<typeof import('@bike4mind/server-utils/analytics/signupCohort')>();
  return {
    ...actual,
    loadCountingContext: async () => ({ staffRegex: /@staff\.example$/, testDomains: ['test.example'] }),
  };
});
vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });
const now = new Date('2026-06-15T12:00:00Z');
let mongo: MongoMemoryServer;
const ids = {
  external: new mongoose.Types.ObjectId(),
  internal: new mongoose.Types.ObjectId(),
  banned: new mongoose.Types.ObjectId(),
};
const query = featureAdoptionQuerySchema.parse({});
const window = adoptionWindow(query, now);
const seed = (requestId: string, at: string, extra: Record<string, unknown> = {}) =>
  UsageEvent.collection.insertOne({
    requestId,
    userId: String(ids.external),
    feature: 'chat',
    source: 'web',
    status: 'ok',
    createdAt: new Date(at),
    ...extra,
  });

beforeAll(async () => {
  mongo = await createMongoServer();
  await mongoose.connect(mongo.getUri(), { autoIndex: false });
  // Every deployment has these; recording an attempt refuses to run without them.
  await Promise.all([FeatureOperation.createIndexes(), FeatureOperationCoverage.createIndexes()]);
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});
beforeEach(async () => {
  await UsageEvent.deleteMany({});
  await FeatureOperation.deleteMany({});
  await FeatureOperationCoverage.deleteMany({});
  await FeatureRelease.deleteMany({});
  await AnalyticsUserDay.deleteMany({});
  await Quest.collection.deleteMany({});
  await mongoose.connection.collection('users').deleteMany({});
  await mongoose.connection.collection('users').insertMany([
    { _id: ids.external, email: 'person@external.example', emailVerified: true },
    { _id: ids.internal, email: 'person@staff.example', emailVerified: true },
    { _id: ids.banned, emailVerified: true, isBanned: true },
  ]);
});

describe('feature adoption ledger aggregation', () => {
  it('uses DocumentDB 5 compatible stages for every client filter', () => {
    for (const client of ADOPTION_CLIENTS) {
      const pipeline = adoptionPipeline({ ...query, client }, window);
      expect(pipeline.some(stage => '$set' in stage)).toBe(false);
      expect(pipeline).toContainEqual({
        $addFields: {
          client: { $cond: [{ $eq: [{ $size: '$sources' }, 1] }, { $arrayElemAt: ['$sources', 0] }, 'unknown'] },
        },
      });
    }
  });

  it('deduplicates retries across models and periods, excludes subevents and failed attempts, and counts each feature per person', async () => {
    await seed('previous', '2026-06-03');
    await seed('current', '2026-06-10');
    await seed('current', '2026-06-11', { model: 'different' });
    await seed('boundary', '2026-06-07');
    await seed('boundary', '2026-06-08');
    await seed('image', '2026-06-11', { feature: 'image_generation', source: undefined });
    for (const extra of [
      { status: 'error' },
      { status: 'timeout' },
      { feature: 'tool' },
      { feature: 'operations' },
      { source: 'system' },
      { run: { role: 'worker' } },
      { run: { purpose: 'title' } },
      { requestMeta: { operation: 'memento' } },
      { requestId: '' },
    ])
      await seed(String(new mongoose.Types.ObjectId()), '2026-06-11', extra);
    await seed('partial', '2026-06-15');
    const result = featureAdoptionResponseSchema.parse(await getFeatureAdoption(query, now));
    expect(result.window).toEqual({
      from: '2026-06-08',
      to: '2026-06-14',
      previousFrom: '2026-06-01',
      previousTo: '2026-06-07',
    });
    expect(result.features[0]).toMatchObject({
      successfulUsers: 1,
      previousUsers: 1,
      userChange: 0,
      successfulOperations: 1,
      repeatUsers: 1,
      repeatDenominator: 1,
    });
    expect(result.features[1]).toMatchObject({
      feature: 'image_generation',
      label: 'Image generation',
      successfulUsers: 1,
      previousUsers: null,
      userChange: null,
      repeatUsers: null,
    });
    expect(result.coverage).toBe('unknown');
    for (const feature of result.features) {
      expect(feature.users.filter(user => user.operations > 0)).toHaveLength(feature.successfulUsers);
      expect(feature.users.reduce((sum, user) => sum + user.operations, 0)).toBe(feature.successfulOperations);
    }
  });

  it('uses Analytics classification and access exclusions for External, Internal and Everyone', async () => {
    await seed('external', '2026-06-10');
    await seed('internal', '2026-06-10', { userId: String(ids.internal) });
    await seed('banned', '2026-06-10', { userId: String(ids.banned) });
    for (const [accounts, count] of [
      ['external', 1],
      ['internal', 1],
      ['all', 2],
    ] as const) {
      const result = await getFeatureAdoption({ ...query, accounts }, now);
      expect(result.features[0].successfulUsers).toBe(count);
      expect(result.features[0].users.some(user => user.userId === String(ids.banned))).toBe(false);
    }
  });

  it('preserves unknown/mixed attribution and keeps API and agent populations separate', async () => {
    await seed('api', '2026-06-10', { source: 'api' });
    await seed('agent', '2026-06-10', { source: 'agent' });
    await seed('desktop', '2026-06-10', { source: 'desktop' });
    await seed('unknown', '2026-06-10', { source: null });
    await seed('mixed', '2026-06-10', { source: 'web' });
    await seed('mixed', '2026-06-10', { source: 'api' });
    for (const [client, count] of [
      ['all', 5],
      ['api', 1],
      ['agent', 1],
      ['desktop', 1],
      ['unknown', 2],
      ['web', 0],
    ] as const) {
      expect((await getFeatureAdoption({ ...query, client }, now)).features[0].successfulOperations).toBe(count);
    }
  });

  it('shows absent history as unavailable and never manufactures maturity or eligibility', async () => {
    const result = await getFeatureAdoption(query, now);
    expect(result.features.every(feature => feature.previousUsers === null && feature.repeatDenominator === null)).toBe(
      true
    );
    expect(result.features.every(feature => feature.successfulUsers === 0)).toBe(true);
    expect(result.coverage).toBe('unknown');
    for (const end of ['2026-06-15', '2026-06-16', '2026-02-30']) {
      expect(() => adoptionWindow({ ...query, end }, now)).toThrow('complete UTC day');
    }
    expect(featureAdoptionQuerySchema.safeParse({ days: 366 }).success).toBe(false);
    expect(featureAdoptionQuerySchema.safeParse({ accounts: ['external', 'internal'] }).success).toBe(false);
  });

  it('fails explicitly rather than returning truncated cohorts and keeps query budgets', () => {
    expect(adoptionPipeline(query, window).at(-1)).toEqual({ $limit: ADOPTION_USER_LIMIT + 1 });
    const groups = Array.from({ length: ADOPTION_USER_LIMIT + 1 }, (_, i) => ({
      _id: { userId: `u${i}`, feature: 'chat' as const, previous: false },
      operations: 1,
    }));
    expect(() => summarizeAdoption(query, window, groups, new Map(), { staffRegex: null, testDomains: [] })).toThrow(
      'Too many users'
    );
  });

  it('caps distinct users, not user-feature-period groups', async () => {
    // Every user in both periods for every feature: more groups than users, which the cap must not count.
    const users = Array.from({ length: 3 }, () => String(new mongoose.Types.ObjectId()));
    for (const userId of users) {
      for (const feature of ['chat', 'image_generation']) {
        await seed(`${userId}-${feature}-previous`, '2026-06-03', { userId, feature });
        await seed(`${userId}-${feature}-current`, '2026-06-10', { userId, feature });
      }
    }
    const rows = await UsageEvent.aggregate(adoptionPipeline(query, window));
    expect(rows).toHaveLength(users.length);
    expect(rows.flatMap(row => row.groups)).toHaveLength(users.length * 4);
    const groups = Array.from({ length: ADOPTION_USER_LIMIT + 1 }, (_, i) => ({
      _id: { userId: 'u', feature: 'chat' as const, previous: i % 2 === 0 },
      operations: 1,
    }));
    expect(() =>
      summarizeAdoption(query, window, groups, new Map(), { staffRegex: null, testDomains: [] })
    ).not.toThrow();
  });
});

const logger = { warn: vi.fn() } as unknown as Logger;
const operation = (operationId: string, at: string, extra: Record<string, unknown> = {}) =>
  FeatureOperation.collection.insertOne({
    feature: 'chat',
    operationId,
    userId: String(ids.external),
    client: 'web',
    outcomeSource: 'quest',
    registryVersion: FEATURE_REGISTRY_VERSION,
    attempts: 1,
    firstAttemptAt: new Date(at),
    lastAttemptAt: new Date(at),
    ...extra,
  });
const covered = (since: string, feature = 'chat') =>
  FeatureOperationCoverage.collection.insertOne({ feature, since: new Date(since) });
const imageJob = (state: IGenerationJobDocument['state'], extra: Partial<IGenerationJobDocument> = {}) =>
  ({
    id: String(new mongoose.Types.ObjectId()),
    kind: 'image',
    state,
    questId: 'image-quest',
    payload: { request: { mode: 'generate' } },
    ...extra,
  }) as unknown as IGenerationJobDocument;

describe('feature operation telemetry', () => {
  it('records no attempt before the unique operation index exists', async () => {
    vi.mocked(logger.warn).mockClear();
    await FeatureOperation.collection.dropIndexes();
    // A fresh init() promise makes the guard look at the collection again.
    (FeatureOperation as unknown as { $init?: Promise<unknown> }).$init = undefined;
    try {
      await recordFeatureOperationAttempt(
        {
          feature: 'chat',
          operationId: 'before-index',
          userId: String(ids.external),
          client: 'cli',
          outcomeSource: 'quest',
        },
        logger
      );
      expect(await FeatureOperation.countDocuments()).toBe(0);
      expect(logger.warn).toHaveBeenCalledWith(
        '[feature-operations] failed to record an attempt',
        expect.objectContaining({ error: expect.any(UniqueIndexMissingError) })
      );
    } finally {
      await FeatureOperation.createIndexes();
    }
  });

  it('counts a retry as one operation, clears its outcome until it settles, and ignores unrecorded operations', async () => {
    const input = {
      feature: 'chat' as const,
      operationId: 'q1',
      userId: String(ids.external),
      client: 'web' as const,
      outcomeSource: 'quest' as const,
      registryVersion: FEATURE_REGISTRY_VERSION,
    };
    await recordFeatureAttempt({ ...input, at: new Date('2026-06-10T01:00:00Z') });
    expect(
      await recordFeatureOutcome({ operationId: 'q1', outcomeSource: 'quest', outcome: 'failed', reason: 'x', at: now })
    ).toBe(true);
    await recordFeatureAttempt({ ...input, at: new Date('2026-06-10T02:00:00Z') });
    const retried = await FeatureOperation.findOne({ operationId: 'q1' }).lean();
    expect(retried).toMatchObject({ attempts: 2, firstAttemptAt: new Date('2026-06-10T01:00:00Z') });
    expect(retried?.outcome).toBeUndefined();
    expect(retried?.outcomeReason).toBeUndefined();
    expect(
      await recordFeatureOutcome({
        operationId: 'never-recorded',
        outcomeSource: 'quest',
        outcome: 'succeeded',
        at: now,
      })
    ).toBe(false);
    expect(await FeatureOperation.countDocuments()).toBe(1);
  });

  it('settles quest operations from the quest and marks coverage once', async () => {
    const questId = new mongoose.Types.ObjectId();
    await Quest.collection.insertOne({ _id: questId, status: 'running' });
    await recordFeatureOperationAttempt(
      {
        feature: 'chat',
        operationId: String(questId),
        userId: String(ids.external),
        client: 'cli',
        outcomeSource: 'quest',
      },
      logger
    );
    await settleFeatureOperationFromQuest(String(questId), logger);
    expect((await FeatureOperation.findOne().lean())?.outcome).toBeUndefined();
    await Quest.collection.updateOne(
      { _id: questId },
      { $set: { status: 'stopped', type: 'error', errorCode: 'timeout' } }
    );
    await settleFeatureOperationFromQuest(String(questId), logger);
    expect(await FeatureOperation.findOne().lean()).toMatchObject({
      client: 'cli',
      outcome: 'failed',
      outcomeReason: 'timeout',
    });
    const coverage = await FeatureOperationCoverage.find().lean();
    expect(coverage.map(row => row.feature)).toEqual(['chat']);
  });

  it('settles a batch as succeeded once any image succeeds, whatever the order of its jobs', async () => {
    await operation('image-quest', '2026-06-10', { feature: 'image_generation', outcomeSource: 'jobs' });
    await settleFeatureOperationFromJob(imageJob('failed', { error: { code: 'provider_error', message: '' } }), logger);
    expect(await FeatureOperation.findOne().lean()).toMatchObject({
      outcome: 'failed',
      outcomeReason: 'provider_error',
    });
    await settleFeatureOperationFromJob(imageJob('succeeded'), logger);
    await settleFeatureOperationFromJob(imageJob('cancelled'), logger);
    await settleFeatureOperationFromJob(imageJob('failed'), logger);
    const settled = await FeatureOperation.findOne().lean();
    expect(settled?.outcome).toBe('succeeded');
    expect(settled?.outcomeReason).toBeUndefined();
    // An edit job or a chat tool job sharing the quest id belongs to no recorded image generation operation.
    await settleFeatureOperationFromJob(
      imageJob('failed', { payload: { request: { mode: 'edit' } } } as unknown as Partial<IGenerationJobDocument>),
      logger
    );
    expect((await FeatureOperation.findOne().lean())?.outcome).toBe('succeeded');
  });

  it('settles from jobs that finished before the attempt row existed', async () => {
    const early = imageJob('failed', { error: { code: 'provider_error', message: '' } });
    await settleFeatureOperationFromJob(early, logger);
    await operation('image-quest', '2026-06-10', { feature: 'image_generation', outcomeSource: 'jobs' });
    expect((await FeatureOperation.findOne().lean())?.outcome).toBeUndefined();
    const findById = vi
      .spyOn(generationJobRepository, 'findById')
      .mockImplementation(async id => (id === early.id ? early : null));
    await settleFeatureOperationFromJobs([early.id, 'missing-job'], logger);
    findById.mockRestore();
    expect(await FeatureOperation.findOne().lean()).toMatchObject({
      outcome: 'failed',
      outcomeReason: 'provider_error',
    });
  });

  it('reports attempts and outcomes only for fully covered periods, by audience and client', async () => {
    await covered('2026-05-31T09:00:00Z');
    await operation('ok', '2026-06-09', { outcome: 'succeeded' });
    await operation('failed', '2026-06-10', { outcome: 'failed', outcomeReason: 'provider_error' });
    await operation('stopped', '2026-06-10', { outcome: 'stopped' });
    await operation('pending', '2026-06-14', { client: 'api' });
    await operation('previous', '2026-06-03', { outcome: 'succeeded' });
    await operation('internal', '2026-06-10', { userId: String(ids.internal), outcome: 'succeeded' });
    await operation('banned', '2026-06-10', { userId: String(ids.banned), outcome: 'succeeded' });
    await operation('outside', '2026-06-15', { outcome: 'succeeded' });
    const result = featureAdoptionResponseSchema.parse(await getFeatureAdoption(query, now));
    const chat = result.features[0];
    expect(chat.outcomes.current).toEqual({
      attempted: 4,
      succeeded: 1,
      failed: 1,
      stopped: 1,
      unresolved: 1,
      users: 1,
      failureReasons: [{ reason: 'provider_error', operations: 1 }],
    });
    expect(chat.outcomes.previous).toMatchObject({ attempted: 1, succeeded: 1 });
    expect(chat.outcomes.coverageSince).toBe('2026-05-31T09:00:00.000Z');
    // A user with recorded attempts but no ledger success still appears in the detail, agreeing with the aggregate.
    expect(chat.users).toEqual([
      { userId: String(ids.external), operations: 0, previousOperations: 0, attempts: 4, attemptSuccesses: 1 },
    ]);
    expect(result.features[1].outcomes).toEqual({ coverageSince: null, current: null, previous: null });
    const internal = await getFeatureAdoption({ ...query, accounts: 'internal' }, now);
    expect(internal.features[0].outcomes.current).toMatchObject({ attempted: 1, succeeded: 1, users: 1 });
    const api = await getFeatureAdoption({ ...query, client: 'api' }, now);
    expect(api.features[0].outcomes.current).toMatchObject({ attempted: 1, unresolved: 1 });
  });

  it('marks a period that recording only partly covered as unavailable rather than zero', async () => {
    await covered('2026-06-09T12:00:00Z');
    await operation('ok', '2026-06-10', { outcome: 'succeeded' });
    const chat = (await getFeatureAdoption(query, now)).features[0];
    expect(chat.outcomes.current).toBeNull();
    expect(chat.outcomes.previous).toBeNull();
    expect(chat.users.every(user => user.attempts === 0)).toBe(true);
    await FeatureOperationCoverage.deleteMany({});
    await covered('2026-06-04T00:00:00Z');
    const later = (await getFeatureAdoption(query, now)).features[0];
    expect(later.outcomes.current).toMatchObject({ attempted: 1 });
    expect(later.outcomes.previous).toBeNull();
  });

  it('pages receipts that agree with the aggregate and hides users outside the audience', async () => {
    await covered('2026-05-01T00:00:00Z');
    for (let i = 0; i < 52; i++) await operation(`op-${i}`, '2026-06-10', { outcome: 'succeeded' });
    await operation('previous', '2026-06-02', { outcome: 'failed', outcomeReason: 'timeout' });
    await operation('other-feature', '2026-06-10', { feature: 'image_edit', outcomeSource: 'jobs' });
    const receiptsQuery = { ...query, feature: 'chat' as const, userId: String(ids.external) };
    const first = await getAdoptionReceipts(receiptsQuery, now);
    expect(first.receipts).toHaveLength(50);
    expect(first.nextCursor).not.toBeNull();
    const second = await getAdoptionReceipts({ ...receiptsQuery, cursor: first.nextCursor! }, now);
    expect(second.nextCursor).toBeNull();
    const all = [...first.receipts, ...second.receipts];
    expect(new Set(all.map(row => row.operationId)).size).toBe(53);
    expect(all.find(row => row.operationId === 'previous')).toMatchObject({
      previous: true,
      outcome: 'failed',
      outcomeReason: 'timeout',
    });
    const aggregate = (await getFeatureAdoption(query, now)).features[0].outcomes;
    expect(all.filter(row => !row.previous)).toHaveLength(aggregate.current!.attempted);
    expect(all.filter(row => row.previous)).toHaveLength(aggregate.previous!.attempted);
    await expect(getAdoptionReceipts({ ...receiptsQuery, accounts: 'internal' }, now)).rejects.toThrow(
      'selected audience'
    );
  });

  it('bounds the outcome aggregation like the ledger one', () => {
    expect(outcomesPipeline(query, window).at(-1)).toEqual({ $limit: ADOPTION_USER_LIMIT + 1 });
    expect(outcomesPipeline({ ...query, client: 'desktop' }, window)[0]).toMatchObject({
      $match: { client: 'desktop' },
    });
  });

  it('returns one outcome document per user whatever the mix of outcomes', async () => {
    await operation('ok', '2026-06-10', { outcome: 'succeeded' });
    await operation('stopped', '2026-06-10', { outcome: 'stopped' });
    await operation('failed', '2026-06-10', { outcome: 'failed', outcomeReason: 'timeout' });
    await operation('pending', '2026-06-11');
    const rows = await FeatureOperation.aggregate(outcomesPipeline(query, window));
    expect(rows).toHaveLength(1);
    expect(rows[0].groups).toHaveLength(1);
  });

  it('settles a jobs-backed request attempt whose job finished before the attempt row existed', async () => {
    const early = imageJob('succeeded');
    await settleFeatureOperationFromJob(early, logger);
    const findById = vi
      .spyOn(generationJobRepository, 'findById')
      .mockImplementation(async id => (id === early.id ? early : null));
    await recordRequestFeatureAttempt(
      { user: { id: String(ids.external) }, headers: {}, logger } as unknown as Parameters<
        typeof recordRequestFeatureAttempt
      >[0],
      { feature: 'image_generation', operationId: 'image-quest', outcomeSource: 'jobs', jobIds: [early.id] }
    );
    findById.mockRestore();
    expect(await FeatureOperation.findOne().lean()).toMatchObject({ operationId: 'image-quest', outcome: 'succeeded' });
  });
});

const release = (effectiveDay: string, extra: Record<string, unknown> = {}) =>
  FeatureRelease.collection.insertOne({
    feature: 'chat',
    kind: 'launch',
    effectiveDay,
    clients: [],
    plans: 'everyone',
    note: 'note',
    createdBy: 'admin',
    createdAt: new Date(),
    ...extra,
  });
const activeDay = (userId: string, day: string) =>
  AnalyticsUserDay.collection.insertOne({ day, userId, requests: 1, ownerType: 'User', active: true });

describe('feature release history', () => {
  it('shows unknown launch, eligibility and population when nothing is recorded', async () => {
    await activeDay(String(ids.external), '2026-06-10');
    const result = featureAdoptionResponseSchema.parse(await getFeatureAdoption(query, now));
    expect(result.features[0].release).toEqual({
      launchedOn: null,
      maturity: 'unknown',
      latestEligibility: null,
      current: { eligibility: null, changedWithin: false, eligiblePopulation: null },
      previous: { eligibility: null, changedWithin: false, eligiblePopulation: null },
      history: [],
    });
    expect(result.populationOverBudget).toBe(false);
  });

  it('counts the eligible population by audience for a mature, open feature', async () => {
    await release('2026-05-01');
    await activeDay(String(ids.external), '2026-06-03');
    await activeDay(String(ids.external), '2026-06-10');
    await activeDay(String(ids.external), '2026-06-11');
    await activeDay(String(ids.internal), '2026-06-10');
    await activeDay(String(ids.banned), '2026-06-10');
    await activeDay(String(ids.external), '2026-06-15');
    const chat = (await getFeatureAdoption(query, now)).features[0].release;
    expect(chat).toMatchObject({
      launchedOn: '2026-05-01',
      maturity: 'mature',
      current: {
        eligibility: { available: true, clients: [], plans: 'everyone' },
        changedWithin: false,
        eligiblePopulation: 1,
      },
      previous: { eligiblePopulation: 1 },
    });
    expect((await getFeatureAdoption({ ...query, accounts: 'all' }, now)).features[0].release.current).toMatchObject({
      eligiblePopulation: 2,
    });
    // One client selected: ledger client attribution cannot narrow the population reliably.
    expect(
      (await getFeatureAdoption({ ...query, client: 'web' }, now)).features[0].release.current.eligiblePopulation
    ).toBeNull();
  });

  it('marks a comparison immature when the previous period starts before launch', async () => {
    await release('2026-06-05');
    const chat = (await getFeatureAdoption(query, now)).features[0].release;
    expect(chat.maturity).toBe('immature');
    expect(chat.previous).toMatchObject({ eligibility: null, changedWithin: true, eligiblePopulation: null });
    expect(chat.current.eligibility).toMatchObject({ available: true });
  });

  it('flags a rollout change inside the periods and keeps an unavailable feature distinct from an unused one', async () => {
    await release('2026-04-01', { clients: ['desktop'], plans: 'paid' });
    await release('2026-06-10', { kind: 'rollout', clients: [], plans: 'everyone' });
    await activeDay(String(ids.external), '2026-06-12');
    const chat = (await getFeatureAdoption(query, now)).features[0].release;
    expect(chat.maturity).toBe('eligibility_changed');
    expect(chat.previous).toMatchObject({
      eligibility: { available: true, clients: ['desktop'], plans: 'paid' },
      eligiblePopulation: null,
    });
    expect(chat.current).toMatchObject({ changedWithin: true, eligiblePopulation: null });
    expect(chat.history.map(entry => entry.kind)).toEqual(['launch', 'rollout']);

    await FeatureRelease.deleteMany({});
    await release('2026-04-01');
    await release('2026-05-20', { kind: 'withdrawn' });
    const withdrawn = (await getFeatureAdoption(query, now)).features[0].release;
    expect(withdrawn.current.eligibility).toEqual({ available: false, clients: [], plans: 'everyone' });
    expect(withdrawn.current.eligiblePopulation).toBeNull();
    expect(withdrawn.latestEligibility).toMatchObject({ available: false });

    await FeatureRelease.deleteMany({});
    await release('2026-04-01');
    await release('2026-06-13', { kind: 'withdrawn' });
    const midPeriod = (await getFeatureAdoption(query, now)).features[0].release;
    expect(midPeriod.current).toMatchObject({ eligibility: { available: true }, changedWithin: true });
    expect(midPeriod.latestEligibility).toMatchObject({ available: false });
  });

  it('bounds the population read and reports an over-budget population as unavailable', async () => {
    const spy = vi.spyOn(AnalyticsUserDay, 'aggregate');
    await release('2026-05-01');
    await getFeatureAdoption(query, now);
    const stages = spy.mock.calls.at(-1)?.[0] as Array<Record<string, unknown>>;
    expect(stages.at(-1)).toMatchObject({
      $facet: {
        current: [{ $match: { '_id.previous': false } }, { $limit: POPULATION_USER_LIMIT + 1 }],
        previous: [{ $match: { '_id.previous': true } }, { $limit: POPULATION_USER_LIMIT + 1 }],
      },
    });
    spy.mockRestore();
    expect(await loadActiveUsers(window, 1000)).toEqual([]);
    await activeDay('previous-user', '2026-06-03');
    await AnalyticsUserDay.collection.insertMany(
      Array.from({ length: POPULATION_USER_LIMIT }, (_, i) => ({
        day: '2026-06-10',
        userId: `current-${i}`,
        requests: 1,
        ownerType: 'User',
        active: true,
      }))
    );
    expect(await loadActiveUsers(window, 30_000)).toHaveLength(POPULATION_USER_LIMIT + 1);
    await activeDay('one-too-many', '2026-06-11');
    expect(await loadActiveUsers(window, 30_000)).toBeNull();
    const result = summarizeAdoption(
      query,
      window,
      [],
      new Map(),
      { staffRegex: null, testDomains: [] },
      [],
      new Map(),
      new Map([
        [
          'chat',
          [
            {
              id: 'r1',
              kind: 'launch',
              effectiveDay: '2026-05-01',
              clients: [],
              plans: 'everyone',
              note: '',
              createdAt: now.toISOString(),
            },
          ],
        ],
      ]),
      null
    );
    expect(result.populationOverBudget).toBe(true);
    expect(result.features[0].release.current.eligiblePopulation).toBeNull();
  });
});
