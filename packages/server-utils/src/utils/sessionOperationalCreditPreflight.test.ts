import { describe, it, expect, vi, beforeEach } from 'vitest';

// Hoisted so the vi.mock factories (hoisted above imports) can reference them.
const {
  mockFindUserById,
  mockFindOrgById,
  mockBillingEnabled,
  mockCreditsEnforced,
  mockGetOperationsModel,
  mockFindFreeze,
} = vi.hoisted(() => ({
  mockFindFreeze: vi.fn(async (): Promise<unknown> => null),
  mockFindUserById: vi.fn(),
  mockFindOrgById: vi.fn(),
  mockBillingEnabled: vi.fn(
    async (_db: unknown, _logger: unknown, _holder: { activePlans: { hasActivePlan(id: string): Promise<boolean> } }) =>
      false
  ),
  mockCreditsEnforced: vi.fn(async () => true),
  mockGetOperationsModel: vi.fn(),
}));

vi.mock('@bike4mind/database', () => ({
  adminSettingsRepository: {},
  organizationRepository: { findById: mockFindOrgById },
  usageEventRepository: {},
  spendFreezeRepository: { findActiveForSubject: mockFindFreeze },
  userRepository: { findById: mockFindUserById },
}));
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', () => ({
  organizationRepository: { findById: mockFindOrgById, findMembershipOrgIds: async () => ['org-1'] },
}));
// The pair semantics of the two toggles are this helper's own contract, covered by
// b4m-core/services/src/billing/isOperationalBillingEnabled.test.ts; here it is the gate.
vi.mock('@bike4mind/services', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/services')>()),
  isOperationalBillingEnabled: mockBillingEnabled,
  areCreditsEnforced: mockCreditsEnforced,
}));
// Reached only on a would-be refusal, and mocked rather than imported for real because the
// service resolves system API keys and builds the whole model catalog.
const activePlanResolver = vi.hoisted(() => ({ hasActivePlan: vi.fn() }));
vi.mock('../entitlements/activeSubscriptions', () => ({ activePlanResolver }));
const mockDailyCap = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('../billing/freeTierDailyCapGate', async importOriginal => ({
  ...(await importOriginal<typeof import('../billing/freeTierDailyCapGate')>()),
  checkFreeTierDailySpendCap: mockDailyCap,
}));
vi.mock('../services/operationsModelService', () => ({
  OperationsModelService: { getOperationsModel: mockGetOperationsModel },
}));

import {
  checkSessionOperationalCredits,
  assertSessionOperationalCredits,
  filterSessionIdsByOperationalCredits,
} from './sessionOperationalCreditPreflight';
import {
  DAILY_FREE_LIMIT_REACHED_ERROR_CODE,
  getQuestErrorCode,
  isSpendFrozenError,
  TooManyRequestsError,
  type ISpendFreeze,
} from '@bike4mind/common';

const USER_ID = 'user-1';
const ORG_ID = 'org-1';

/** Both gates on - the only configuration in which recordOperationalUsage can debit. */
const billingOn = () => mockBillingEnabled.mockResolvedValue(true);

/** The priced default (`gpt-4o-mini`), so a refusal in these tests stands as a refusal. */
const PRICED_OPERATIONS_MODEL = {
  modelInfo: { id: 'gpt-4o-mini', pricing: { 128000: { input: 0.15, output: 0.6 } } },
};

const preflight = (overrides: Partial<Parameters<typeof checkSessionOperationalCredits>[0]> = {}) =>
  checkSessionOperationalCredits({ userId: USER_ID, operationCount: 1, operation: 'session tagging', ...overrides });

