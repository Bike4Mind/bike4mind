import { describe, expect, it, vi } from 'vitest';
import { getQuestErrorCode, type OAuthGrantSpendState, type UserApiKeySpendState } from '@bike4mind/common';
import {
  assertKeyMonthlySpendWithinCap,
  recordKeySpend,
  recordKeySpendSafely,
  type KeySpendMeterDb,
} from './keyMonthlySpendCap';

const NOW = new Date('2026-12-10T12:00:00Z');
const PERIOD = '2026-12';

const makeDb = (key: UserApiKeySpendState | null, grant: OAuthGrantSpendState | null = null) => {
  const db = {
    userApiKeys: {
      findSpendState: vi.fn(async () => key),
      incrementSpend: vi.fn(async () => {}),
    },
    oauthGrants: {
      findSpendState: vi.fn(async () => grant),
      incrementMonthlySpend: vi.fn(async () => {}),
    },
  } satisfies KeySpendMeterDb;
  return db;
};

const mcpKey = (overrides: Partial<UserApiKeySpendState> = {}): UserApiKeySpendState => ({
  userId: 'user-1',
  name: 'Claude Code',
  ...overrides,
});

const refusal = async (promise: Promise<void>) => {
  const error = await promise.then(
    () => null,
    (err: unknown) => err
  );
  if (!(error instanceof Error)) throw new Error('expected a refusal');
  return { code: getQuestErrorCode(error), message: error.message };
};

describe('assertKeyMonthlySpendWithinCap', () => {
  it('passes a request with no key without reading anything', async () => {
    const db = makeDb(mcpKey());
    await assertKeyMonthlySpendWithinCap(undefined, db, NOW);
    expect(db.userApiKeys.findSpendState).not.toHaveBeenCalled();
  });

  it('passes a key with no cap whatever it has spent', async () => {
    const db = makeDb(mcpKey({ monthSpend: { period: PERIOD, credits: 1_000_000 } }));
    await expect(assertKeyMonthlySpendWithinCap('key-1', db, NOW)).resolves.toBeUndefined();
  });

  it('passes a key under its cap', async () => {
    const db = makeDb(mcpKey({ monthlySpendCap: 500, monthSpend: { period: PERIOD, credits: 499 } }));
    await expect(assertKeyMonthlySpendWithinCap('key-1', db, NOW)).resolves.toBeUndefined();
  });

  it('refuses a key at its cap with spend_cap_exceeded, naming the cap', async () => {
    const db = makeDb(mcpKey({ monthlySpendCap: 500, monthSpend: { period: PERIOD, credits: 500 } }));
    const { code, message } = await refusal(assertKeyMonthlySpendWithinCap('key-1', db, NOW));
    expect(code).toBe('spend_cap_exceeded');
    expect(message).toContain('"Claude Code"');
    expect(message).toContain('500 credits');
  });

  it("reads last month's meter as zero spend", async () => {
    const db = makeDb(mcpKey({ monthlySpendCap: 500, monthSpend: { period: '2026-11', credits: 9_999 } }));
    await expect(assertKeyMonthlySpendWithinCap('key-1', db, NOW)).resolves.toBeUndefined();
  });

  it('passes an unknown key', async () => {
    const db = makeDb(null);
    await expect(assertKeyMonthlySpendWithinCap('gone', db, NOW)).resolves.toBeUndefined();
  });

  it("refuses an OAuth exchange key whose grant is at the grant's cap", async () => {
    const db = makeDb(mcpKey({ oauthClientId: 'client-1' }), {
      monthlySpendCap: 100,
      monthSpend: { period: PERIOD, credits: 120 },
    });
    const { code, message } = await refusal(assertKeyMonthlySpendWithinCap('key-1', db, NOW));
    expect(code).toBe('spend_cap_exceeded');
    expect(message).toContain('100 credits');
    expect(db.oauthGrants.findSpendState).toHaveBeenCalledWith('user-1', 'client-1');
  });

  it('passes an exchange key whose grant has no cap', async () => {
    const db = makeDb(mcpKey({ oauthClientId: 'client-1' }), { monthSpend: { period: PERIOD, credits: 120 } });
    await expect(assertKeyMonthlySpendWithinCap('key-1', db, NOW)).resolves.toBeUndefined();
  });

  it('never reads a grant for a key that is not an exchange key', async () => {
    const db = makeDb(mcpKey());
    await assertKeyMonthlySpendWithinCap('key-1', db, NOW);
    expect(db.oauthGrants.findSpendState).not.toHaveBeenCalled();
  });
});

describe('recordKeySpend', () => {
  it("adds the credits to the key's meter for the current month", async () => {
    const db = makeDb(mcpKey());
    await recordKeySpend('key-1', 42, db, NOW);
    expect(db.userApiKeys.incrementSpend).toHaveBeenCalledWith('key-1', 42, PERIOD);
    expect(db.oauthGrants.incrementMonthlySpend).not.toHaveBeenCalled();
  });

  it("also meters an exchange key's spend on its grant", async () => {
    const db = makeDb(mcpKey({ oauthClientId: 'client-1' }));
    await recordKeySpend('key-1', 42, db, NOW);
    expect(db.oauthGrants.incrementMonthlySpend).toHaveBeenCalledWith('user-1', 'client-1', 42, PERIOD);
  });

  it.each([0, -3, Number.NaN])('ignores a charge of %s', async credits => {
    const db = makeDb(mcpKey());
    await recordKeySpend('key-1', credits, db, NOW);
    expect(db.userApiKeys.incrementSpend).not.toHaveBeenCalled();
  });

  it('ignores a charge with no key', async () => {
    const db = makeDb(mcpKey());
    await recordKeySpend(undefined, 42, db, NOW);
    expect(db.userApiKeys.incrementSpend).not.toHaveBeenCalled();
  });
});

describe('recordKeySpendSafely', () => {
  it('logs a meter failure instead of throwing it', async () => {
    const db = makeDb(mcpKey());
    db.userApiKeys.incrementSpend.mockRejectedValueOnce(new Error('mongo down'));
    const logger = { warn: vi.fn() };
    await expect(recordKeySpendSafely('key-1', 5, db, logger)).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(
      '[KEY_SPEND] Failed to record per-key spend',
      expect.objectContaining({ apiKeyId: 'key-1', credits: 5, error: 'mongo down' })
    );
  });
});
