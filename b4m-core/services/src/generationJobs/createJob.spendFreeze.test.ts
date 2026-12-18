import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CreditHolderType,
  getQuestErrorCode,
  monthlySpendPeriod,
  isSpendFrozenError,
  type ISpendFreeze,
  type IUserDocument,
} from '@bike4mind/common';
import { Logger } from '@bike4mind/observability';
import type { CreditHoldAdapters } from '../creditService/creditHold';
import { holdJobCredits } from './createJob';

const logger = new Logger({ metadata: { test: 'holdJobCredits spend freeze' } });
const user = { id: 'u1', organizationId: null };
const freeze = { scopeType: 'User', frozenAt: new Date('2026-11-16T00:00:00Z') } as ISpendFreeze;

const makeDeps = (frozen: ISpendFreeze | null) => {
  const incrementCredits = vi.fn(async () => ({ id: 'u1', currentCredits: 100 }));
  const credits = {
    users: { findById: vi.fn(async () => ({ id: 'u1', currentCredits: 100 }) as IUserDocument), incrementCredits },
    organizations: {},
    creditTransactions: {},
    newAccountSpendCap: {
      adminSettings: { findAll: vi.fn(async () => []), findBySettingNames: vi.fn(async () => []) },
      personalSpendSince: vi.fn(async () => []),
    },
    spendFreezes: { findActiveForSubject: vi.fn(async () => frozen) },
  } as unknown as CreditHoldAdapters;
  return { deps: { credits, logger }, incrementCredits };
};

const params = (enforceCredits: boolean) => ({ enforceCredits, user, requiredCredits: 30, featureLabel: 'video' });

describe('holdJobCredits spend freeze', () => {
  beforeEach(() => vi.clearAllMocks());

  it('throws the 403 spend_frozen error rather than returning the 402 value', async () => {
    const { deps, incrementCredits } = makeDeps(freeze);
    const error = await holdJobCredits(params(true), deps).catch((err: unknown) => err);
    expect(isSpendFrozenError(error)).toBe(true);
    expect(incrementCredits).not.toHaveBeenCalled();
  });

  it('refuses a frozen subject even when credits are not enforced', async () => {
    const { deps } = makeDeps(freeze);
    const error = await holdJobCredits(params(false), deps).catch((err: unknown) => err);
    expect(isSpendFrozenError(error)).toBe(true);
  });

  it('checks the API key the job was created with', async () => {
    const { deps } = makeDeps(null);
    await holdJobCredits({ ...params(false), apiKeyId: 'k1' }, deps);
    expect(deps.credits.spendFreezes.findActiveForSubject).toHaveBeenCalledWith({
      userId: 'u1',
      organizationId: null,
      apiKeyId: 'k1',
    });
  });

  it('checks the owner of a user-billed key even when the spend lands on an organization', async () => {
    const { deps } = makeDeps(null);
    await holdJobCredits(
      {
        ...params(false),
        user: { id: 'u1', organizationId: 'o1' },
        apiKeyId: 'k1',
        apiKeyBillingOwnerType: CreditHolderType.User,
      },
      deps
    );
    expect(deps.credits.spendFreezes.findActiveForSubject).toHaveBeenCalledWith({
      userId: 'u1',
      organizationId: 'o1',
      apiKeyId: 'k1',
    });
  });

  it('keeps the acting user on an org-billed key', async () => {
    const { deps } = makeDeps(null);
    await holdJobCredits(
      {
        ...params(false),
        user: { id: 'u1', organizationId: 'o1' },
        apiKeyId: 'k1',
        apiKeyBillingOwnerType: CreditHolderType.Organization,
      },
      deps
    );
    expect(deps.credits.spendFreezes.findActiveForSubject).toHaveBeenCalledWith({
      userId: 'u1',
      organizationId: 'o1',
      apiKeyId: 'k1',
    });
  });

  it('holds normally when nothing is frozen', async () => {
    const { deps } = makeDeps(null);
    expect(await holdJobCredits(params(true), deps)).toMatchObject({ ok: true, hold: { reservedCredits: 30 } });
    expect(deps.credits.spendFreezes.findActiveForSubject).toHaveBeenCalledTimes(1);
  });
});