describe('checkSessionOperationalCredits', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetOperationsModel.mockResolvedValue(PRICED_OPERATIONS_MODEL);
    mockBillingEnabled.mockResolvedValue(false);
    mockFindUserById.mockResolvedValue({ id: USER_ID, currentCredits: 1000 });
    mockFindOrgById.mockResolvedValue(null);
  });

  // A holder the settlement would never bill must keep queueing this work: a pre-flight stricter
  // than the settlement would take a working feature away from every account that never pays for it.
  it('allows a broke holder when operational billing does not apply to them', async () => {
    mockFindUserById.mockResolvedValue({ id: USER_ID, currentCredits: 0 });

    await expect(preflight()).resolves.toEqual({ allowed: true });
  });

  // Same holder and plan resolver recordSessionOperationalUsage settles with, so the free-tier
  // carve-out cannot make the gate and the charge disagree.
  it('asks the shared billing helper about the holder that would pay', async () => {
    const user = { id: USER_ID, currentCredits: 0, organizationId: ORG_ID };
    const org = { id: ORG_ID, currentCredits: 0, userDetails: [] };
    mockFindUserById.mockResolvedValue(user);
    mockFindOrgById.mockResolvedValue(org);

    await preflight();

    expect(mockBillingEnabled).toHaveBeenCalledWith(expect.anything(), undefined, {
      user,
      organization: org,
      activePlans: { hasActivePlan: expect.any(Function) },
    });
  });

  // Self-host does not meter credits, so it pays for no holder reads at all.
  it('allows without reading the billing gates when credits are not enforced', async () => {
    mockCreditsEnforced.mockResolvedValueOnce(false);

    await expect(preflight()).resolves.toEqual({ allowed: true });
    expect(mockBillingEnabled).not.toHaveBeenCalled();
  });

  it('names the plan read as the failed read when that is what threw', async () => {
    mockBillingEnabled.mockImplementationOnce(
      async (
        _db: unknown,
        _logger: unknown,
        holder: { activePlans: { hasActivePlan(id: string): Promise<boolean> } }
      ) => holder.activePlans.hasActivePlan(USER_ID)
    );
    activePlanResolver.hasActivePlan.mockRejectedValueOnce(new Error('subscriptions down'));
    const logger = { warn: vi.fn(), error: vi.fn() };

    await expect(preflight({ logger: logger as never })).resolves.toEqual({ allowed: true });
    expect(logger.error).toHaveBeenCalledWith(
      '[sessionOperationalCreditPreflight] gate disabled: failed to read billing settings',
      expect.any(Error),
      { failedRead: 'activePlan' }
    );
  });

  // The settings read is inside the same fail-open boundary as the user/org reads.
  // AdminSettingsCache awaits findAll() on a cache miss with no error handling of its own, so a
  // cold container is enough to reach this - and on the project-attach path a throw here lands
  // after withTransaction has committed, 500ing an action that already succeeded.
  it('allows when the settings read throws, and says so at error level', async () => {
    mockBillingEnabled.mockRejectedValue(new Error('mongo down'));
    mockFindUserById.mockResolvedValue({ id: USER_ID, currentCredits: 0 });
    const logger = { warn: vi.fn(), error: vi.fn() };

    await expect(preflight({ logger: logger as never })).resolves.toEqual({ allowed: true });
    // The level is the alarm channel, so it is asserted, not incidental: a silent fail-open is
    // indistinguishable from the ungated behavior this gate replaced.
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('gate disabled'), expect.any(Error), {
      failedRead: 'settings',
    });
  });

  it('allows when the enforceCredits read throws, and says so at error level', async () => {
    mockCreditsEnforced.mockRejectedValueOnce(new Error('mongo down'));
    const logger = { warn: vi.fn(), error: vi.fn() };

    await expect(preflight({ logger: logger as never })).resolves.toEqual({ allowed: true });
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('gate disabled'), expect.any(Error), {
      failedRead: 'settings',
    });
  });

  it('allows a funded holder when billing is on', async () => {
    billingOn();

    await expect(preflight()).resolves.toEqual({ allowed: true });
  });

  it('refuses a user whose personal balance cannot cover the batch', async () => {
    billingOn();
    mockFindUserById.mockResolvedValue({ id: USER_ID, currentCredits: 3 });

    const verdict = await preflight({ operationCount: 4 });

    expect(verdict.allowed).toBe(false);
    expect(verdict.allowed === false && verdict.reason).toContain('currently have 3 credits');
  });

  // The batch is what makes the fan-out paths dangerous: a 1-credit check would wave through an
  // unbounded spider run against an org holding a single credit.
  it('sizes the requirement by operationCount, not per request', async () => {
    billingOn();
    mockFindUserById.mockResolvedValue({ id: USER_ID, currentCredits: 4 });

    await expect(preflight({ operationCount: 4 })).resolves.toEqual({ allowed: true });
    await expect(preflight({ operationCount: 5 })).resolves.toMatchObject({ allowed: false });
  });

  it('refuses an org member over the per-member cap even when the org pool is flush', async () => {
    billingOn();
    mockFindUserById.mockResolvedValue({ id: USER_ID, currentCredits: 0, organizationId: ORG_ID });
    mockFindOrgById.mockResolvedValue({
      id: ORG_ID,
      currentCredits: 1_000_000,
      maxCreditsPerMember: 10,
      userDetails: [{ id: USER_ID, usedCredits: 10, periodStart: new Date() }],
    });

    const verdict = await preflight();

    expect(verdict.allowed).toBe(false);
    expect(verdict.allowed === false && verdict.reason).toContain('member credit limit');
  });

  // The holder is the org, not the member: reading the member's own (zero) balance here would
  // refuse every org user on a deployment that bills the pool.
  it('checks the org pool, not the member balance, for an org user', async () => {
    billingOn();
    mockFindUserById.mockResolvedValue({ id: USER_ID, currentCredits: 0, organizationId: ORG_ID });
    mockFindOrgById.mockResolvedValue({ id: ORG_ID, currentCredits: 50, userDetails: [] });

    await expect(preflight()).resolves.toEqual({ allowed: true });
  });

  it('refuses when the org pool cannot cover the batch', async () => {
    billingOn();
    mockFindUserById.mockResolvedValue({ id: USER_ID, currentCredits: 999, organizationId: ORG_ID });
    mockFindOrgById.mockResolvedValue({ id: ORG_ID, currentCredits: 2, userDetails: [] });

    const verdict = await preflight({ operationCount: 3 });

    expect(verdict.allowed).toBe(false);
    expect(verdict.allowed === false && verdict.reason).toContain('organization does not have enough credits');
  });

  // Fails OPEN by design: a mongo blip must not turn "attach a notebook" or "tag this session"
  // into an error. The settlement is still guarded by the balance it debits against.
  it('allows when the billing store throws, and says so at error level', async () => {
    billingOn();
    mockFindUserById.mockRejectedValue(new Error('mongo down'));
    const logger = { warn: vi.fn(), error: vi.fn() };

    await expect(preflight({ logger: logger as never })).resolves.toEqual({ allowed: true });
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('gate disabled'), expect.any(Error));
  });

  it('treats a holder with no recorded balance as holding 0 credits', async () => {
    billingOn();
    mockFindUserById.mockResolvedValue({ id: USER_ID });

    await expect(preflight()).resolves.toMatchObject({ allowed: false, reason: expect.stringContaining('0 credits') });
  });

  it('allows when the owner no longer exists', async () => {
    billingOn();
    mockFindUserById.mockResolvedValue(null);

    await expect(preflight()).resolves.toEqual({ allowed: true });
  });

  it('short-circuits a zero-operation request without reading settings', async () => {
    billingOn();

    await expect(preflight({ operationCount: 0 })).resolves.toEqual({ allowed: true });
    expect(mockBillingEnabled).not.toHaveBeenCalled();
  });

  it('checks the free-tier daily caps for the paying holder once billing applies', async () => {
    billingOn();
    const user = { id: USER_ID, currentCredits: 1000, organizationId: ORG_ID };
    mockFindUserById.mockResolvedValue(user);
    mockFindOrgById.mockResolvedValue({ id: ORG_ID, currentCredits: 1000, userDetails: [] });

    await expect(preflight()).resolves.toEqual({ allowed: true });
    expect(mockDailyCap).toHaveBeenCalledWith(
      expect.objectContaining({ user, billingOrganizationId: ORG_ID, logger: expect.anything() })
    );
  });

  it('refuses a funded holder who reached a free-tier daily cap', async () => {
    billingOn();
    const capError = new TooManyRequestsError('Daily free-tier usage limit reached. Try again tomorrow.', {
      errorCode: DAILY_FREE_LIMIT_REACHED_ERROR_CODE,
    });
    mockDailyCap.mockRejectedValueOnce(capError);

    await expect(preflight()).resolves.toEqual({
      allowed: false,
      reason: 'Daily free-tier usage limit reached. Try again tomorrow.',
      dailyCapError: capError,
    });
    expect(mockGetOperationsModel).not.toHaveBeenCalled();
  });

  it('rethrows an error from the daily cap check that is not a cap refusal', async () => {
    billingOn();
    const failure = new Error('unexpected');
    mockDailyCap.mockRejectedValueOnce(failure);

    await expect(preflight({ logger: { warn: vi.fn(), error: vi.fn() } as never })).rejects.toBe(failure);
  });

  describe('spend freeze', () => {
    const freeze = { scopeType: 'User', frozenAt: new Date('2026-11-16T00:00:00Z') } as ISpendFreeze;

    it('refuses a frozen payer before the free-tier cap and the balance check', async () => {
      billingOn();
      mockFindFreeze.mockResolvedValueOnce(freeze);

      const verdict = await preflight();

      expect(verdict).toMatchObject({ allowed: false });
      expect(isSpendFrozenError(verdict.allowed ? undefined : verdict.frozenError)).toBe(true);
      expect(mockFindFreeze).toHaveBeenCalledWith({ userId: USER_ID, organizationId: undefined });
      expect(mockDailyCap).not.toHaveBeenCalled();
    });

    it('checks the org the payer bills', async () => {
      billingOn();
      mockFindUserById.mockResolvedValue({ id: USER_ID, currentCredits: 1000, organizationId: ORG_ID });
      mockFindOrgById.mockResolvedValue({ id: ORG_ID, currentCredits: 1000, userDetails: [] });
      await preflight();
      expect(mockFindFreeze).toHaveBeenCalledWith({ userId: USER_ID, organizationId: ORG_ID });
    });

    it('throws the 403 from the asserting entry point rather than an insufficient-credits 422', async () => {
      billingOn();
      mockFindFreeze.mockResolvedValueOnce(freeze);
      const error = await assertSessionOperationalCredits({
        userId: USER_ID,
        operationCount: 1,
        operation: 'session tagging',
      }).catch((err: unknown) => err);
      expect(isSpendFrozenError(error)).toBe(true);
      expect((error as { statusCode?: number }).statusCode).toBe(403);
    });

    it('propagates a freeze read failure rather than allowing the spend', async () => {
      billingOn();
      mockFindFreeze.mockRejectedValueOnce(new Error('mongo down'));
      await expect(preflight()).rejects.toThrow('mongo down');
    });

    it('refuses a frozen payer even when operational billing does not apply', async () => {
      mockFindFreeze.mockResolvedValueOnce(freeze);
      const verdict = await preflight();
      expect(verdict).toMatchObject({ allowed: false });
    });

    // The holder reads fail open for the credit gate, but the payer id alone is enough to read the freeze.
    it.each([
      ['the user read fails', () => mockFindUserById.mockRejectedValue(new Error('mongo down'))],
      [
        'the org read fails',
        () => {
          mockFindUserById.mockResolvedValue({ id: USER_ID, currentCredits: 1000, organizationId: ORG_ID });
          mockFindOrgById.mockRejectedValue(new Error('mongo down'));
        },
      ],
      ['the owner no longer exists', () => mockFindUserById.mockResolvedValue(null)],
    ])('refuses a frozen payer when %s', async (_label, arrange) => {
      billingOn();
      arrange();
      mockFindFreeze.mockResolvedValueOnce(freeze);

      const verdict = await preflight({ logger: { warn: vi.fn(), error: vi.fn() } as never });

      expect(verdict).toMatchObject({ allowed: false });
      expect(mockFindFreeze).toHaveBeenCalledWith({ userId: USER_ID });
    });

    it('propagates a freeze read failure when the holder reads also failed', async () => {
      billingOn();
      mockFindUserById.mockRejectedValue(new Error('users down'));
      mockFindFreeze.mockRejectedValueOnce(new Error('freezes down'));

      await expect(preflight({ logger: { warn: vi.fn(), error: vi.fn() } as never })).rejects.toThrow('freezes down');
    });

    it('refuses a frozen payer even when credits are not enforced', async () => {
      mockCreditsEnforced.mockResolvedValueOnce(false);
      mockFindFreeze.mockResolvedValueOnce(freeze);
      const verdict = await preflight();
      expect(verdict).toMatchObject({ allowed: false });
    });
  });

  it('skips the daily cap check when operational billing does not apply', async () => {
    await preflight();
    expect(mockDailyCap).not.toHaveBeenCalled();
  });

  // A half-resolved pair would skip the cap and bill the member personally for org usage.
  it('allows when the org read fails, rather than falling back to the member balance', async () => {
    billingOn();
    mockFindUserById.mockResolvedValue({ id: USER_ID, currentCredits: 1000, organizationId: ORG_ID });
    mockFindOrgById.mockRejectedValue(new Error('mongo down'));

    await expect(preflight()).resolves.toEqual({ allowed: true });
  });

  // The MIN_CREDITS_PER_OPERATION floor is a proxy for a cost that can be structurally zero.
  // Refusing free work is a regression against the ungated behavior this gate replaced, so the
  // model gets the last word on a would-be refusal.
  describe('zero-settlement carve-out', () => {
    const brokeHolder = () => {
      billingOn();
      mockFindUserById.mockResolvedValue({ id: USER_ID, currentCredits: 0 });
    };

    // The real shape of a freeToRun model: the flag plus no price rows, because
    // generateModelPriceSeed.ts:49 skips seeding them. Not tautological despite the empty map -
    // its pair below feeds the SAME empty map with the flag off and gets a refusal, so the flag
    // is demonstrably the thing doing the work.
    it('allows a broke holder when the operations model is freeToRun', async () => {
      brokeHolder();
      mockGetOperationsModel.mockResolvedValue({ modelInfo: { id: 'llama3', freeToRun: true, pricing: {} } });

      await expect(preflight()).resolves.toEqual({ allowed: true });
    });

    // The flag is a declaration of intent, not a billing switch: getTextModelCost reads it only
    // to suppress [UNPRICED_MODEL] (models.ts:678-686) and no write path stops a freeToRun model
    // from carrying a priced tier (runModelDiscovery.ts:999 appends without the admin route's
    // known-model gate). Waiving on the flag alone would hand this work through while settlement
    // charged those tokens at full rate, so the price map has to agree with the flag.
    it('keeps the refusal when a freeToRun model still carries a priced tier', async () => {
      brokeHolder();
      mockGetOperationsModel.mockResolvedValue({
        modelInfo: { id: 'llama3-mislabelled', freeToRun: true, pricing: { 128000: { input: 0.15, output: 0.6 } } },
      });

      await expect(preflight()).resolves.toMatchObject({ allowed: false });
    });

    // Sampling one large volume would pass this: tierForTokens selects by input tokens and falls
    // back to the WIDEST tier (models.ts:692-697), so a 1M sample reads the zero-rate 2M tier
    // while a real 10k operational call is priced by the 128k one. Both write paths accept this
    // map, because each gates on SOME tier being nonzero (ModelPriceModel.ts:93,
    // admin/model-prices.ts:213), so one priced tier is enough to pass them.
    it('keeps the refusal when a freeToRun model prices a narrow tier and zeroes a wider one', async () => {
      brokeHolder();
      mockGetOperationsModel.mockResolvedValue({
        modelInfo: {
          id: 'llama3-mixed-tiers',
          freeToRun: true,
          pricing: { 128000: { input: 0.15, output: 0.6 }, 2000000: { input: 0, output: 0 } },
        },
      });

      await expect(preflight()).resolves.toMatchObject({ allowed: false });
    });

    // Settlement passes real cache token counts (recordSessionOperationalUsage.ts:63), so a tier
    // that charges only for cache still charges. Zero input/output is not zero cost.
    it('keeps the refusal when a freeToRun model carries cache-only rates', async () => {
      brokeHolder();
      mockGetOperationsModel.mockResolvedValue({
        modelInfo: {
          id: 'llama3-cache-priced',
          freeToRun: true,
          pricing: { 128000: { input: 0, output: 0, cache_read: 0.01, cache_write: 0.1 } },
        },
      });

      await expect(preflight()).resolves.toMatchObject({ allowed: false });
    });

    it('keeps the refusal when a freeToRun model carries only a cache-write rate', async () => {
      brokeHolder();
      mockGetOperationsModel.mockResolvedValue({
        modelInfo: {
          id: 'llama3-cache-write',
          freeToRun: true,
          pricing: { 128000: { input: 0, output: 0, cache_write: 0.1 } },
        },
      });

      await expect(preflight()).resolves.toMatchObject({ allowed: false });
    });

    // An empty map is a GAP, not a declaration of free: both write paths reject it outright
    // ("mark the model freeToRun instead" - ModelPriceModel.ts:91-98, model-prices.ts:213-216),
    // so it only reaches a reader through price-seed lag or a stale per-process catalog cache.
    // Waiving here while the SessionEvents process prices normally would drop the only
    // maxCreditsPerMember enforcement these paths have.
    it('keeps the refusal when the operations model has no pricing rows at all', async () => {
      brokeHolder();
      mockGetOperationsModel.mockResolvedValue({ modelInfo: { id: 'mystery-model', pricing: {} } });

      await expect(preflight()).resolves.toMatchObject({ allowed: false });
    });

    // Same gap, spelled with tiers present: an all-zero map is equally unwritable, so it means a
    // stale or half-applied price row rather than a costless model.
    it('keeps the refusal when every pricing tier is zero-rate but the model is not freeToRun', async () => {
      brokeHolder();
      mockGetOperationsModel.mockResolvedValue({
        modelInfo: { id: 'zero-rate', pricing: { 128000: { input: 0, output: 0 } } },
      });

      await expect(preflight()).resolves.toMatchObject({ allowed: false });
    });

    it('keeps the refusal for the priced default', async () => {
      brokeHolder();

      await expect(preflight()).resolves.toMatchObject({ allowed: false });
    });

    // Deliberately NOT fail-open like the reads above: a verdict already exists at this point,
    // and "priced" is the accurate default for every model but the handful carved out here.
    it('keeps the refusal when the operations model cannot be resolved', async () => {
      brokeHolder();
      mockGetOperationsModel.mockRejectedValue(new Error('catalog unavailable'));
      const logger = { warn: vi.fn(), info: vi.fn() };

      await expect(preflight({ logger: logger as never })).resolves.toMatchObject({ allowed: false });
      expect(logger.warn).toHaveBeenCalled();
    });

    // The resolution reads an admin setting and builds the model catalog, so it must never run
    // for the overwhelming majority of requests that are funded anyway.
    it('never resolves the model on the happy path', async () => {
      billingOn();

      await expect(preflight()).resolves.toEqual({ allowed: true });
      expect(mockGetOperationsModel).not.toHaveBeenCalled();
    });

    describe('with a caller-supplied model', () => {
      const FREE_MODEL = {
        id: 'llama3',
        freeToRun: true,
        pricing: { 128000: { input: 0, output: 0 }, 2000000: { input: 0, output: 0 } },
      };

      it('allows a broke holder when the supplied model is freeToRun, without resolving the operations model', async () => {
        brokeHolder();
        const resolveModelInfo = vi.fn().mockResolvedValue(FREE_MODEL);

        await expect(preflight({ resolveModelInfo })).resolves.toEqual({ allowed: true });
        expect(resolveModelInfo).toHaveBeenCalledTimes(1);
        expect(mockGetOperationsModel).not.toHaveBeenCalled();
      });

      it('keeps the refusal when the supplied model is priced', async () => {
        brokeHolder();
        const resolveModelInfo = vi
          .fn()
          .mockResolvedValue({ id: 'gpt-4o', pricing: { 128000: { input: 2, output: 8 } } });

        await expect(preflight({ resolveModelInfo })).resolves.toMatchObject({ allowed: false });
        expect(mockGetOperationsModel).not.toHaveBeenCalled();
      });

      it('keeps the refusal when resolving the supplied model throws', async () => {
        brokeHolder();
        const resolveModelInfo = vi.fn().mockRejectedValue(new Error('model lookup failed'));
        const logger = { warn: vi.fn(), info: vi.fn() };

        await expect(preflight({ resolveModelInfo, logger: logger as never })).resolves.toMatchObject({
          allowed: false,
        });
        expect(logger.warn).toHaveBeenCalled();
      });
    });

    it('waives the per-member cap refusal too, not just the pool refusal', async () => {
      billingOn();
      mockFindUserById.mockResolvedValue({ id: USER_ID, currentCredits: 0, organizationId: ORG_ID });
      mockFindOrgById.mockResolvedValue({
        id: ORG_ID,
        currentCredits: 1_000_000,
        maxCreditsPerMember: 10,
        userDetails: [{ id: USER_ID, usedCredits: 10, periodStart: new Date() }],
      });
      mockGetOperationsModel.mockResolvedValue({ modelInfo: { id: 'llama3', freeToRun: true, pricing: {} } });

      await expect(preflight()).resolves.toEqual({ allowed: true });
    });
  });
});

