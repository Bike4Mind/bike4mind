import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IUserDocument } from '@bike4mind/common';
import { DAILY_FREE_LIMIT_REACHED_ERROR_CODE, TooManyRequestsError } from '@bike4mind/common';
import { withholdAdminRole } from '../auth/apiKeyAdminScope';

// Hoisted mocks (vi.hoisted runs before imports)
const {
  getSettingsMapMock,
  getSettingsValueMock,
  resolveUserRateTierMock,
  findDailySpendByUserMock,
  systemCostUsdByUserSinceMock,
  findByIdMock,
} = vi.hoisted(() => ({
  getSettingsMapMock: vi.fn().mockResolvedValue({}),
  getSettingsValueMock: vi.fn(),
  resolveUserRateTierMock: vi.fn(),
  findDailySpendByUserMock: vi.fn(),
  systemCostUsdByUserSinceMock: vi.fn(),
  findByIdMock: vi.fn(),
}));

vi.mock('@bike4mind/utils/settings', () => ({
  getSettingsMap: getSettingsMapMock,
  getSettingsValue: getSettingsValueMock,
}));

vi.mock('@bike4mind/database/models/infra/ops/AdminSettingsModel', () => ({
  adminSettingsRepository: {},
}));

vi.mock('@bike4mind/database/models/billing/UserLimitEventModel', () => ({
  userLimitEventRepository: { record: vi.fn().mockResolvedValue(undefined) },
}));

vi.mock('../utils/userRateTier', () => ({
  resolveUserRateTier: resolveUserRateTierMock,
}));

import { checkFreeTierDailySpendCap, isFreeTierDailyCapError } from './freeTierDailyCapGate';

/** Build a minimal IUserDocument with a given account age. */
function makeUser(ageMs: number): IUserDocument {
  return {
    id: 'user-1',
    createdAt: new Date(Date.now() - ageMs),
    updatedAt: new Date(),
    isAdmin: false,
    tags: [],
  } as unknown as IUserDocument;
}

const DAY_MS = 24 * 60 * 60 * 1000;

const mockLogger = { warn: vi.fn(), error: vi.fn(), info: vi.fn() } as unknown as Parameters<
  typeof checkFreeTierDailySpendCap
>[0]['logger'];

const mockUsageRepo = {
  findDailySpendByUser: findDailySpendByUserMock,
  systemCostUsdByUserSince: systemCostUsdByUserSinceMock,
} as unknown as Parameters<typeof checkFreeTierDailySpendCap>[0]['usageEventRepository'];

const mockUserRepo = { findById: findByIdMock };

/** Shorthand: call the gate for a user of a given age. */
function callGate(user: IUserDocument) {
  findByIdMock.mockResolvedValue(user);
  return checkFreeTierDailySpendCap({
    userId: user.id,
    userRepository: mockUserRepo,
    usageEventRepository: mockUsageRepo,
    logger: mockLogger,
  });
}

