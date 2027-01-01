import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PENDING_FREE_CREDITS_TAG, TooManyRequestsError, type IUserDocument } from '@bike4mind/common';

const mocks = vi.hoisted(() => ({
  settings: {} as Record<string, unknown>,
  tryIncrement: vi.fn(),
  isFreeTierCapUser: vi.fn(),
  checkFreeTierDailySpendCap: vi.fn(),
  emitCheapLaneMetric: vi.fn(async () => undefined),
  catalog: [] as unknown[],
  admits: vi.fn(),
  createModelAdmission: vi.fn(),
  outstandingHolds: vi.fn(),
}));

vi.mock('@bike4mind/utils/settings', () => ({
  getSettingsMap: vi.fn(async () => ({})),
  getSettingsValue: (key: string) => mocks.settings[key],
  getSettingsByNames: vi.fn(),
}));
vi.mock('@bike4mind/database/models/infra/ops/AdminSettingsModel', () => ({ adminSettingsRepository: {} }));
vi.mock('@bike4mind/database/models/infra/ops/CacheModel', () => ({
  cacheRepository: { tryIncrementWithinLimitFixedWindow: mocks.tryIncrement },
}));
vi.mock('@bike4mind/database/models/auth/ApiKeyModel', () => ({ apiKeyRepository: {} }));
vi.mock('@bike4mind/auth/apiKeyService', () => ({ getEffectiveLLMApiKeys: vi.fn(async () => ({})) }));
vi.mock('@bike4mind/llm-adapters', () => ({
  buildApiKeyTable: vi.fn(() => ({})),
  getAvailableModels: vi.fn(async () => mocks.catalog),
}));
vi.mock('@bike4mind/database/models/billing/UsageEventModel', () => ({ usageEventRepository: {} }));
vi.mock('@bike4mind/database/models/ai/GenerationJobModel', () => ({
  generationJobRepository: { findOutstandingHoldsForUser: mocks.outstandingHolds },
}));
vi.mock('./freeTierDailyCapGate', async importOriginal => ({
  utcMidnight: (await importOriginal<typeof import('./freeTierDailyCapGate')>()).utcMidnight,
  isFreeTierCapUser: mocks.isFreeTierCapUser,
  checkFreeTierDailySpendCap: mocks.checkFreeTierDailySpendCap,
  isFreeTierDailyCapError: (error: unknown) => error instanceof TooManyRequestsError,
}));
vi.mock('./cheapLaneMetric', () => ({ emitCheapLaneMetric: mocks.emitCheapLaneMetric }));
vi.mock('./modelAdmission', () => ({
  createModelAdmission: async (...args: unknown[]) => {
    mocks.createModelAdmission(...args);
    return { admits: mocks.admits };
  },
}));

import {
  admitCheapLaneTurn,
  CHEAP_LANE_RATE_LIMITED_ERROR_CODE,
  laneModelsFromCatalog,
  offerCheapLaneSwitch,
  pickCheapLaneSwitchModel,
} from './cheapLane';

const DAY_MS = 24 * 60 * 60 * 1000;
const perToken = (usdPer1M: number) => usdPer1M / 1_000_000;
const text = (id: string, outputUsdPer1M: number) => ({
  id,
  type: 'text',
  pricing: { 1_000_000: { input: perToken(outputUsdPer1M / 5), output: perToken(outputUsdPer1M) } },
});
const CHEAP = text('fixture-cheap', 0.5);
const PRICEY = text('fixture-pricey', 40);

const user = (overrides: Partial<IUserDocument> = {}) =>
  ({
    id: 'u1',
    isAdmin: false,
    tags: [],
    createdAt: new Date(Date.now() - 30 * DAY_MS),
    ...overrides,
  }) as IUserDocument;
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as Parameters<
  typeof admitCheapLaneTurn
>[0]['logger'];

