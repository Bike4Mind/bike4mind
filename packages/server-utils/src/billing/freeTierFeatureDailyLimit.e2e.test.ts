import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CreditHolderType, type IUserDocument, type UsageEventFeature } from '@bike4mind/common';
import { mongoose, UsageEvent } from '@bike4mind/database';
import { usageEventRepository } from '@bike4mind/database/models/billing/UsageEventModel';
import '@bike4mind/database/models/billing/UserLimitEventModel';
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../../../packages/database/src/__test__/createMongoServer';

const mocks = vi.hoisted(() => ({ settings: vi.fn(), tier: vi.fn() }));
vi.mock('../utils/userRateTier', () => ({ resolveUserRateTier: mocks.tier }));
vi.mock('@bike4mind/utils/settings', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/utils/settings')>()),
  getSettingsMap: mocks.settings,
}));

import { isFreeTierDailyCapError } from './freeTierDailyCapGate';
import { checkFreeTierFeatureDailyLimit, dailyCapRefusal } from './freeTierFeatureDailyLimit';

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
  await Promise.all([UsageEvent.deleteMany({}), limitEvents().deleteMany({})]);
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
      message: 'Daily free-tier chat limit reached. Try again tomorrow.',
      retryAfterSeconds: expect.any(Number),
    });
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
    await spend('chat', 500);
    await expect(check(overrides)).resolves.toBeUndefined();
    expect(mocks.tier).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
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

  it.each(['settings', 'tier', 'spend'])('admits the call when the %s read fails', async source => {
    store({ chat: { dailyLimit: 1 } });
    await spend('chat', 500);
    const failure = new Error('unavailable');
    if (source === 'settings') mocks.settings.mockRejectedValue(failure);
    if (source === 'tier') mocks.tier.mockRejectedValue(failure);
    if (source === 'spend') {
      vi.spyOn(usageEventRepository, 'findDailySpendByUserForFeatures').mockRejectedValue(failure);
    }
    await expect(check()).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });
});
