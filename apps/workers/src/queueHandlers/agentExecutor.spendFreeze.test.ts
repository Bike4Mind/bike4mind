import { describe, it, expect, vi } from 'vitest';
import { monthlySpendPeriod, spendFrozenError, type ISpendFreeze } from '@bike4mind/common';
import { createSpendFreezeDenialReader } from './agentExecutor.spendFreeze';

const frozen = (scopeType: ISpendFreeze['scopeType']) =>
  ({ scopeType, scopeId: 'scope-1', frozenAt: new Date(), reason: 'test freeze' }) as unknown as ISpendFreeze;

function makeDeps(overrides: { findActiveForSubject?: (subject: unknown) => Promise<ISpendFreeze | null> } = {}) {
  return {
    spendFreezes: { findActiveForSubject: vi.fn(overrides.findActiveForSubject ?? (async () => null)) },
  };
}

describe('createSpendFreezeDenialReader', () => {
  it('returns null when nothing the run spends under is frozen', async () => {
    const deps = makeDeps();
    await expect(createSpendFreezeDenialReader({ userId: 'user-1' }, deps)()).resolves.toBeNull();
  });

  it('returns the tagged refusal message of the frozen scope', async () => {
    const deps = makeDeps({ findActiveForSubject: async () => frozen('User') });
    const reader = createSpendFreezeDenialReader({ userId: 'user-1' }, deps);

    await expect(reader()).resolves.toBe(spendFrozenError(frozen('User')).message);
  });

  it('checks the user, the billed organization and the API key, whoever the key bills', async () => {
    const deps = makeDeps();

    await createSpendFreezeDenialReader({ userId: 'user-1', organizationId: 'org-1', apiKeyId: 'key-1' }, deps)();

    expect(deps.spendFreezes.findActiveForSubject).toHaveBeenCalledWith({
      userId: 'user-1',
      organizationId: 'org-1',
      apiKeyId: 'key-1',
    });
  });

  it('reads the freeze live every call', async () => {
    const deps = makeDeps();
    const reader = createSpendFreezeDenialReader({ userId: 'user-1', apiKeyId: 'key-1' }, deps);

    await reader();
    await reader();

    expect(deps.spendFreezes.findActiveForSubject).toHaveBeenCalledTimes(2);
  });

  it('propagates a failed freeze read', async () => {
    const deps = makeDeps({
      findActiveForSubject: async () => {
        throw new Error('connection reset');
      },
    });

    await expect(createSpendFreezeDenialReader({ userId: 'user-1' }, deps)()).rejects.toThrow('connection reset');
  });
});

describe('createSpendFreezeDenialReader monthly key spend cap', () => {
  const keySpendWith = (monthlySpendCap: number | undefined, spent: number) => ({
    userApiKeys: {
      findSpendState: vi.fn(async () => ({
        name: 'agent key',
        userId: 'user-1',
        monthlySpendCap,
        monthSpend: { period: monthlySpendPeriod(new Date()), credits: spent },
      })),
      incrementSpend: vi.fn(async () => undefined),
    },
    oauthGrants: {
      findSpendState: vi.fn(async () => null),
      findSpendStateById: vi.fn(async () => null),
      incrementMonthlySpend: vi.fn(async () => undefined),
      incrementMonthlySpendById: vi.fn(async () => undefined),
    },
  });
  const run = { userId: 'user-1', apiKeyId: 'key-1' };

  it('returns the cap message when the run key is at its cap', async () => {
    const deps = { ...makeDeps(), keySpend: keySpendWith(1_000, 1_000) };

    const message = await createSpendFreezeDenialReader(run, deps)();

    expect(message).toContain('monthly spend cap of 1,000 credits');
    expect(deps.keySpend.userApiKeys.findSpendState).toHaveBeenCalledWith('key-1');
  });

  it('returns null for a key under its cap', async () => {
    const deps = { ...makeDeps(), keySpend: keySpendWith(1_000, 999) };
    await expect(createSpendFreezeDenialReader(run, deps)()).resolves.toBeNull();
  });

  it('returns null for a key with no cap, however much it has spent', async () => {
    const deps = { ...makeDeps(), keySpend: keySpendWith(undefined, 9_999_999) };
    await expect(createSpendFreezeDenialReader(run, deps)()).resolves.toBeNull();
  });

  it('returns null when no meter is wired', async () => {
    await expect(createSpendFreezeDenialReader(run, makeDeps())()).resolves.toBeNull();
  });

  it('does not consult the meter for a run with no API key', async () => {
    const deps = { ...makeDeps(), keySpend: keySpendWith(1, 1) };
    await expect(createSpendFreezeDenialReader({ userId: 'user-1' }, deps)()).resolves.toBeNull();
    expect(deps.keySpend.userApiKeys.findSpendState).not.toHaveBeenCalled();
  });

  it('lets a freeze win over the cap', async () => {
    const deps = {
      ...makeDeps({ findActiveForSubject: async () => frozen('User') }),
      keySpend: keySpendWith(1_000, 1_000),
    };

    await expect(createSpendFreezeDenialReader(run, deps)()).resolves.toBe(spendFrozenError(frozen('User')).message);
  });

  it('propagates a failed meter read', async () => {
    const deps = { ...makeDeps(), keySpend: keySpendWith(1_000, 0) };
    deps.keySpend.userApiKeys.findSpendState.mockRejectedValueOnce(new Error('connection reset'));

    await expect(createSpendFreezeDenialReader(run, deps)()).rejects.toThrow('connection reset');
  });
});
