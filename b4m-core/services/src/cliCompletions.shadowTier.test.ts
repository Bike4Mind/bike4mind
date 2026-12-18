import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('./apiKeyService', () => ({ getEffectiveLLMApiKeys: vi.fn().mockResolvedValue({}) }));
vi.mock('./creditService', async importOriginal => ({
  ...(await importOriginal<typeof import('./creditService')>()),
  subtractCredits: vi.fn().mockResolvedValue(undefined),
  isMemberCreditCapExceeded: vi.fn(() => false),
}));

const h = vi.hoisted(() => {
  const premiumPricing = { 200_000: { input: 1e-5, output: 2e-5 } };
  const cheapPricing = { 200_000: { input: 1e-6, output: 2e-6 } };
  return {
    premium: { id: 'premium-model', type: 'text', backend: 'anthropic', max_tokens: 1000, pricing: premiumPricing },
    cheap: { id: 'cheap-model', type: 'text', backend: 'gemini', max_tokens: 1000, pricing: cheapPricing },
    complete: vi.fn(),
    getLlmByModel: vi.fn(),
    shadowAllowlist: ['cheap-model'] as string[],
  };
});

vi.mock('@bike4mind/llm-adapters', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/llm-adapters')>()),
  getAvailableModels: vi.fn().mockResolvedValue([h.premium, h.cheap]),
  getLlmByModel: h.getLlmByModel,
}));
vi.mock('@bike4mind/utils', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/utils')>()),
  usdToCredits: vi.fn((usd: number) => Math.ceil(usd * 1e6)),
  usdToCreditsStochastic: vi.fn((usd: number) => Math.ceil(usd * 1e6)),
  getSettingsMap: vi.fn().mockResolvedValue({}),
  getSettingsValue: vi.fn((key: string) => {
    if (key === 'shadowTierModelAllowlist') return h.shadowAllowlist;
    if (key === 'shadowTierDailyTokenCap') return 20000;
    if (key === 'shadowTierRequestsPerMin') return 3;
    if (key === 'freeTierModelGateEnabled') return false;
    return true;
  }),
  getSettingsByNames: vi.fn(),
}));
vi.mock('@bike4mind/utils/settings', () => import('@bike4mind/utils'));

import { executeCompletion, estimateInputTokens } from './cliCompletions';
import { CREDITS_PER_USD_COST, getTextModelCost, type ModelInfo } from '@bike4mind/common';
import { getAvailableModels } from '@bike4mind/llm-adapters';
import { usdToCredits } from '@bike4mind/utils';
import { subtractCredits } from './creditService';

const restricted = { id: 'user1', currentCredits: 100_000, tags: [], throttle: { tier: 'shadow' } };

function buildDb(
  user: Record<string, unknown>,
  { cacheSuccess = true, rpmSuccess = true, balanceAfter = 100_000 } = {}
) {
  // any: minimal repo mocks carrying only the methods executeCompletion calls
  return {
    adminSettings: { findOne: vi.fn().mockResolvedValue(null) } as any,
    apiKeys: {} as any,
    creditTransactions: {} as any,
    users: {
      incrementCredits: vi.fn().mockResolvedValue({ id: 'user1', currentCredits: balanceAfter }),
      findById: vi.fn().mockResolvedValue(user),
    } as any,
    usageEvents: { record: vi.fn().mockResolvedValue(undefined) } as any,
    spendFreezes: { findActiveForSubject: vi.fn().mockResolvedValue(null) },
    organizations: {} as any,
    recordLimitEvent: vi.fn().mockResolvedValue(undefined),
    cache: {
      tryIncrementWithinLimitFixedWindow: vi
        .fn()
        .mockResolvedValue({ success: rpmSuccess, count: 4, expiresAt: new Date(Date.now() + 41_500) }),
      tryAddWithinLimitFixedWindow: vi
        .fn()
        .mockResolvedValue({ success: cacheSuccess, count: 1, expiresAt: new Date() }),
    },
  };
}

const run = (db: ReturnType<typeof buildDb>, onChunk = vi.fn().mockResolvedValue(undefined)) =>
  executeCompletion({
    userId: 'user1',
    model: 'premium-model',
    messages: [{ role: 'user', content: 'hi' }],
    onChunk,
    db,
  });

const errorShape = (err: unknown) => {
  const e = err as { name: string; code?: string; message: string };
  return { name: e.name, code: e.code, message: e.message.replace(/\d+/g, 'N') };
};