describe('assertSessionOperationalCredits', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetOperationsModel.mockResolvedValue(PRICED_OPERATIONS_MODEL);
    mockFindOrgById.mockResolvedValue(null);
  });

  it('resolves when the holder can pay', async () => {
    billingOn();
    mockFindUserById.mockResolvedValue({ id: USER_ID, currentCredits: 10 });

    await expect(
      assertSessionOperationalCredits({ userId: USER_ID, operationCount: 1, operation: 'session tagging' })
    ).resolves.toBeUndefined();
  });

  // The 422 `insufficient_credits` classification is what a caller matches on; a plain Error
  // would render as a 500 and read as a bug rather than a billing state.
  it('throws a 422 tagged insufficient_credits when the holder cannot pay', async () => {
    billingOn();
    mockFindUserById.mockResolvedValue({ id: USER_ID, currentCredits: 0 });

    const error = await assertSessionOperationalCredits({
      userId: USER_ID,
      operationCount: 1,
      operation: 'session tagging',
    }).catch((err: unknown) => err);

    expect(getQuestErrorCode(error)).toBe('insufficient_credits');
    expect((error as { statusCode?: number }).statusCode).toBe(422);
  });

  it('rethrows the free-tier daily cap 429 rather than recasting it as insufficient credits', async () => {
    billingOn();
    mockFindUserById.mockResolvedValue({ id: USER_ID, currentCredits: 10 });
    const capError = new TooManyRequestsError('Daily free-tier usage limit reached. Try again tomorrow.', {
      errorCode: DAILY_FREE_LIMIT_REACHED_ERROR_CODE,
      retryAfter: 60,
    });
    mockDailyCap.mockRejectedValueOnce(capError);

    await expect(
      assertSessionOperationalCredits({ userId: USER_ID, operationCount: 1, operation: 'session tagging' })
    ).rejects.toBe(capError);
  });
});