const admit = (overrides: Partial<Parameters<typeof admitCheapLaneTurn>[0]> = {}) =>
  admitCheapLaneTurn({ user: user(), request: { model: CHEAP.id, webSession: true }, logger, ...overrides });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.settings = {
    enforceCredits: true,
    newAccountSpendCapDays: 7,
    cheapLaneEnabled: true,
    cheapLaneWebOnly: true,
    cheapLaneMaxOutputUsdPer1M: 3,
    cheapLaneMaxPromptTokens: 100_000,
    cheapLaneDailySpendCapCredits: 1_000,
    cheapLaneRequestsPerMinute: 10,
    freeTierAllowedModels: [CHEAP.id, PRICEY.id],
  };
  mocks.catalog = [CHEAP, PRICEY];
  mocks.isFreeTierCapUser.mockResolvedValue(true);
  mocks.outstandingHolds.mockResolvedValue([]);
  mocks.tryIncrement.mockResolvedValue({ success: true, count: 1, expiresAt: new Date(Date.now() + 60_000) });
});

describe('pickCheapLaneSwitchModel', () => {
  const pick = (laneModels: string[]) =>
    pickCheapLaneSwitchModel({ user: user(), laneModels, viaApiKey: false, logger });

  it('takes the first listed model the account may use', async () => {
    mocks.admits.mockImplementation(async (id: string) => id !== 'first');
    await expect(pick(['first', 'second', 'third'])).resolves.toBe('second');
  });

  it('picks nothing when no model is open, the lane is empty or the check fails', async () => {
    mocks.admits.mockResolvedValue(false);
    await expect(pick(['first'])).resolves.toBeUndefined();
    await expect(pick([])).resolves.toBeUndefined();
    mocks.admits.mockRejectedValue(new Error('read failed'));
    await expect(pick(['first'])).resolves.toBeUndefined();
  });
});