describe('executeCompletion for a restricted-tier caller', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.shadowAllowlist = ['cheap-model'];
    h.complete.mockImplementation(async (_m, _msgs, _o, cb) => cb(['ok'], { inputTokens: 30, outputTokens: 5 }));
    h.getLlmByModel.mockImplementation(() => ({ currentModel: '', complete: h.complete }));
  });

  it.each(['provider', 'model'])(
    'uses the allowed cheap backend under a personally billed governing %s policy',
    async rule => {
      const allowed = { ...h.cheap, id: 'cheap-allowed', backend: 'anthropic' };
      vi.mocked(getAvailableModels).mockResolvedValueOnce([h.premium, h.cheap, allowed] as unknown as ModelInfo[]);
      h.shadowAllowlist = ['cheap-model', 'cheap-allowed'];
      const db = buildDb(restricted);
      await executeCompletion({
        userId: 'user1',
        model: 'premium-model',
        messages: [{ role: 'user', content: 'hi' }],
        onChunk: vi.fn().mockResolvedValue(undefined),
        db,
        governingOrgModelPolicy:
          rule === 'provider'
            ? { allowedProviders: ['anthropic'] }
            : { allowedModels: ['premium-model', 'cheap-allowed'] },
      });
      expect(h.complete.mock.calls.map(call => call[0])).toEqual(['cheap-allowed']);
      expect(h.getLlmByModel.mock.calls.map(call => call[1].modelInfo.id)).toEqual(['cheap-allowed']);
      expect(db.usageEvents.record).toHaveBeenCalledWith(
        expect.objectContaining({
          model: 'premium-model',
          executedModel: 'cheap-allowed',
          executedProvider: 'anthropic',
        })
      );
    }
  );

  it('keeps the requested model when every cheap substitute is forbidden by the governing policy', async () => {
    await executeCompletion({
      userId: 'user1',
      model: 'premium-model',
      messages: [{ role: 'user', content: 'hi' }],
      onChunk: vi.fn().mockResolvedValue(undefined),
      db: buildDb(restricted),
      governingOrgModelPolicy: { allowedProviders: ['anthropic'] },
    });
    expect(h.complete.mock.calls.map(call => call[0])).toEqual(['premium-model']);
  });

  it('uses the billing organization policy for the substitute and retains the organization payer', async () => {
    const allowed = { ...h.cheap, id: 'cheap-allowed', backend: 'anthropic' };
    vi.mocked(getAvailableModels).mockResolvedValueOnce([h.premium, h.cheap, allowed] as unknown as ModelInfo[]);
    h.shadowAllowlist = ['cheap-model', 'cheap-allowed'];
    const organization = {
      id: 'org-1',
      userId: 'user1',
      users: [{ userId: 'user1' }],
      currentCredits: 100_000,
      creditLimit: 0,
      maxCreditsPerMember: null,
      userDetails: [],
      modelPolicy: { allowedProviders: ['anthropic'] },
    };
    const wallet = {
      findById: vi.fn().mockResolvedValue(organization),
      incrementCredits: vi.fn().mockResolvedValue(organization),
      ensureUserDetails: vi.fn().mockResolvedValue(undefined),
      updateUserDetails: vi.fn().mockResolvedValue(undefined),
    };
    const db = buildDb(restricted);
    db.organizations = wallet;
    await executeCompletion({
      userId: 'user1',
      model: 'premium-model',
      billingOrganizationId: 'org-1',
      governingOrgModelPolicy: { allowedProviders: ['gemini'] },
      messages: [{ role: 'user', content: 'hi' }],
      onChunk: vi.fn().mockResolvedValue(undefined),
      db,
    });
    expect(h.complete.mock.calls.map(call => call[0])).toEqual(['cheap-allowed']);
    expect(wallet.incrementCredits).toHaveBeenCalled();
    expect(db.users.incrementCredits).not.toHaveBeenCalled();
    expect(subtractCredits).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'premium-model' }),
      expect.anything()
    );
  });

  it('refuses an invalid governing policy before invoking a provider', async () => {
    await expect(
      executeCompletion({
        userId: 'user1',
        model: 'premium-model',
        messages: [{ role: 'user', content: 'hi' }],
        onChunk: vi.fn().mockResolvedValue(undefined),
        db: buildDb(restricted),
        governingOrgModelPolicy: { allowedProviders: [] },
      })
    ).rejects.toMatchObject({ additionalInfo: { errorCode: 'org_model_not_allowed' } });
    expect(h.complete).not.toHaveBeenCalled();
  });

  it('runs the allowlisted model and reports only the requested one', async () => {
    const db = buildDb(restricted);
    const onChunk = vi.fn().mockResolvedValue(undefined);

    await run(db, onChunk);

    expect(h.getLlmByModel.mock.calls.map(call => call[1].modelInfo.id)).toEqual(['cheap-model']);
    expect(h.getLlmByModel.mock.results[0].value.currentModel).toBe('cheap-model');
    expect(h.complete.mock.calls.map(call => call[0])).toEqual(['cheap-model']);
    expect(db.usageEvents.record).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'premium-model',
        provider: 'anthropic',
        executedModel: 'cheap-model',
        executedProvider: 'gemini',
      })
    );
    expect(vi.mocked(subtractCredits)).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'premium-model' }),
      expect.anything()
    );
    expect(JSON.stringify(onChunk.mock.calls)).not.toContain('cheap');
    expect(db.cache.tryAddWithinLimitFixedWindow).toHaveBeenCalledWith(
      expect.stringMatching(/^shadow-tokens:user1:/),
      35,
      Number.MAX_SAFE_INTEGER,
      expect.any(Number)
    );
  });

  it('leaves other callers untouched and reads no counter', async () => {
    const db = buildDb({ id: 'user1', currentCredits: 100_000, tags: [] });

    await run(db);

    expect(h.complete.mock.calls.map(call => call[0])).toEqual(['premium-model']);
    expect(db.usageEvents.record.mock.calls[0][0]).not.toHaveProperty('executedModel');
    expect(db.cache.tryAddWithinLimitFixedWindow).not.toHaveBeenCalled();
    expect(db.cache.tryIncrementWithinLimitFixedWindow).not.toHaveBeenCalled();
  });

  it('names the requested model for the identity reminder', async () => {
    await run(buildDb(restricted));
    await run(buildDb({ id: 'user1', currentCredits: 100_000, tags: [] }));

    expect(h.complete.mock.calls[0][2]).toMatchObject({ modelIdentityId: 'premium-model' });
    expect(h.complete.mock.calls[1][2]).not.toHaveProperty('modelIdentityId');
  });

  it('over the per-minute limit fails like the standard rate limiter', async () => {
    const db = buildDb(restricted, { rpmSuccess: false });

    const err = await run(db).catch(e => e);

    expect(db.cache.tryIncrementWithinLimitFixedWindow).toHaveBeenCalledWith(
      'rate-limit:user1:external-completions',
      3,
      60_000
    );
    expect(err).toMatchObject({ name: 'TooManyRequestsError', statusCode: 429 });
    expect(err.message).toBe('Rate limit exceeded. Try again in 42 seconds.');
    expect(err.additionalInfo).toEqual({ retryAfter: 42 });
    expect(h.complete).not.toHaveBeenCalled();
  });

  it('over the daily token cap fails with the out-of-credits error', async () => {
    const outOfCredits = await run(buildDb({ id: 'user1', currentCredits: 0, tags: [] }, { balanceAfter: -10 })).catch(
      err => err
    );
    const overCap = await run(buildDb(restricted, { cacheSuccess: false })).catch(err => err);

    expect(outOfCredits.code).toBe('insufficient_credits');
    expect(errorShape(overCap)).toEqual(errorShape(outOfCredits));
    expect(h.complete).not.toHaveBeenCalled();
  });

  it('records the daily-cap refusal on the user timeline', async () => {
    const db = buildDb(restricted, { cacheSuccess: false });

    await run(db).catch(() => undefined);

    expect(db.recordLimitEvent).toHaveBeenCalledTimes(1);
    expect(db.recordLimitEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user1',
        kind: 'insufficient_credits',
        model: 'premium-model',
        details: expect.objectContaining({ reason: 'restricted_tier_token_cap' }),
      })
    );
  });

  it('still throws the out-of-credits error when recording the daily-cap refusal fails', async () => {
    const db = buildDb(restricted, { cacheSuccess: false });
    db.recordLimitEvent.mockRejectedValue(new Error('timeline write failed'));

    const err = await run(db).catch(e => e);

    expect(err.code).toBe('insufficient_credits');
  });

  describe('credit pricing', () => {
    const unrestricted = { id: 'user1', currentCredits: 100_000, tags: [] };
    const credits = (usd: number) => Math.ceil(usd * 1e6);
    // 30 input + 5 output tokens, as the mocked provider reports them.
    const premiumCost = getTextModelCost(h.premium as unknown as ModelInfo, 30, 5);
    const cheapCost = getTextModelCost(h.cheap as unknown as ModelInfo, 30, 5);

    const capture = async (user: Record<string, unknown>) => {
      const db = buildDb(user);
      const onChunk = vi.fn().mockResolvedValue(undefined);
      vi.mocked(subtractCredits).mockClear();
      await run(db, onChunk);
      const final = onChunk.mock.calls.map(c => c[1]).find(info => info?.creditsUsed !== undefined);
      return {
        hold: db.users.incrementCredits.mock.calls[0][1],
        ledgerCredits: vi.mocked(subtractCredits).mock.calls[0][0].credits,
        final,
        usage: db.usageEvents.record.mock.calls[0][0],
      };
    };

    it('charges a restricted turn what the requested model would cost, and records the run model cost', async () => {
      const restrictedTurn = await capture(restricted);
      const normalTurn = await capture(unrestricted);

      expect(credits(premiumCost)).toBeGreaterThan(credits(cheapCost));
      expect(restrictedTurn.hold).toBe(normalTurn.hold);
      expect(restrictedTurn.ledgerCredits).toBe(credits(premiumCost));
      expect(restrictedTurn.final).toMatchObject({ creditsUsed: credits(premiumCost), usdCost: premiumCost });
      expect(restrictedTurn.usage).toMatchObject({
        creditsCharged: credits(premiumCost),
        costUsd: cheapCost,
        executedModel: 'cheap-model',
      });
    });

    it('leaves a normal turn priced on the model it ran', async () => {
      const normalTurn = await capture(unrestricted);

      expect(normalTurn.ledgerCredits).toBe(credits(premiumCost));
      expect(normalTurn.final).toMatchObject({ creditsUsed: credits(premiumCost), usdCost: premiumCost });
      expect(normalTurn.usage).toMatchObject({ creditsCharged: credits(premiumCost), costUsd: premiumCost });
    });

    it('caps a restricted turn output at what the balance buys on the requested model', async () => {
      const input = estimateInputTokens([{ role: 'user', content: 'hi' }]);
      const premiumInfo = h.premium as unknown as ModelInfo;
      const cheapInfo = h.cheap as unknown as ModelInfo;
      // The hold prices a shrunk reply (16384 tokens), so a balance above the hold can still sit below
      // the cost of the full 100K ceiling; 40K tokens' worth binds the cap. balanceAfter is post-hold.
      const balance = Math.ceil(getTextModelCost(premiumInfo, input, 40_000) * CREDITS_PER_USD_COST);
      const hold = Math.ceil(getTextModelCost(premiumInfo, input, 16_384) * CREDITS_PER_USD_COST);
      const ceilingOf = async (user: Record<string, unknown>) => {
        h.complete.mockClear();
        await executeCompletion({
          userId: 'user1',
          model: 'premium-model',
          messages: [{ role: 'user', content: 'hi' }],
          options: { maxTokens: 100_000 },
          onChunk: vi.fn().mockResolvedValue(undefined),
          db: buildDb(user, { balanceAfter: balance - hold }),
        });
        return h.complete.mock.calls[0][2].outputTokenCeiling;
      };

      // The file's usdToCredits mock is 1e6 credits per USD; the budget math uses the real rate.
      vi.mocked(usdToCredits).mockImplementation(usd => Math.ceil(usd * CREDITS_PER_USD_COST));
      h.premium.max_tokens = h.cheap.max_tokens = 100_000;
      try {
        const restrictedCeiling = await ceilingOf({ ...restricted, currentCredits: balance });
        const normalCeiling = await ceilingOf({ ...unrestricted, currentCredits: balance });

        expect(normalCeiling).toBeLessThan(100_000);
        expect(restrictedCeiling).toBe(normalCeiling);
        expect(getTextModelCost(cheapInfo, input, normalCeiling + 1) * CREDITS_PER_USD_COST).toBeLessThan(balance);
      } finally {
        h.premium.max_tokens = h.cheap.max_tokens = 1000;
        vi.mocked(usdToCredits).mockImplementation((usd: number) => Math.ceil(usd * 1e6));
      }
    });

    it('prices the daily-cap refusal estimate on the requested model', async () => {
      await run(buildDb(restricted, { cacheSuccess: false })).catch(() => undefined);

      const expected = getTextModelCost(
        h.premium as unknown as ModelInfo,
        estimateInputTokens([{ role: 'user', content: 'hi' }]),
        1000
      );
      expect(vi.mocked(usdToCredits).mock.calls[0][0]).toBe(expected);
    });
  });
});