describe('holdJobCredits monthly key spend cap', () => {
  beforeEach(() => vi.clearAllMocks());

  const keySpendWith = (state: { monthlySpendCap?: number; spent?: number } | null) => ({
    userApiKeys: {
      findSpendState: vi.fn(async () =>
        state
          ? {
              name: 'ci key',
              userId: 'u1',
              monthlySpendCap: state.monthlySpendCap,
              monthSpend:
                state.spent === undefined
                  ? undefined
                  : { period: monthlySpendPeriod(new Date()), credits: state.spent },
            }
          : null
      ),
      incrementSpend: vi.fn(async () => undefined),
    },
    oauthGrants: {
      findSpendState: vi.fn(async () => null),
      findSpendStateById: vi.fn(async () => null),
      incrementMonthlySpend: vi.fn(async () => undefined),
      incrementMonthlySpendById: vi.fn(async () => undefined),
    },
  });

  it.each([true, false])('refuses before holding anything at the cap (enforceCredits=%s)', async enforceCredits => {
    const { deps, incrementCredits } = makeDeps(null);
    const keySpend = keySpendWith({ monthlySpendCap: 500, spent: 500 });
    const error = await holdJobCredits({ ...params(enforceCredits), apiKeyId: 'k1' }, { ...deps, keySpend }).catch(
      (err: unknown) => err
    );
    expect(getQuestErrorCode(error)).toBe('spend_cap_exceeded');
    expect((error as Error).message).toContain('500');
    expect(incrementCredits).not.toHaveBeenCalled();
    expect(deps.credits.spendFreezes.findActiveForSubject).not.toHaveBeenCalled();
  });

  it.each([true, false])('refuses a key over its cap (enforceCredits=%s)', async enforceCredits => {
    const { deps } = makeDeps(null);
    const keySpend = keySpendWith({ monthlySpendCap: 500, spent: 900 });
    await expect(holdJobCredits({ ...params(enforceCredits), apiKeyId: 'k1' }, { ...deps, keySpend })).rejects.toThrow(
      /monthly spend cap/
    );
  });

  it('holds normally while the key is under its cap', async () => {
    const { deps } = makeDeps(null);
    const keySpend = keySpendWith({ monthlySpendCap: 500, spent: 499 });
    expect(await holdJobCredits({ ...params(true), apiKeyId: 'k1' }, { ...deps, keySpend })).toMatchObject({
      ok: true,
    });
  });

  it('behaves as before for a key with no cap', async () => {
    const { deps } = makeDeps(null);
    const keySpend = keySpendWith({ spent: 1_000_000 });
    expect(await holdJobCredits({ ...params(true), apiKeyId: 'k1' }, { ...deps, keySpend })).toMatchObject({
      ok: true,
      hold: { reservedCredits: 30 },
    });
  });

  it('ignores the cap for a job with no API key', async () => {
    const { deps } = makeDeps(null);
    const keySpend = keySpendWith({ monthlySpendCap: 1, spent: 1 });
    expect(await holdJobCredits(params(true), { ...deps, keySpend })).toMatchObject({ ok: true });
    expect(keySpend.userApiKeys.findSpendState).not.toHaveBeenCalled();
  });

  it('behaves as before when no meter is wired', async () => {
    const { deps } = makeDeps(null);
    expect(await holdJobCredits({ ...params(true), apiKeyId: 'k1' }, deps)).toMatchObject({ ok: true });
  });

  it("treats last month's spend as zero", async () => {
    const { deps } = makeDeps(null);
    const keySpend = keySpendWith({ monthlySpendCap: 500 });
    keySpend.userApiKeys.findSpendState.mockResolvedValue({
      name: 'ci key',
      userId: 'u1',
      monthlySpendCap: 500,
      monthSpend: { period: '2000-01', credits: 9999 },
    } as never);
    expect(await holdJobCredits({ ...params(true), apiKeyId: 'k1' }, { ...deps, keySpend })).toMatchObject({
      ok: true,
    });
  });
});