describe('admitCheapLaneTurn', () => {
  it('reads nothing past the settings while the switch is off', async () => {
    mocks.settings.cheapLaneEnabled = false;
    await expect(admit()).resolves.toEqual({ turn: undefined, inLane: false, capped: false });
    expect(mocks.tryIncrement).not.toHaveBeenCalled();
    expect(mocks.isFreeTierCapUser).not.toHaveBeenCalled();
  });

  it('keeps ordinary admission after the daily ceiling is cleared, including for queued turns', async () => {
    mocks.settings.cheapLaneDailySpendCapCredits = 0;
    await expect(admit({ previousAdmission: { model: CHEAP.id, requestsPerMinute: 10 } })).resolves.toEqual({
      turn: undefined,
      inLane: false,
      capped: false,
    });
    expect(mocks.tryIncrement).not.toHaveBeenCalled();
    expect(mocks.isFreeTierCapUser).not.toHaveBeenCalled();
  });

  it('gives a free account on a lane model the lane, the prompt ceiling and the rate limit', async () => {
    const admission = await admit();
    expect(admission).toEqual({
      turn: { model: CHEAP.id, webSession: true, laneModels: [CHEAP.id] },
      inLane: true,
      capped: true,
      maxPromptTokens: 100_000,
      checkToolSpend: expect.any(Function),
      queuedAdmission: { model: CHEAP.id, requestsPerMinute: 10 },
    });
    expect(mocks.tryIncrement).toHaveBeenCalledWith('rate-limit:u1:cheap-lane-turns', 10, 60_000);
    expect(mocks.emitCheapLaneMetric).toHaveBeenCalledWith('taken', 'none');
  });

  it('counts the credits unfinished generation jobs hold today toward a paid tool charge', async () => {
    const admission = await admit();
    mocks.outstandingHolds.mockResolvedValue([
      { at: new Date(), credits: 30 },
      { at: new Date(), credits: 12 },
    ]);
    await admission.checkToolSpend?.(100);
    expect(mocks.checkFreeTierDailySpendCap).toHaveBeenLastCalledWith(expect.objectContaining({ pendingCredits: 142 }));
    const [userId, since] = mocks.outstandingHolds.mock.lastCall as [string, Date];
    expect(userId).toBe('u1');
    expect(since.toISOString()).toMatch(/T00:00:00.000Z$/);
  });

  it('checks the charge alone when the outstanding holds cannot be read', async () => {
    const admission = await admit();
    mocks.outstandingHolds.mockRejectedValue(new Error('read failed'));
    await expect(admission.checkToolSpend?.(100)).resolves.toBeUndefined();
    expect(mocks.checkFreeTierDailySpendCap).toHaveBeenLastCalledWith(expect.objectContaining({ pendingCredits: 100 }));
  });

  it('checks a paid tool charge in a capped lane turn against the ordinary daily cap', async () => {
    const admission = await admit();
    mocks.checkFreeTierDailySpendCap.mockResolvedValueOnce(undefined);
    await expect(admission.checkToolSpend?.(120)).resolves.toBeUndefined();
    expect(mocks.checkFreeTierDailySpendCap).toHaveBeenCalledWith(
      expect.objectContaining({ billingOrganizationId: null, pendingCredits: 120 })
    );
    // No cheapLane turn is passed: the gate counts the charge as ordinary spend, with lane spend left out.
    expect(mocks.checkFreeTierDailySpendCap.mock.calls[0][0]).not.toHaveProperty('cheapLane');

    mocks.checkFreeTierDailySpendCap.mockRejectedValueOnce(new TooManyRequestsError('cap'));
    await expect(admission.checkToolSpend?.(120)).rejects.toMatchObject({
      additionalInfo: { errorCode: 'insufficient_credits' },
    });
  });

  it.each([DAY_MS, 30 * DAY_MS])('keeps ordinary admission for a paid account at age %s ms', async ageMs => {
    mocks.isFreeTierCapUser.mockResolvedValue(false);
    const admission = await admit({
      user: user({ createdAt: new Date(Date.now() - ageMs) }),
      previousAdmission: { model: CHEAP.id, requestsPerMinute: 10 },
    });
    expect(admission).toEqual({
      turn: { model: CHEAP.id, webSession: true, laneModels: [] },
      inLane: false,
      capped: false,
      queuedAdmission: { model: CHEAP.id, requestsPerMinute: null },
    });
    expect(mocks.tryIncrement).not.toHaveBeenCalled();
  });

  it.each([
    ['an admin', { user: user({ isAdmin: true }) }],
    ['an org-billed turn', { billingOrganizationId: 'org-1' }],
  ])('applies no limits to %s', async (_label, overrides) => {
    const admission = await admit(overrides);
    expect(admission.capped).toBe(false);
    expect(mocks.tryIncrement).not.toHaveBeenCalled();
  });

  it('answers the rate limit with the 429 shape and Retry-After', async () => {
    mocks.tryIncrement.mockResolvedValue({ success: false, count: 10, expiresAt: new Date(Date.now() + 30_000) });
    const error = await admit().catch((err: unknown) => err);
    expect(error).toBeInstanceOf(TooManyRequestsError);
    expect((error as TooManyRequestsError).additionalInfo).toMatchObject({
      errorCode: CHEAP_LANE_RATE_LIMITED_ERROR_CODE,
      retryAfter: 30,
    });
    expect(mocks.emitCheapLaneMetric).toHaveBeenCalledExactlyOnceWith('refused', 'requestsPerMinute');
  });

  it('turns the rate limit off at 0', async () => {
    mocks.settings.cheapLaneRequestsPerMinute = 0;
    await expect(admit()).resolves.toMatchObject({ inLane: true, capped: true });
    expect(mocks.tryIncrement).not.toHaveBeenCalled();
  });

  it('uses a matching earlier admission without counting the rate again', async () => {
    await expect(admit({ previousAdmission: { model: CHEAP.id, requestsPerMinute: 10 } })).resolves.toMatchObject({
      inLane: true,
      maxPromptTokens: 100_000,
    });
    expect(mocks.tryIncrement).not.toHaveBeenCalled();
    expect(mocks.emitCheapLaneMetric).not.toHaveBeenCalled();
  });

  it.each([null, 0, 11])('keeps ordinary caps after the door recorded a rate limit of %s', async requestsPerMinute => {
    await expect(admit({ previousAdmission: { model: CHEAP.id, requestsPerMinute } })).resolves.toMatchObject({
      turn: { model: CHEAP.id, webSession: true, laneModels: [] },
      inLane: false,
    });
    expect(mocks.tryIncrement).not.toHaveBeenCalled();
  });

  it('keeps ordinary caps if the admission names a different model', async () => {
    await expect(admit({ previousAdmission: { model: PRICEY.id, requestsPerMinute: 10 } })).resolves.toMatchObject({
      turn: undefined,
      inLane: false,
    });
    expect(mocks.tryIncrement).not.toHaveBeenCalled();
  });

  it.each([CHEAP.id, PRICEY.id])('keeps ordinary caps on API-key turns on %s under Web Only', async model => {
    await expect(admit({ request: { model, webSession: false } })).resolves.toMatchObject({
      turn: { model, webSession: false, laneModels: [] },
      inLane: false,
      capped: false,
    });
    expect(mocks.tryIncrement).not.toHaveBeenCalled();
  });

  it('returns the lane list for a frontier turn so its caps can leave lane spend out', async () => {
    const admission = await admit({ request: { model: PRICEY.id, webSession: true } });
    expect(admission).toMatchObject({ inLane: false, turn: { model: PRICEY.id, laneModels: [CHEAP.id] } });
  });

  it('keeps ordinary admission if the free tier cannot be verified', async () => {
    mocks.isFreeTierCapUser.mockRejectedValue(new Error('subscriptions unavailable'));
    await expect(admit()).resolves.toMatchObject({ turn: { laneModels: [] }, inLane: false, capped: false });
    expect(mocks.tryIncrement).not.toHaveBeenCalled();
  });

  it('leaves every model on the normal caps when the catalog is unavailable', async () => {
    const { getAvailableModels } = await import('@bike4mind/llm-adapters');
    vi.mocked(getAvailableModels).mockRejectedValueOnce(new Error('catalog down'));
    await expect(admit()).resolves.toMatchObject({ inLane: false, turn: { laneModels: [] } });
  });
});

