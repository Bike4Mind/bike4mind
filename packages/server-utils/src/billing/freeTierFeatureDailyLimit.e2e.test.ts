import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CreditHolderType,
  type CheapLaneTurn,
  type CreditHoldRecord,
  type GenerationJobKind,
  type GenerationJobState,
  type IUserDocument,
  type UsageEventFeature,
} from '@bike4mind/common';
import { mongoose, UsageEvent } from '@bike4mind/database';
import { usageEventRepository } from '@bike4mind/database/models/billing/UsageEventModel';
import '@bike4mind/database/models/billing/UserLimitEventModel';
import { GenerationJobModel, generationJobRepository } from '@bike4mind/database/models/ai/GenerationJobModel';
import {
  PendingCreditHoldModel,
  pendingCreditHoldRepository,
} from '@bike4mind/database/models/billing/PendingCreditHoldModel';
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../../../packages/database/src/__test__/createMongoServer';

const mocks = vi.hoisted(() => ({ settings: vi.fn(), tier: vi.fn() }));
vi.mock('../utils/userRateTier', () => ({ resolveUserRateTier: mocks.tier }));
vi.mock('@bike4mind/utils/settings', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/utils/settings')>()),
  getSettingsMap: mocks.settings,
}));

import { isFreeTierDailyCapError } from './freeTierDailyCapGate';
import { BATCH_TRANSFORMS_LABEL, checkFreeTierFeatureDailyLimit, dailyCapRefusal } from './freeTierFeatureDailyLimit';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

let mongoServer: Awaited<ReturnType<typeof createMongoServer>>;
const logger = { info: vi.fn(), warn: vi.fn() };
const user = { id: 'user-1', isAdmin: false, tags: [] } as unknown as IUserDocument;

const limitEvents = () => mongoose.model('UserLimitEvent');

let seedIndex = 0;
const spend = (feature: UsageEventFeature, creditsCharged: number, overrides: Record<string, unknown> = {}) =>
  UsageEvent.create({
    requestId: `feature-limit-${++seedIndex}`,
    userId: user.id,
    ownerId: user.id,
    ownerType: CreditHolderType.User,
    feature,
    provider: 'openai',
    model: 'gpt-5.4-mini',
    source: 'web',
    status: 'ok',
    costUsd: 0,
    creditsCharged,
    ...overrides,
  });
const holdOf = (reservedCredits: number, ownerType: CreditHoldRecord['ownerType'] = CreditHolderType.User) => ({
  ownerId: user.id,
  ownerType,
  userId: user.id,
  organizationId: null,
  reservedCredits,
  balanceAfterHold: 0,
});
const startJob = (
  kind: GenerationJobKind,
  state: GenerationJobState,
  ownerType: CreditHoldRecord['ownerType'] = CreditHolderType.User
) =>
  generationJobRepository.createJob({
    kind,
    ownerType,
    ownerId: user.id,
    requestedBy: user.id,
    source: 'api',
    state,
    payload: {},
    deadlineAt: new Date(Date.now() + 60_000),
    creditHold: holdOf(30, ownerType),
  } as unknown as Parameters<typeof generationJobRepository.createJob>[0]);
const store = (rules: unknown, enforceCredits = true) =>
  mocks.settings.mockResolvedValue({
    enforceCredits: String(enforceCredits),
    freeTierFeatureAccess: typeof rules === 'string' ? rules : JSON.stringify(rules),
  });
const check = (overrides: Partial<Parameters<typeof checkFreeTierFeatureDailyLimit>[0]> = {}) =>
  checkFreeTierFeatureDailyLimit({ user, feature: 'chat', billingOrganizationId: null, logger, ...overrides });

beforeAll(async () => {
  mongoServer = await createMongoServer();
  await mongoose.connect(mongoServer.getUri());
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer?.stop();
});
beforeEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  logger.warn.mockReset();
  mocks.tier.mockReset().mockResolvedValue('free');
  await Promise.all([
    UsageEvent.deleteMany({}),
    limitEvents().deleteMany({}),
    GenerationJobModel.deleteMany({}),
    PendingCreditHoldModel.deleteMany({}),
  ]);
});