describe('checkFreeTierDailySpendCap', () => {
  it('preserves the admin billing exemption when a key withholds admin permissions', async () => {
    getSettingsValueMock.mockImplementation((key: string) => (key === 'enforceCredits' ? true : 200));
    const user = withholdAdminRole({ ...makeUser(10 * DAY_MS), isAdmin: true });

    await expect(callGate(user)).resolves.toBeUndefined();

    expect(user.isAdmin).toBe(false);
    expect(resolveUserRateTierMock).not.toHaveBeenCalled();
    expect(findDailySpendByUserMock).not.toHaveBeenCalled();
  });

  beforeEach(() => {
    vi.resetAllMocks();
    getSettingsMapMock.mockResolvedValue({});
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-27T12:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ['one millisecond before 24 hours', DAY_MS - 1, 300, false],
    ['exactly 24 hours', DAY_MS, 300, true],
    ['one millisecond before 7 days', 7 * DAY_MS - 1, 200, false],
    ['exactly 7 days', 7 * DAY_MS, 200, true],
  ])('selects the correct allowance at %s', async (_, age, spend, refused) => {
    getSettingsValueMock.mockImplementation((key: string) => {
      if (key === 'enforceCredits') return true;
      if (key === 'freeTierDailySpendCapCredits') return 200;
      if (key === 'freeTierDay1SpendCapCredits') return 500;
      if (key === 'freeTierDays2To7SpendCapCredits') return 300;
      return undefined;
    });
    resolveUserRateTierMock.mockResolvedValue('free');
    findDailySpendByUserMock.mockResolvedValue(spend);

    const result = callGate(makeUser(age));
    if (refused) {
      await expect(result).rejects.toBeInstanceOf(TooManyRequestsError);
      return;
    }
    await expect(result).resolves.toMatchObject({ resetAt: new Date('2026-10-28T00:00:00.000Z') });
  });

  it.each(['settings', 'user', 'tier'] as const)('fails open when the %s lookup rejects', async source => {
    const failure = new Error(`${source} unavailable`);
    const user = makeUser(10 * DAY_MS);
    getSettingsValueMock.mockImplementation((key: string) => {
      if (key === 'enforceCredits') return true;
      if (key === 'freeTierDailySpendCapCredits') return 200;
      return undefined;
    });
    findByIdMock.mockResolvedValue(user);
    resolveUserRateTierMock.mockResolvedValue('free');
    findDailySpendByUserMock.mockResolvedValue(500);
    if (source === 'settings') getSettingsMapMock.mockRejectedValueOnce(failure);
    if (source === 'user') findByIdMock.mockRejectedValueOnce(failure);
    if (source === 'tier') resolveUserRateTierMock.mockRejectedValueOnce(failure);

    await expect(
      checkFreeTierDailySpendCap({
        userId: user.id,
        userRepository: mockUserRepo,
        usageEventRepository: mockUsageRepo,
        logger: mockLogger,
      })
    ).resolves.toBeUndefined();

    expect(findDailySpendByUserMock).not.toHaveBeenCalled();
    expect(mockLogger.warn).toHaveBeenCalledWith('[freeTierDailyCapGate] cap check failed; allowing request', {
      error: failure,
    });
  });

  it('skips when enforceCredits is off', async () => {
    getSettingsValueMock.mockImplementation((key: string) => {
      if (key === 'enforceCredits') return false;
      return undefined;
    });

    await callGate(makeUser(DAY_MS));

    // The user lookup must not run when enforcement is disabled.
    expect(findByIdMock).not.toHaveBeenCalled();
    expect(resolveUserRateTierMock).not.toHaveBeenCalled();
    expect(findDailySpendByUserMock).not.toHaveBeenCalled();
  });

  it('skips when tier is not free', async () => {
    getSettingsValueMock.mockImplementation((key: string) => {
      if (key === 'enforceCredits') return true;
      if (key === 'freeTierDailySpendCapCredits') return 200;
      return undefined;
    });
    resolveUserRateTierMock.mockResolvedValue('pro');

    await callGate(makeUser(DAY_MS));

    expect(findDailySpendByUserMock).not.toHaveBeenCalled();
  });

  it.each([
    ['exempts a credit buyer with no plan', new Date('2026-10-01T00:00:00Z'), false],
    ['caps an account with no plan and no purchase', null, true],
  ])('%s: the purchase stamp reaches the paid-standing tier', async (_label, lastCreditsPurchasedAt, capped) => {
    getSettingsValueMock.mockImplementation((key: string) => {
      if (key === 'enforceCredits') return true;
      if (key === 'freeTierDailySpendCapCredits') return 200;
      return undefined;
    });
    resolveUserRateTierMock.mockImplementation(async (user: { lastCreditsPurchasedAt?: Date | null }) =>
      user.lastCreditsPurchasedAt ? 'basic' : 'free'
    );
    findDailySpendByUserMock.mockResolvedValue(500);
    const call = callGate({ ...makeUser(10 * DAY_MS), lastCreditsPurchasedAt } as unknown as IUserDocument);

    if (capped) await expect(call).rejects.toThrow('Daily free-tier credit limit reached');
    else await expect(call).resolves.toBeUndefined();
  });

  it('skips when steady-state cap is 0', async () => {
    getSettingsValueMock.mockImplementation((key: string) => {
      if (key === 'enforceCredits') return true;
      if (key === 'freeTierDailySpendCapCredits') return 0;
      return undefined;
    });
    resolveUserRateTierMock.mockResolvedValue('free');

    await callGate(makeUser(10 * DAY_MS));

    expect(findByIdMock).not.toHaveBeenCalled();
    expect(resolveUserRateTierMock).not.toHaveBeenCalled();
    expect(findDailySpendByUserMock).not.toHaveBeenCalled();
  });

  it('uses day-1 cap for an account under 24 hours old', async () => {
    getSettingsValueMock.mockImplementation((key: string) => {
      if (key === 'enforceCredits') return true;
      if (key === 'freeTierDailySpendCapCredits') return 200;
      if (key === 'freeTierDay1SpendCapCredits') return 500;
      return undefined;
    });
    resolveUserRateTierMock.mockResolvedValue('free');
    findDailySpendByUserMock.mockResolvedValue(300);

    // Under cap - should NOT throw
    await expect(callGate(makeUser(1 * 60 * 60 * 1000))).resolves.toMatchObject({
      limitCredits: 500,
      remainingCredits: 200,
    });
  });

  it('throws when day-1 cap is exceeded', async () => {
    getSettingsValueMock.mockImplementation((key: string) => {
      if (key === 'enforceCredits') return true;
      if (key === 'freeTierDailySpendCapCredits') return 200;
      if (key === 'freeTierDay1SpendCapCredits') return 500;
      return undefined;
    });
    resolveUserRateTierMock.mockResolvedValue('free');
    findDailySpendByUserMock.mockResolvedValue(500);

    await expect(callGate(makeUser(1 * 60 * 60 * 1000))).rejects.toBeInstanceOf(TooManyRequestsError);
  });

  it('uses days-2-7 cap for an account 2 days old', async () => {
    getSettingsValueMock.mockImplementation((key: string) => {
      if (key === 'enforceCredits') return true;
      if (key === 'freeTierDailySpendCapCredits') return 200;
      if (key === 'freeTierDay1SpendCapCredits') return 500;
      if (key === 'freeTierDays2To7SpendCapCredits') return 300;
      return undefined;
    });
    resolveUserRateTierMock.mockResolvedValue('free');
    findDailySpendByUserMock.mockResolvedValue(350);

    await expect(callGate(makeUser(2 * DAY_MS))).rejects.toBeInstanceOf(TooManyRequestsError);
  });

  it('holds a restricted free user to the free-tier cap', async () => {
    getSettingsValueMock.mockImplementation((key: string) => {
      if (key === 'enforceCredits') return true;
      if (key === 'freeTierDailySpendCapCredits') return 200;
      return undefined;
    });
    resolveUserRateTierMock.mockImplementation(async (user: { throttle?: unknown }) =>
      user.throttle ? 'shadow' : 'free'
    );
    findDailySpendByUserMock.mockResolvedValue(201);
    const user = Object.assign(makeUser(10 * DAY_MS), {
      throttle: { tier: 'shadow', reason: 'test', source: 'admin', changedAt: new Date() },
    });

    await expect(callGate(user)).rejects.toBeInstanceOf(TooManyRequestsError);
  });

  it('uses steady-state cap for an account older than 7 days', async () => {
    getSettingsValueMock.mockImplementation((key: string) => {
      if (key === 'enforceCredits') return true;
      if (key === 'freeTierDailySpendCapCredits') return 200;
      return undefined;
    });
    resolveUserRateTierMock.mockResolvedValue('free');
    findDailySpendByUserMock.mockResolvedValue(201);

    await expect(callGate(makeUser(10 * DAY_MS))).rejects.toBeInstanceOf(TooManyRequestsError);
  });

  it('falls back to steady-state cap when day-1 cap is 0', async () => {
    getSettingsValueMock.mockImplementation((key: string) => {
      if (key === 'enforceCredits') return true;
      if (key === 'freeTierDailySpendCapCredits') return 200;
      if (key === 'freeTierDay1SpendCapCredits') return 0;
      return undefined;
    });
    resolveUserRateTierMock.mockResolvedValue('free');
    findDailySpendByUserMock.mockResolvedValue(150);

    // A day-1 cap of 0 would refuse any spend; falling back to the steady-state 200 lets 150 through.
    await expect(callGate(makeUser(1 * 60 * 60 * 1000))).resolves.toMatchObject({
      limitCredits: 200,
      remainingCredits: 50,
    });
  });

  it('falls back to steady-state cap when days-2-7 cap is 0', async () => {
    getSettingsValueMock.mockImplementation((key: string) => {
      if (key === 'enforceCredits') return true;
      if (key === 'freeTierDailySpendCapCredits') return 200;
      if (key === 'freeTierDays2To7SpendCapCredits') return 0;
      return undefined;
    });
    resolveUserRateTierMock.mockResolvedValue('free');
    findDailySpendByUserMock.mockResolvedValue(150);

    // A days-2-7 cap of 0 would refuse any spend; falling back to the steady-state 200 lets 150 through.
    await expect(callGate(makeUser(2 * DAY_MS))).resolves.toMatchObject({ limitCredits: 200, remainingCredits: 50 });
  });

  it('fails open on a transient DB error', async () => {
    getSettingsValueMock.mockImplementation((key: string) => {
      if (key === 'enforceCredits') return true;
      if (key === 'freeTierDailySpendCapCredits') return 200;
      return undefined;
    });
    resolveUserRateTierMock.mockResolvedValue('free');
    findDailySpendByUserMock.mockRejectedValue(new Error('DB timeout'));

    // Should NOT throw - fail open
    await expect(callGate(makeUser(10 * DAY_MS))).resolves.toBeUndefined();

    expect(mockLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('[freeTierDailyCapGate]'),
      expect.objectContaining({ error: expect.any(Error) })
    );
  });

  it('refuses at exactly the cap and allows one credit under it', async () => {
    getSettingsValueMock.mockImplementation((key: string) => {
      if (key === 'enforceCredits') return true;
      if (key === 'freeTierDailySpendCapCredits') return 200;
      return undefined;
    });
    resolveUserRateTierMock.mockResolvedValue('free');
    const user = makeUser(10 * DAY_MS);

    findDailySpendByUserMock.mockResolvedValue(199);
    await expect(callGate(user)).resolves.toMatchObject({ limitCredits: 200, remainingCredits: 1 });

    findDailySpendByUserMock.mockResolvedValue(200);
    await expect(callGate(user)).rejects.toBeInstanceOf(TooManyRequestsError);
  });

  it('tags the refusal with the registered errorCode and a Retry-After until UTC midnight', async () => {
    getSettingsValueMock.mockImplementation((key: string) => {
      if (key === 'enforceCredits') return true;
      if (key === 'freeTierDailySpendCapCredits') return 200;
      return undefined;
    });
    resolveUserRateTierMock.mockResolvedValue('free');
    findDailySpendByUserMock.mockResolvedValue(250);

    const error = await callGate(makeUser(10 * DAY_MS)).catch((caught: unknown) => caught);

    expect(isFreeTierDailyCapError(error)).toBe(true);
    const info = (error as TooManyRequestsError).additionalInfo;
    expect(info).toMatchObject({ errorCode: DAILY_FREE_LIMIT_REACHED_ERROR_CODE });
    expect(info).not.toHaveProperty('spentToday');
    expect(info).not.toHaveProperty('dailyCap');
    expect(info?.retryAfter).toBeGreaterThan(0);
    expect(info?.retryAfter).toBeLessThanOrEqual(DAY_MS / 1000);

    const now = new Date();
    const startOfDay = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    expect(findDailySpendByUserMock).toHaveBeenLastCalledWith('user-1', startOfDay);
  });

  it('applies the steady-state cap to a user without createdAt instead of failing open', async () => {
    getSettingsValueMock.mockImplementation((key: string) => {
      if (key === 'enforceCredits') return true;
      if (key === 'freeTierDailySpendCapCredits') return 200;
      if (key === 'freeTierDay1SpendCapCredits') return 500;
      return undefined;
    });
    resolveUserRateTierMock.mockResolvedValue('free');
    findDailySpendByUserMock.mockResolvedValue(300);
    const legacyUser = { id: 'user-1', isAdmin: false, tags: [] } as unknown as IUserDocument;

    await expect(callGate(legacyUser)).rejects.toBeInstanceOf(TooManyRequestsError);
  });

  it('returns without checking when the user is not found', async () => {
    getSettingsValueMock.mockImplementation((key: string) => {
      if (key === 'enforceCredits') return true;
      return undefined;
    });
    findByIdMock.mockResolvedValue(null);

    await expect(
      checkFreeTierDailySpendCap({
        userId: 'ghost-user',
        userRepository: mockUserRepo,
        usageEventRepository: mockUsageRepo,
        logger: mockLogger,
      })
    ).resolves.toBeUndefined();

    expect(resolveUserRateTierMock).not.toHaveBeenCalled();
  });

  it('skips the extra DB read when the caller passes the resolved user directly', async () => {
    getSettingsValueMock.mockImplementation((key: string) => {
      if (key === 'enforceCredits') return true;
      if (key === 'freeTierDailySpendCapCredits') return 200;
      return undefined;
    });
    resolveUserRateTierMock.mockResolvedValue('pro');

    await checkFreeTierDailySpendCap({
      user: makeUser(DAY_MS),
      usageEventRepository: mockUsageRepo,
      logger: mockLogger,
    });

    expect(findByIdMock).not.toHaveBeenCalled();
  });

  it('skips when billingOrganizationId is set (org-billed turn)', async () => {
    getSettingsValueMock.mockImplementation((key: string) => {
      if (key === 'enforceCredits') return true;
      if (key === 'freeTierDailySpendCapCredits') return 200;
      return undefined;
    });

    const user = makeUser(10 * DAY_MS);
    findByIdMock.mockResolvedValue(user);

    await expect(
      checkFreeTierDailySpendCap({
        userId: user.id,
        userRepository: mockUserRepo,
        billingOrganizationId: 'org-abc',
        usageEventRepository: mockUsageRepo,
        logger: mockLogger,
      })
    ).resolves.toBeUndefined();

    // Should not reach the tier lookup or spend query when the turn is org-billed.
    expect(resolveUserRateTierMock).not.toHaveBeenCalled();
    expect(findDailySpendByUserMock).not.toHaveBeenCalled();
  });

  it('skips when billingOrganizationId is set on a resolved-user call path', async () => {
    getSettingsValueMock.mockImplementation((key: string) => {
      if (key === 'enforceCredits') return true;
      if (key === 'freeTierDailySpendCapCredits') return 200;
      return undefined;
    });

    await expect(
      checkFreeTierDailySpendCap({
        user: makeUser(10 * DAY_MS),
        billingOrganizationId: 'org-xyz',
        usageEventRepository: mockUsageRepo,
        logger: mockLogger,
      })
    ).resolves.toBeUndefined();

    expect(resolveUserRateTierMock).not.toHaveBeenCalled();
    expect(findDailySpendByUserMock).not.toHaveBeenCalled();
  });

  it('does not treat an unrelated 429 as the daily cap', () => {
    expect(isFreeTierDailyCapError(new TooManyRequestsError('slow down'))).toBe(false);
  });

  it('fails open and logs when strict tier resolution cannot establish the org plan', async () => {
    getSettingsValueMock.mockImplementation((key: string) => {
      if (key === 'enforceCredits') return true;
      if (key === 'freeTierDailySpendCapCredits') return 200;
      return undefined;
    });
    const user = makeUser(10 * DAY_MS);
    const error = new Error('org subscriptions unavailable');
    resolveUserRateTierMock.mockRejectedValueOnce(error);
    findDailySpendByUserMock.mockResolvedValue(500);

    await expect(callGate(user)).resolves.toBeUndefined();

    expect(resolveUserRateTierMock).toHaveBeenCalledWith(
      { id: user.id, isAdmin: user.isAdmin, tags: user.tags },
      undefined,
      { strict: true }
    );
    expect(findDailySpendByUserMock).not.toHaveBeenCalled();
    expect(mockLogger.warn).toHaveBeenCalledWith('[freeTierDailyCapGate] cap check failed; allowing request', {
      error,
    });
  });

  describe('daily allowance', () => {
    const creditCap = (steadyCap: number, systemCapUsd?: number) =>
      getSettingsValueMock.mockImplementation((key: string) => {
        if (key === 'enforceCredits') return true;
        if (key === 'freeTierDailySpendCapCredits') return steadyCap;
        if (key === 'freeTierDailySystemCostCapUsd') return systemCapUsd;
        return undefined;
      });

    beforeEach(() => resolveUserRateTierMock.mockResolvedValue('free'));

    it('returns the limit, what is left rounded up, and the next UTC midnight', async () => {
      creditCap(1000);
      findDailySpendByUserMock.mockResolvedValue(812.4);

      await expect(callGate(makeUser(10 * DAY_MS))).resolves.toEqual({
        limitCredits: 1000,
        remainingCredits: 188,
        resetAt: new Date('2026-10-28T00:00:00.000Z'),
      });
    });

    it('returns nothing when only the system cost cap is configured', async () => {
      creditCap(0, 0.1);
      systemCostUsdByUserSinceMock.mockResolvedValue(0);

      await expect(callGate(makeUser(10 * DAY_MS))).resolves.toBeUndefined();
    });

    it('carries the allowance headers on the credit-cap refusal with nothing remaining', async () => {
      creditCap(1000);
      findDailySpendByUserMock.mockResolvedValue(1043);

      const error = (await callGate(makeUser(10 * DAY_MS)).catch((caught: unknown) => caught)) as TooManyRequestsError;

      expect(error.additionalInfo?.rateLimitHeaders).toEqual({
        'X-Daily-Credits-Limit': 1000,
        'X-Daily-Credits-Remaining': 0,
        'X-Daily-Credits-Reset': Date.parse('2026-10-28T00:00:00.000Z') / 1000,
      });
    });

    it('reports nothing remaining when the system cost cap refuses a caller with credits left', async () => {
      creditCap(1000, 0.1);
      findDailySpendByUserMock.mockResolvedValue(100);
      systemCostUsdByUserSinceMock.mockResolvedValue(0.2);

      const error = (await callGate(makeUser(10 * DAY_MS)).catch((caught: unknown) => caught)) as TooManyRequestsError;

      expect(error.additionalInfo?.rateLimitHeaders).toMatchObject({
        'X-Daily-Credits-Limit': 1000,
        'X-Daily-Credits-Remaining': 0,
      });
    });

    it('sends no allowance headers when only the system cost cap refuses', async () => {
      creditCap(0, 0.1);
      systemCostUsdByUserSinceMock.mockResolvedValue(0.2);

      const error = (await callGate(makeUser(10 * DAY_MS)).catch((caught: unknown) => caught)) as TooManyRequestsError;

      expect(isFreeTierDailyCapError(error)).toBe(true);
      expect(error.additionalInfo).not.toHaveProperty('rateLimitHeaders');
    });
  });

  describe('system cost cap', () => {
    const settingsWith = (steadyCap: number | undefined, systemCapUsd: number | undefined) =>
      getSettingsValueMock.mockImplementation((key: string) => {
        if (key === 'enforceCredits') return true;
        if (key === 'freeTierDailySpendCapCredits') return steadyCap;
        if (key === 'freeTierDailySystemCostCapUsd') return systemCapUsd;
        return undefined;
      });

    beforeEach(() => {
      resolveUserRateTierMock.mockResolvedValue('free');
      findDailySpendByUserMock.mockResolvedValue(0);
    });

    it('refuses at the system cost cap with the daily-limit code, even with the credit cap off', async () => {
      settingsWith(0, 0.1);
      systemCostUsdByUserSinceMock.mockResolvedValue(0.1);

      const error = await callGate(makeUser(10 * DAY_MS)).catch((caught: unknown) => caught);

      expect(isFreeTierDailyCapError(error)).toBe(true);
      expect((error as TooManyRequestsError).message).toBe('Daily free-tier usage limit reached. Try again tomorrow.');
      expect(systemCostUsdByUserSinceMock).toHaveBeenCalledWith('user-1', new Date('2026-10-27T00:00:00.000Z'));
      expect(findDailySpendByUserMock).not.toHaveBeenCalled();
      expect((error as TooManyRequestsError).additionalInfo?.retryAfter).toBe(12 * 60 * 60);
    });

    it('allows a user under both caps', async () => {
      settingsWith(200, 0.1);
      findDailySpendByUserMock.mockResolvedValue(10);
      systemCostUsdByUserSinceMock.mockResolvedValue(0.09);

      await expect(callGate(makeUser(10 * DAY_MS))).resolves.toMatchObject({
        limitCredits: 200,
        remainingCredits: 190,
      });
    });

    it('checks the credit cap first and skips the system read once it trips', async () => {
      settingsWith(200, 0.1);
      findDailySpendByUserMock.mockResolvedValue(200);

      await expect(callGate(makeUser(10 * DAY_MS))).rejects.toBeInstanceOf(TooManyRequestsError);
      expect(systemCostUsdByUserSinceMock).not.toHaveBeenCalled();
    });

    it('skips the system read when its cap is unset or 0', async () => {
      settingsWith(200, undefined);
      await expect(callGate(makeUser(10 * DAY_MS))).resolves.toMatchObject({ limitCredits: 200 });
      settingsWith(200, 0);
      await expect(callGate(makeUser(10 * DAY_MS))).resolves.toMatchObject({ limitCredits: 200 });

      expect(systemCostUsdByUserSinceMock).not.toHaveBeenCalled();
    });

    it.each([
      ['day-1', 60 * 60 * 1000],
      ['days 2-7', 2 * DAY_MS],
    ])('uses the steady-state cap when the %s cap is unset', async (_, age) => {
      settingsWith(200, undefined);
      findDailySpendByUserMock.mockResolvedValue(200);

      await expect(callGate(makeUser(age))).rejects.toBeInstanceOf(TooManyRequestsError);
    });

    it('looks the user up when the caller passes an explicit undefined user', async () => {
      settingsWith(0, 0.1);
      systemCostUsdByUserSinceMock.mockResolvedValue(0);
      findByIdMock.mockResolvedValue(makeUser(10 * DAY_MS));

      await checkFreeTierDailySpendCap({
        user: undefined,
        userId: 'user-1',
        userRepository: mockUserRepo,
        usageEventRepository: mockUsageRepo,
        logger: mockLogger,
      });

      expect(findByIdMock).toHaveBeenCalledWith('user-1');
    });

    it('returns without a tier or cost read when the user is not found', async () => {
      settingsWith(0, 0.1);
      findByIdMock.mockResolvedValue(null);

      await checkFreeTierDailySpendCap({
        userId: 'ghost-user',
        userRepository: mockUserRepo,
        usageEventRepository: mockUsageRepo,
        logger: mockLogger,
      });

      expect(resolveUserRateTierMock).not.toHaveBeenCalled();
      expect(systemCostUsdByUserSinceMock).not.toHaveBeenCalled();
    });

    it('fails open when the system cost read rejects', async () => {
      settingsWith(0, 0.1);
      systemCostUsdByUserSinceMock.mockRejectedValue(new Error('DB timeout'));

      await expect(callGate(makeUser(10 * DAY_MS))).resolves.toBeUndefined();
    });
  });
});