describe('admitCheapLaneTurn for an account out of credits', () => {
  const broke = (overrides: Partial<IUserDocument> = {}) => user({ currentCredits: 0, ...overrides });

  beforeEach(() => {
    mocks.settings.cheapLaneOutOfCreditsDailyBudgetUsd = 10;
    // A paid account: running out is about the balance, not the plan.
    mocks.isFreeTierCapUser.mockResolvedValue(false);
  });

  it('gives a lane turn the platform budget and refuses paid tools', async () => {
    const admission = await admit({ user: broke() });
    expect(admission).toMatchObject({ inLane: true, capped: true, outOfCredits: true });
    expect(admission.budget).toBeDefined();
    await expect(admission.checkToolSpend?.(5)).rejects.toThrow('out of credits');
  });

  it('marks a turn on another model without giving it the budget', async () => {
    const admission = await admit({ user: broke(), request: { model: PRICEY.id, webSession: true } });
    expect(admission).toMatchObject({ inLane: false, outOfCredits: true, turn: { laneModels: [CHEAP.id] } });
    expect(admission.budget).toBeUndefined();
  });

  it.each([
    ['the budget is 0', () => (mocks.settings.cheapLaneOutOfCreditsDailyBudgetUsd = 0), {}],
    ['the balance still covers a turn', () => undefined, { user: broke({ currentCredits: 500 }) }],
    ['signup credits are pending', () => undefined, { user: broke({ tags: [PENDING_FREE_CREDITS_TAG] }) }],
    [
      'the account is under an intervention hold',
      () => undefined,
      { user: broke({ interventionHolds: [{ releasedAt: null, expiresAt: new Date(Date.now() + DAY_MS) }] as never }) },
    ],
    [
      'an API key made the request, even with Web Only off',
      () => (mocks.settings.cheapLaneWebOnly = false),
      { request: { model: CHEAP.id, webSession: false } },
    ],
  ])('does not pay when %s', async (_label, arrange, overrides) => {
    arrange();
    const admission = await admit({ user: broke(), ...overrides });
    expect(admission.outOfCredits).toBeUndefined();
    expect(admission.budget).toBeUndefined();
  });

  it('skips the per-minute limit only when asked', async () => {
    await admit({ user: broke(), skipRateLimit: true });
    expect(mocks.tryIncrement).not.toHaveBeenCalled();
    await admit({ user: broke() });
    expect(mocks.tryIncrement).toHaveBeenCalledTimes(1);
  });
});