describe('checkFreeTierFeatureDailyLimit', () => {
  it('refuses at the limit with the daily-cap 429 and records the hit', async () => {
    store({ chat: { dailyLimit: 30 } });
    await spend('chat', 10);
    await spend('completion_api', 10);
    await expect(check()).resolves.toBeUndefined();
    await spend('agent_execution', 10);

    const error = await check().catch((e: unknown) => e);
    expect(isFreeTierDailyCapError(error)).toBe(true);
    const retryAfter = (error as { additionalInfo: { retryAfter: number } }).additionalInfo.retryAfter;
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(24 * 60 * 60);
    expect(await limitEvents().findOne({ userId: user.id }).lean()).toMatchObject({
      kind: 'free_tier_daily_cap',
      details: { feature: 'chat', capCredits: 30, spentCredits: 30 },
    });
    expect(await dailyCapRefusal(check)).toEqual({
      message: 'Daily free-tier chat limit reached. It resets at 00:00 UTC.',
      retryAfterSeconds: expect.any(Number),
    });
  });

  it('reads the new UTC window if the store read crosses midnight', async () => {
    const previousDay = '2026-12-01';
    const currentDay = '2026-12-02';
    store({ chat: { dailyLimit: 30 } });
    await spend('chat', 30, { createdAt: new Date(`${previousDay}T23:30:00Z`) });

    const readSpend = usageEventRepository.findDailySpendByUserForFeatures.bind(usageEventRepository);
    vi.spyOn(usageEventRepository, 'findDailySpendByUserForFeatures').mockImplementationOnce(async (...args) => {
      const oldSpend = await readSpend(...args);
      vi.setSystemTime(new Date(`${currentDay}T00:00:02Z`));
      return oldSpend;
    });

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(`${previousDay}T23:59:59Z`));
    try {
      await expect(check()).resolves.toBeUndefined();
      await spend('chat', 30, { createdAt: new Date(`${currentDay}T00:00:01Z`) });
      await expect(check()).rejects.toMatchObject({
        statusCode: 429,
        additionalInfo: { retryAfter: 24 * 60 * 60 - 2 },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['tts', 'speech', 'text_to_speech'],
    ['soundEffects', 'sound_effect', 'sound_effects'],
    ['music', 'music', 'music_generation'],
    ['image', 'image', 'image_generation'],
    ['video', 'video', 'video_generation'],
  ] as const)('counts a running %s job until it settles, then its charge alone', async (feature, kind, usage) => {
    store({ [feature]: { dailyLimit: 30 } });
    const job = await startJob(kind, 'running');
    await expect(check({ feature })).rejects.toMatchObject({ statusCode: 429 });

    await GenerationJobModel.updateOne({ _id: job.id }, { $set: { state: 'succeeded' } });
    await expect(check({ feature })).rejects.toMatchObject({ statusCode: 429 });

    await generationJobRepository.recordSettlement(job.id, 20);
    await spend(usage, 20);
    await expect(check({ feature })).resolves.toBeUndefined();
    await spend(usage, 10);
    await expect(check({ feature })).rejects.toMatchObject({ statusCode: 429 });
  });

  it('does not count a job of another feature, an org-billed one, or one that failed or was cancelled', async () => {
    store({ video: { dailyLimit: 1 } });
    await startJob('music', 'running');
    await startJob('video', 'running', CreditHolderType.Organization);
    await startJob('video', 'failed');
    await startJob('video', 'cancelled');
    await expect(check({ feature: 'video' })).resolves.toBeUndefined();
  });

  it('counts a submitted transform batch toward chat until it settles, then its charge alone', async () => {
    store({ chat: { dailyLimit: 30 } });
    const later = new Date(Date.now() + 60_000);
    await pendingCreditHoldRepository.record(holdOf(30), 'embeddings', later);
    await pendingCreditHoldRepository.record(holdOf(30), BATCH_TRANSFORMS_LABEL, new Date(Date.now() - 1000));
    await expect(check()).resolves.toBeUndefined();
    const batch = await pendingCreditHoldRepository.record(holdOf(30), BATCH_TRANSFORMS_LABEL, later);
    await expect(check()).rejects.toMatchObject({ statusCode: 429 });

    await pendingCreditHoldRepository.markSettled(batch.id, 20);
    await spend('completion_api', 20);
    await expect(check()).resolves.toBeUndefined();
    await spend('completion_api', 10);
    await expect(check()).rejects.toMatchObject({ statusCode: 429 });
  });

  // The rows ChatCompletionProcess writes for a turn its uncharged-turn allowance covers in full, in part or not at all.
  it('counts an empty or errored chat turn at what it was charged, not at what it cost', async () => {
    store({ chat: { dailyLimit: 30 } });
    await spend('chat', 0, { costUsd: 5 });
    await spend('chat', 0, { costUsd: 5, status: 'error' });
    await expect(check()).resolves.toBeUndefined();

    await spend('chat', 29, { costUsd: 5, status: 'error' });
    await expect(check()).resolves.toBeUndefined();
    await spend('chat', 1, { costUsd: 5 });
    await expect(check()).rejects.toMatchObject({ statusCode: 429 });
  });

  it('does not count other features, org-billed work, or an earlier day', async () => {
    store({ chat: { dailyLimit: 1 }, image: { dailyLimit: 1 } });
    await spend('video_generation', 50);
    await spend('operations', 50);
    await spend('chat', 50, { ownerId: 'org-1', ownerType: CreditHolderType.Organization });
    await spend('chat', 50, { createdAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000) });
    await expect(check()).resolves.toBeUndefined();
    await expect(check({ feature: 'image' })).resolves.toBeUndefined();
  });

  it.each([
    ['no rules', {}, true, {}],
    ['a rule without a limit', { chat: { allowApiKey: false } }, true, {}],
    ['a limit of 0', { chat: { dailyLimit: 0 } }, true, {}],
    ['credits not enforced', { chat: { dailyLimit: 1 } }, false, {}],
    ['org billing', { chat: { dailyLimit: 1 } }, true, { billingOrganizationId: 'org-1' }],
  ])('reads neither the plan nor the spend with %s', async (_name, rules, enforced, overrides) => {
    // Credits can be switched off on self-host only.
    if (!enforced) vi.stubEnv('B4M_SELF_HOST', 'true');
    store(rules, enforced);
    const read = vi.spyOn(usageEventRepository, 'findDailySpendByUserForFeatures');
    const readHolds = vi.spyOn(pendingCreditHoldRepository, 'sumOutstandingForUser');
    await spend('chat', 500);
    await expect(check(overrides)).resolves.toBeUndefined();
    expect(mocks.tier).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(readHolds).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('passes a paid account and an admin', async () => {
    store({ chat: { dailyLimit: 1 } });
    await spend('chat', 500);
    await expect(check({ user: { ...user, isAdmin: true } as IUserDocument })).resolves.toBeUndefined();
    mocks.tier.mockResolvedValue('pro');
    await expect(check()).resolves.toBeUndefined();
  });

  it('holds an unreadable limit to the smallest one', async () => {
    store('{"chat":{"dailyLimit":"lots"}}');
    await expect(check()).resolves.toBeUndefined();
    await spend('chat', 1);
    await expect(check()).rejects.toMatchObject({ statusCode: 429 });
  });

  it.each(['settings', 'tier', 'spend', 'holds'])('admits the call when the %s read fails', async source => {
    store({ chat: { dailyLimit: 1 } });
    if (source !== 'holds') await spend('chat', 500);
    const failure = new Error('unavailable');
    if (source === 'settings') mocks.settings.mockRejectedValue(failure);
    if (source === 'tier') mocks.tier.mockRejectedValue(failure);
    if (source === 'spend') {
      vi.spyOn(usageEventRepository, 'findDailySpendByUserForFeatures').mockRejectedValue(failure);
    }
    if (source === 'holds') vi.spyOn(pendingCreditHoldRepository, 'sumOutstandingForUser').mockRejectedValue(failure);
    await expect(check()).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  describe('with the cheap lane', () => {
    const LANE_MODEL = 'cheap-model';
    const turnOf = (model: string, webSession = true): CheapLaneTurn => ({
      model,
      webSession,
      laneModels: [LANE_MODEL],
    });
    const laneTurn = turnOf(LANE_MODEL);
    const frontierTurn = turnOf('frontier-model');
    const laneSpend = { model: LANE_MODEL, requestMeta: { cheapLane: true } };
    const storeWithLane = (rules: object, lane: Record<string, string> = {}) =>
      mocks.settings.mockResolvedValue({
        enforceCredits: 'true',
        freeTierFeatureAccess: JSON.stringify(rules),
        cheapLaneEnabled: 'true',
        cheapLaneWebOnly: 'true',
        cheapLaneDailySpendCapCredits: '2000',
        ...lane,
      });

    it('leaves recorded lane chat out of the count, for a turn and for a caller that names none', async () => {
      storeWithLane({ chat: { dailyLimit: 30 } });
      await spend('chat', 500, laneSpend);
      await expect(check({ cheapLane: frontierTurn })).resolves.toBeUndefined();
      await expect(check()).resolves.toBeUndefined();
      await spend('chat', 30);
      await expect(check({ cheapLane: frontierTurn })).rejects.toMatchObject({ statusCode: 429 });
      await expect(check()).rejects.toMatchObject({ statusCode: 429 });
    });

    it('does not refuse a lane turn once the limit is used up', async () => {
      storeWithLane({ chat: { dailyLimit: 30 } });
      await spend('chat', 30);
      await expect(check({ cheapLane: laneTurn })).resolves.toBeUndefined();
    });

    it('goes by the recorded admission, so API-key chat on a lane model counts while Web Only is on', async () => {
      storeWithLane({ chat: { dailyLimit: 30 } });
      await spend('completion_api', 30, { model: LANE_MODEL });
      await expect(check({ cheapLane: frontierTurn })).rejects.toMatchObject({ statusCode: 429 });
      await expect(check({ cheapLane: turnOf(LANE_MODEL, false) })).rejects.toMatchObject({ statusCode: 429 });
    });

    it('counts prior lane spend for a non-web turn while Web Only is on', async () => {
      storeWithLane({ chat: { dailyLimit: 30 } });
      await spend('chat', 30, laneSpend);
      await expect(check({ cheapLane: frontierTurn })).resolves.toBeUndefined();
      await expect(check({ cheapLane: turnOf(LANE_MODEL, false) })).rejects.toMatchObject({ statusCode: 429 });
    });

    it.each([
      ['the switch is off', { cheapLaneEnabled: 'false' }],
      ['its ceiling is 0', { cheapLaneDailySpendCapCredits: '0' }],
    ])('counts and refuses all chat while %s', async (_name, lane) => {
      storeWithLane({ chat: { dailyLimit: 30 } }, lane);
      await spend('chat', 30, laneSpend);
      await expect(check()).rejects.toMatchObject({ statusCode: 429 });
      await expect(check({ cheapLane: laneTurn })).rejects.toMatchObject({ statusCode: 429 });
    });

    it('does not apply to the other features', async () => {
      storeWithLane({ image: { dailyLimit: 30 } });
      await spend('image_generation', 30, { requestMeta: { cheapLane: true } });
      await expect(check({ feature: 'image', cheapLane: laneTurn })).rejects.toMatchObject({ statusCode: 429 });
    });
  });
});