describe('checkFreeTierDailySpendCap with the cheap lane', () => {
  // Fixture ids: the lane's membership is resolved upstream (cheapLane.ts), so the gate only sees these lists.
  const LANE = ['fixture-cheap-a', 'fixture-cheap-b'];
  const laneTurn = (model: string, webSession = true) => ({ model, webSession, laneModels: LANE });

  const settingsWithLane = (overrides: Record<string, unknown> = {}) => {
    const values: Record<string, unknown> = {
      enforceCredits: true,
      freeTierDailySpendCapCredits: 200,
      cheapLaneEnabled: true,
      cheapLaneWebOnly: true,
      cheapLaneDailySpendCapCredits: 2_000,
      ...overrides,
    };
    getSettingsValueMock.mockImplementation((key: string) => values[key]);
  };

  const callWithTurn = (cheapLane: ReturnType<typeof laneTurn> | undefined, user = makeUser(10 * DAY_MS)) => {
    findByIdMock.mockResolvedValue(user);
    return checkFreeTierDailySpendCap({
      userId: user.id,
      userRepository: mockUserRepo,
      usageEventRepository: mockUsageRepo,
      logger: mockLogger,
      ...(cheapLane ? { cheapLane } : {}),
    });
  };

  beforeEach(() => {
    vi.resetAllMocks();
    getSettingsMapMock.mockResolvedValue({});
    resolveUserRateTierMock.mockResolvedValue('free');
    systemCostUsdByUserSinceMock.mockResolvedValue(0);
  });

  it('applies the independent ceiling to lane turns and the ordinary ceiling to frontier spend', async () => {
    settingsWithLane();
    // The lane spend is above the ordinary ceiling and below the lane ceiling.
    findDailySpendByUserMock.mockImplementation(
      async (_id: string, _since: Date, options?: { cheapLane?: 'only' | 'exclude' }) =>
        options?.cheapLane === 'exclude' ? 0 : 1_500
    );

    await expect(callWithTurn(laneTurn('fixture-cheap-a'))).resolves.toMatchObject({ remainingCredits: 500 });
    expect(findDailySpendByUserMock).toHaveBeenLastCalledWith('user-1', expect.any(Date), { cheapLane: 'only' });

    // A frontier turn leaves the lane spend out, so it is not locked out by it...
    await expect(callWithTurn(laneTurn('fixture-frontier'))).resolves.toMatchObject({ remainingCredits: 200 });
    expect(findDailySpendByUserMock).toHaveBeenLastCalledWith('user-1', expect.any(Date), { cheapLane: 'exclude' });

    // ...but its own spend still counts against the normal cap.
    findDailySpendByUserMock.mockResolvedValue(250);
    await expect(callWithTurn(laneTurn('fixture-frontier'))).rejects.toThrow('Daily free-tier credit limit reached');
  });

  it('keeps the system-cost cap on a lane turn', async () => {
    settingsWithLane({ freeTierDailySystemCostCapUsd: 0.1 });
    systemCostUsdByUserSinceMock.mockResolvedValue(0.5);

    await expect(callWithTurn(laneTurn('fixture-cheap-a'))).rejects.toThrow('Daily free-tier usage limit reached');
  });

  it.each([0, 200])('enforces the lane ceiling with an ordinary cap of %s credits', async steadyCap => {
    settingsWithLane({ freeTierDailySpendCapCredits: steadyCap, cheapLaneDailySpendCapCredits: 2_000 });
    findDailySpendByUserMock.mockResolvedValue(2_500);

    const error = await callWithTurn(laneTurn('fixture-cheap-b')).catch((err: unknown) => err);
    expect(isFreeTierDailyCapError(error)).toBe(true);
    expect((error as Error).message).toBe('Daily limit for the low-cost models reached. Try again tomorrow.');
    expect(findDailySpendByUserMock).toHaveBeenCalledWith('user-1', expect.any(Date), { cheapLane: 'only' });
  });

  it('counts lane spend from UTC midnight and refuses at 2,000 credits', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-28T23:55:00Z'));
      settingsWithLane();
      findDailySpendByUserMock.mockResolvedValueOnce(1_999).mockResolvedValueOnce(2_000);
      const turn = laneTurn('fixture-cheap-a');

      await expect(callWithTurn(turn)).resolves.toEqual({
        limitCredits: 2_000,
        remainingCredits: 1,
        resetAt: new Date('2026-12-29T00:00:00Z'),
      });
      await expect(callWithTurn(turn)).rejects.toThrow('Daily limit for the low-cost models reached');
      expect(findDailySpendByUserMock).toHaveBeenCalledWith('user-1', new Date('2026-12-28T00:00:00Z'), {
        cheapLane: 'only',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['fixture-cheap-a', 'fixture-frontier'])('counts all spend for a non-web turn on %s', async model => {
    settingsWithLane();
    findDailySpendByUserMock.mockResolvedValue(250);

    await expect(callWithTurn(laneTurn(model, false))).rejects.toThrow('Daily free-tier credit limit reached');
    expect(findDailySpendByUserMock).toHaveBeenCalledWith('user-1', expect.any(Date));
  });

  it('gives a lane model reached without a web session the lane when Web Only is off', async () => {
    settingsWithLane({ cheapLaneWebOnly: false });
    findDailySpendByUserMock.mockResolvedValue(250);

    await expect(callWithTurn(laneTurn('fixture-cheap-a', false))).resolves.toMatchObject({ remainingCredits: 1_750 });
    expect(findDailySpendByUserMock).toHaveBeenCalledWith('user-1', expect.any(Date), { cheapLane: 'only' });
  });

  it.each([{ cheapLaneEnabled: false }, { cheapLaneDailySpendCapCredits: 0 }])(
    'counts all spend while the lane is inactive with %j',
    async overrides => {
      settingsWithLane(overrides);
      findDailySpendByUserMock.mockResolvedValue(250);

      await expect(callWithTurn(laneTurn('fixture-cheap-a'))).rejects.toThrow('Daily free-tier credit limit reached');
      expect(findDailySpendByUserMock).toHaveBeenCalledWith('user-1', expect.any(Date));
    }
  );

  it('does not cap a paid account on any model', async () => {
    settingsWithLane();
    resolveUserRateTierMock.mockResolvedValue('pro');

    await expect(callWithTurn(laneTurn('fixture-frontier'))).resolves.toBeUndefined();
    expect(findDailySpendByUserMock).not.toHaveBeenCalled();
  });
});