describe('filterSessionIdsByOperationalCredits', () => {
  const OTHER_USER_ID = 'user-2';
  const PAYER_ID = 'payer-1';

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetOperationsModel.mockResolvedValue(PRICED_OPERATIONS_MODEL);
    mockFindUserById.mockResolvedValue({ id: PAYER_ID, currentCredits: 1000 });
    mockFindOrgById.mockResolvedValue(null);
  });

  const filter = (
    sessions: { id: string; userId: string }[],
    logger?: { warn: ReturnType<typeof vi.fn>; error?: ReturnType<typeof vi.fn> }
  ) =>
    filterSessionIdsByOperationalCredits(sessions as never, {
      payerId: PAYER_ID,
      operationsPerSession: 2,
      operation: 'session summarization',
      logger: logger as never,
    });

  it('allows the whole batch with a diagnostic when its billing gate read fails', async () => {
    const error = new Error('settings unavailable');
    mockBillingEnabled.mockRejectedValueOnce(error);
    const logger = { warn: vi.fn(), error: vi.fn() };

    const allowed = await filter(
      [
        { id: 's1', userId: USER_ID },
        { id: 's2', userId: OTHER_USER_ID },
        { id: 's3', userId: '' },
      ],
      logger
    );

    expect(allowed).toEqual(new Set(['s1', 's2', 's3']));
    expect(mockBillingEnabled).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(
      '[sessionOperationalCreditPreflight] gate disabled: failed to read billing settings',
      error,
      { failedRead: 'settings' }
    );
  });

  it('excludes the sessions, rather than throwing, when the freeze cannot be read', async () => {
    mockFindFreeze.mockRejectedValueOnce(new Error('mongo down'));
    const logger = { warn: vi.fn(), error: vi.fn() };
    const allowed = await filter(
      [
        { id: 's1', userId: USER_ID },
        { id: 's2', userId: '' },
      ],
      logger
    );
    expect(allowed).toEqual(new Set(['s2']));
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it('excludes the sessions when the holder reads fail and the freeze cannot be read either', async () => {
    mockFindUserById.mockRejectedValue(new Error('users down'));
    mockFindFreeze.mockRejectedValueOnce(new Error('freezes down'));
    const logger = { warn: vi.fn(), error: vi.fn() };

    const allowed = await filter(
      [
        { id: 's1', userId: USER_ID },
        { id: 's2', userId: '' },
      ],
      logger
    );

    expect(allowed).toEqual(new Set(['s2']));
  });

  it('skips all billing reads for an empty batch', async () => {
    await expect(filter([])).resolves.toEqual(new Set());
    expect(mockBillingEnabled).not.toHaveBeenCalled();
    expect(mockFindUserById).not.toHaveBeenCalled();
    expect(mockFindOrgById).not.toHaveBeenCalled();
  });

  it('passes every session through when operational billing is off', async () => {
    mockBillingEnabled.mockResolvedValue(false);

    const allowed = await filter([
      { id: 's1', userId: USER_ID },
      { id: 's2', userId: OTHER_USER_ID },
    ]);

    expect(allowed).toEqual(new Set(['s1', 's2']));
  });

  // A project holds sessions shared in from other users, and the user attaching them is who
  // asked for the summaries, so that user pays for all of them: their owners never agreed to it.
  it('checks only the payer, once, sized to the whole batch whoever owns each session', async () => {
    billingOn();
    mockFindUserById.mockResolvedValue({ id: PAYER_ID, currentCredits: 6 });

    const allowed = await filter([
      { id: 's1', userId: USER_ID },
      { id: 's2', userId: USER_ID },
      { id: 's3', userId: OTHER_USER_ID },
    ]);

    expect(mockFindUserById).toHaveBeenCalledTimes(1);
    expect(mockFindUserById).toHaveBeenCalledWith(PAYER_ID);
    expect(allowed).toEqual(new Set(['s1', 's2', 's3']));
  });

  it('reads the billing gate once for a batch with several owners', async () => {
    billingOn();
    mockFindUserById.mockResolvedValue({ id: PAYER_ID, currentCredits: 1000 });
    await filter([
      { id: 's1', userId: USER_ID },
      { id: 's2', userId: OTHER_USER_ID },
    ]);
    expect(mockBillingEnabled).toHaveBeenCalledTimes(1);
  });

  it('skips billing reads for an entirely ownerless batch', async () => {
    await expect(filter([{ id: 's1', userId: '' }])).resolves.toEqual(new Set(['s1']));
    expect(mockBillingEnabled).not.toHaveBeenCalled();
    expect(mockFindUserById).not.toHaveBeenCalled();
    expect(mockFindOrgById).not.toHaveBeenCalled();
  });

  // Three sessions at 2 operations each is 6 credits, so a 5-credit payer is refused for all of
  // them, even though each owner's share alone would have fit.
  it('drops every billable session when the payer cannot cover the batch, and logs why', async () => {
    billingOn();
    mockFindUserById.mockResolvedValue({ id: PAYER_ID, currentCredits: 5 });
    const logger = { warn: vi.fn() };

    const allowed = await filter(
      [
        { id: 's1', userId: USER_ID },
        { id: 's2', userId: OTHER_USER_ID },
        { id: 's3', userId: OTHER_USER_ID },
      ],
      logger
    );

    expect(allowed).toEqual(new Set());
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0][1]).toMatchObject({ payerId: PAYER_ID, sessionCount: 3 });
  });

  it('passes through an ownerless session, which costs nothing to queue', async () => {
    billingOn();
    mockFindUserById.mockResolvedValue({ id: PAYER_ID, currentCredits: 0 });

    const allowed = await filter([
      { id: 's1', userId: '' },
      { id: 's2', userId: USER_ID },
    ]);

    expect(allowed).toEqual(new Set(['s1']));
  });
});