describe('offerCheapLaneSwitch', () => {
  const refused = {
    turn: { model: PRICEY.id, webSession: true, laneModels: [CHEAP.id] },
    inLane: false,
    capped: false,
  };
  const offer = (errorCode: string, admission: Parameters<typeof offerCheapLaneSwitch>[0]['admission'] = refused) =>
    offerCheapLaneSwitch({ user: user(), admission, from: PRICEY.id, errorCode, logger });

  beforeEach(() => {
    mocks.admits.mockReset();
    mocks.admits.mockResolvedValue(true);
    mocks.checkFreeTierDailySpendCap.mockReset();
  });

  it('names the lane model and the limit that was hit', async () => {
    await expect(offer('daily_free_limit_reached')).resolves.toEqual({
      from: PRICEY.id,
      to: CHEAP.id,
      reason: 'daily_limit',
    });
    await expect(offer('insufficient_credits', { ...refused, outOfCredits: true })).resolves.toMatchObject({
      reason: 'out_of_credits',
    });
  });

  it('picks the model under the rules of the completions endpoint the switch is resent through', async () => {
    await offer('daily_free_limit_reached');
    expect(mocks.createModelAdmission).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      false,
      expect.objectContaining({ feature: 'chat', viaApiKey: false, directApi: true })
    );
  });

  it('offers nothing the lane could not serve', async () => {
    await expect(offer('insufficient_credits')).resolves.toBeUndefined();
    await expect(offer('spend_frozen')).resolves.toBeUndefined();
    await expect(offer('daily_free_limit_reached', { ...refused, inLane: true })).resolves.toBeUndefined();
    mocks.checkFreeTierDailySpendCap.mockRejectedValue(new TooManyRequestsError('lane ceiling'));
    await expect(offer('daily_free_limit_reached')).resolves.toBeUndefined();
  });
});

describe('laneModelsFromCatalog', () => {
  it('logs a model the price guardrail keeps out once per ceiling', () => {
    const info = vi.fn();
    const settings = {
      enabled: true,
      webOnly: true,
      listedModels: ['fixture-logged-once'],
      maxOutputUsdPer1M: 3,
      maxPromptTokens: 100_000,
      dailySpendCapCredits: 0,
      requestsPerMinute: 10,
      outOfCreditsDailyBudgetUsd: 0,
    };
    const catalog = [text('fixture-logged-once', 40)];
    expect(laneModelsFromCatalog(settings, catalog, { info } as never)).toEqual([]);
    laneModelsFromCatalog(settings, catalog, { info } as never);
    expect(info).toHaveBeenCalledTimes(1);
    expect(info.mock.calls[0][1]).toMatchObject({
      model: 'fixture-logged-once',
      outputUsdPer1M: 40,
      ceilingUsdPer1M: 3,
    });
  });
});
