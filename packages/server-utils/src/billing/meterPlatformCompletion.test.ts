import {
  CREDITS_PER_USD_COST,
  CreditHolderType,
  getTextModelCost,
  ModelBackend,
  PAID_PLAN_ENTITLEMENT_KEY,
  type ModelInfo,
  type ReadOrgModelPolicy,
} from '@bike4mind/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withholdAdminRole } from '../auth/apiKeyAdminScope';
import type { DeepAgentStore } from '@bike4mind/agents';
import { missionWakeMeter } from '../deepAgent/wakeMetering';

const m = vi.hoisted(() => ({
  deductCredits: vi.fn(),
  userFindById: vi.fn(),
  orgFindById: vi.fn(),
  findMembershipOrgIds: vi.fn(async () => ['o1', 'org1', 'seat']),
  userIncrement: vi.fn(),
  orgIncrement: vi.fn(),
  findBySettingName: vi.fn(),
  getUserEntitlements: vi.fn(),
  loadFreeTierAllowedModels: vi.fn(async (): Promise<ReadonlySet<string> | undefined> => undefined),
  recordUsageEvent: vi.fn(),
  getSettingsMap: vi.fn(async (..._args: unknown[]) => ({})),
  enforceCredits: true,
  tokenCounter: vi.fn(),
  findFreeze: vi.fn(async (..._args: unknown[]): Promise<unknown> => null),
}));

vi.mock('./keySpendMeter', () => ({
  keySpendMeterDb: {
    userApiKeys: {
      findSpendState: vi.fn().mockResolvedValue(null),
      incrementSpend: vi.fn().mockResolvedValue(undefined),
    },
    oauthGrants: {
      findSpendState: vi.fn().mockResolvedValue(null),
      findSpendStateById: vi.fn().mockResolvedValue(null),
      incrementMonthlySpend: vi.fn().mockResolvedValue(undefined),
      incrementMonthlySpendById: vi.fn().mockResolvedValue(undefined),
    },
  },
}));
vi.mock('@bike4mind/database', async () => ({
  ...(await import('../__tests__/pendingCreditHoldFake')).pendingCreditHoldFake,
  adminSettingsRepository: { findOne: m.findBySettingName },
  spendFreezeRepository: { findActiveForSubject: m.findFreeze },
  creditTransactionRepository: {},
  organizationRepository: {
    findById: m.orgFindById,
    findMembershipOrgIds: m.findMembershipOrgIds,
    incrementCredits: m.orgIncrement,
  },
  userRepository: { findById: m.userFindById, incrementCredits: m.userIncrement },
  usageEventRepository: { record: m.recordUsageEvent },
  cacheRepository: { tryAddWithinLimitFixedWindow: m.tokenCounter },
  // No samples and no settings rows: the spend cap reads defaults and never refuses here.
  newAccountSpendCapAdapters: {
    adminSettings: { findAll: async () => [], findBySettingNames: async () => [] },
    personalSpendSince: async () => [],
  },
}));
vi.mock('@bike4mind/database/models/infra/ops/AdminSettingsModel', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/database/models/infra/ops/AdminSettingsModel')>()),
  adminSettingsRepository: { findOne: m.findBySettingName },
}));
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/database/models/infra/admin/OrganizationModel')>()),
  organizationRepository: {
    findById: m.orgFindById,
    findMembershipOrgIds: m.findMembershipOrgIds,
    incrementCredits: m.orgIncrement,
  },
}));
vi.mock('@bike4mind/database/models/billing/UserLimitEventModel', () => ({
  userLimitEventRepository: { record: vi.fn() },
}));
vi.mock('@bike4mind/services/llm/shadowTier', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/services/llm/shadowTier')>()),
  loadShadowTierSettings: vi.fn(async () => ({ allowlist: [], dailyTokenCap: 20000 })),
}));
vi.mock('@bike4mind/services', async () => {
  const creditService = await vi.importActual<typeof import('@bike4mind/services/creditService')>(
    '@bike4mind/services/creditService'
  );
  const services = await vi.importActual<typeof import('@bike4mind/services')>('@bike4mind/services');
  return {
    organizationService: { isCurrentOrgMember: services.organizationService.isCurrentOrgMember },
    assertOwnerHasCredits: services.assertOwnerHasCredits,
    latchUsage: services.latchUsage,
    creditService: { ...creditService, deductCreditsWithOrgSupport: m.deductCredits },
  };
});
vi.mock('@bike4mind/utils', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/utils')>()),
  getSettingsMap: (...args: unknown[]) => m.getSettingsMap(...args),
  getSettingsValue: () => m.enforceCredits,
}));
vi.mock('@bike4mind/utils/settings', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/utils/settings')>()),
  getSettingsMap: (...args: unknown[]) => m.getSettingsMap(...args),
  getSettingsValue: () => m.enforceCredits,
}));
// The free-tier gate reads settings this file's getSettingsValue stub answers for every key; the loader is
// stubbed so the shared admission rule runs for real around it.
vi.mock('@bike4mind/services/llm/modelAdmission', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/services/llm/modelAdmission')>()),
  loadFreeTierAllowedModels: m.loadFreeTierAllowedModels,
}));
vi.mock('../entitlements/index', () => ({ getUserEntitlements: m.getUserEntitlements }));

import {
  completionCeilingUsd,
  completionRequestCeilingUsd,
  completionUsd,
  assertOwnerCanAfford,
  assertRequestCanAfford,
  createCompletionMeter,
  createModelAdmission,
  createRequestCompletionMeter,
  isCreditsEnforced,
  reserveCompletionCredits,
  resolveShadowSubstitute,
  settleCompletion,
} from './meterPlatformCompletion';
import { loadShadowTierSettings } from '@bike4mind/services/llm/shadowTier';

const logger = { error: vi.fn(), warn: vi.fn() };
const model = { id: 'sonnet', pricing: { 200_000: { input: 3 / 1e6, output: 15 / 1e6 } } } as unknown as ModelInfo;
const user = (over: Record<string, unknown> = {}) =>
  ({ id: 'u1', organizationId: null, tags: [], isAdmin: false, ...over }) as never;
const req = (apiKeyInfo?: unknown) => ({ user: user(), apiKeyInfo, logger, headers: {} }) as never;

describe('meterPlatformCompletion credits', () => {
  let balance: number;

  beforeEach(() => {
    vi.clearAllMocks();
    m.enforceCredits = true;
    balance = 1000;
    m.recordUsageEvent.mockReset().mockResolvedValue(undefined);
    m.userFindById.mockResolvedValue({ id: 'u1', isAdmin: false });
    m.userIncrement.mockImplementation(async (_id: string, delta: number) => ({ currentCredits: (balance += delta) }));
  });

  it('refuses a zero-credit caller with a 422 insufficient_credits', async () => {
    balance = 0;
    await expect(reserveCompletionCredits(req(), 1, 'Lattice chat')).rejects.toMatchObject({
      statusCode: 422,
      additionalInfo: { errorCode: 'insufficient_credits' },
    });
    expect(balance).toBe(0);
  });

  it('admits a zero-cost call at zero balance without holding or moving credits', async () => {
    balance = 0;

    const reservation = await reserveCompletionCredits(req(), 0, 'free completion');

    expect(reservation.reservedCredits).toBe(0);
    expect(reservation.hold).toBeNull();
    expect(m.userIncrement).not.toHaveBeenCalled();
    expect(m.deductCredits).not.toHaveBeenCalled();
    expect(balance).toBe(0);
  });

  it('charges a funded caller exactly the priced usage and writes one completion_api_usage row', async () => {
    const usage = { inputTokens: 1000, outputTokens: 500 };
    const usd = completionUsd(model, usage);
    expect(usd).toBeCloseTo(getTextModelCost(model, 1000, 500));

    const reservation = await reserveCompletionCredits(req({ keyId: 'k1' }), 0.1, 'Lattice chat');
    const charged = await settleCompletion(reservation, req({ keyId: 'k1' }), {
      model: 'sonnet',
      provider: 'anthropic',
      usd,
      ...usage,
    });

    const raw = usd * CREDITS_PER_USD_COST;
    expect(charged).toBeGreaterThan(0);
    expect(charged).toBeLessThan(reservation.reservedCredits);
    expect([Math.floor(raw), Math.ceil(raw)]).toContain(charged);
    expect(balance).toBe(1000 - charged);
    expect(m.deductCredits).toHaveBeenCalledTimes(1);
    expect(m.deductCredits).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'completion_api_usage',
        model: 'sonnet',
        apiKeyId: 'k1',
        inputTokens: 1000,
        outputTokens: 500,
        credits: charged,
      }),
      expect.anything(),
      expect.anything()
    );
    expect(m.recordUsageEvent).toHaveBeenCalledTimes(1);
    expect(m.recordUsageEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        feature: 'completion_api',
        provider: 'anthropic',
        model: 'sonnet',
        costUsd: usd,
        creditsCharged: charged,
        apiKeyId: 'k1',
      })
    );
  });

  it('prices credits on the requested model and cost on the run model', async () => {
    const reservation = await reserveCompletionCredits(req(), 0.1, 'Lattice chat');
    const charged = await settleCompletion(reservation, req(), {
      model: 'premium',
      provider: 'anthropic',
      usd: 0.01,
      costUsd: 0.001,
      executed: { id: 'cheap', backend: 'openai' },
      inputTokens: 10,
      outputTokens: 5,
    });

    const raw = 0.01 * CREDITS_PER_USD_COST;
    expect([Math.floor(raw), Math.ceil(raw)]).toContain(charged);
    expect(m.deductCredits).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'premium', credits: charged }),
      expect.anything(),
      expect.anything()
    );
    expect(m.recordUsageEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'premium',
        provider: 'anthropic',
        costUsd: 0.001,
        executedModel: 'cheap',
        executedProvider: 'openai',
      })
    );
  });

  it('records no executed fields when the run model is the requested one', async () => {
    const reservation = await reserveCompletionCredits(req(), 0.1, 'Lattice chat');
    await settleCompletion(reservation, req(), {
      model: 'premium',
      provider: 'anthropic',
      usd: 0.01,
      executed: { id: 'premium', backend: 'anthropic' },
      inputTokens: 10,
      outputTokens: 5,
    });
    const event = m.recordUsageEvent.mock.calls[0][0];
    expect(event.costUsd).toBe(0.01);
    expect(event).not.toHaveProperty('executedModel');
    expect(event).not.toHaveProperty('executedProvider');
  });

  it('refunds in full and writes no row on a provider failure', async () => {
    const reservation = await reserveCompletionCredits(req(), 0.1, 'Lattice chat');
    expect(balance).toBeLessThan(1000);
    await reservation.refund();
    expect(balance).toBe(1000);
    expect(m.deductCredits).not.toHaveBeenCalled();
  });

  it('keeps the captured API-key source when asynchronous work no longer has request headers', async () => {
    const queuedRequest = {
      user: user(),
      apiKeyInfo: { keyId: 'k1', billingOwnerType: CreditHolderType.User },
      logger,
      headers: {},
      usageSource: 'cli' as const,
    };
    const reservation = await reserveCompletionCredits(queuedRequest as never, 0.1, 'taxonomy');

    await settleCompletion(reservation, queuedRequest as never, {
      model: 'sonnet',
      provider: 'anthropic',
      usd: 0.01,
      inputTokens: 100,
      outputTokens: 20,
    });

    expect(m.deductCredits).toHaveBeenCalledWith(
      expect.objectContaining({ apiKeyId: 'k1', source: 'cli' }),
      expect.anything(),
      expect.anything()
    );
    expect(m.recordUsageEvent).toHaveBeenCalledWith(expect.objectContaining({ apiKeyId: 'k1', source: 'cli' }));
  });

  it('bills the organization, not the user, for an org-billed API key', async () => {
    let orgBalance = 500;
    m.orgFindById.mockResolvedValue({ id: 'o1', currentCredits: 500, userDetails: [], users: [{ userId: 'u1' }] });
    m.orgIncrement.mockImplementation(async (_id: string, delta: number) => ({
      currentCredits: (orgBalance += delta),
    }));
    const orgReq = req({ keyId: 'k1', billingOwnerType: CreditHolderType.Organization, organizationId: 'o1' });

    const reservation = await reserveCompletionCredits(orgReq, 0.01, 'Lattice chat');
    const charged = await settleCompletion(reservation, orgReq, {
      model: 'sonnet',
      provider: 'anthropic',
      usd: 0.005,
      inputTokens: 1,
      outputTokens: 1,
    });

    expect(orgBalance).toBe(500 - charged);
    expect(balance).toBe(1000);
  });

  it('moves no balance and writes no row when credits are not enforced', async () => {
    m.enforceCredits = false;
    balance = 0;
    const reservation = await reserveCompletionCredits(req(), 5, 'Lattice chat');
    await settleCompletion(reservation, req(), {
      model: 'sonnet',
      provider: 'anthropic',
      usd: 5,
      inputTokens: 1,
      outputTokens: 1,
    });
    expect(m.userIncrement).not.toHaveBeenCalled();
    expect(m.deductCredits).not.toHaveBeenCalled();
  });

  it('prices the ceiling on the full maxTokens', () => {
    expect(completionCeilingUsd(model, [{ role: 'user', content: 'x'.repeat(250) }], 4096)).toBeCloseTo(
      getTextModelCost(model, 100, 4096)
    );
  });

  it('prices every input token at the cache-write rate when the request writes the cache', () => {
    expect(completionCeilingUsd(model, [{ role: 'user', content: 'x'.repeat(250) }], 4096, true)).toBeCloseTo(
      (100 * 3 * 1.25) / 1e6 + (4096 * 15) / 1e6
    );
  });

  it('records the cache read and write tokens on the usage event', async () => {
    const reservation = await reserveCompletionCredits(req(), 0.1, 'Lattice chat');
    await settleCompletion(reservation, req(), {
      model: 'sonnet',
      provider: 'anthropic',
      usd: 0.001,
      inputTokens: 10,
      outputTokens: 5,
      cacheReadInputTokens: 300,
      cacheCreationInputTokens: 40,
    });
    expect(m.recordUsageEvent).toHaveBeenCalledWith(
      expect.objectContaining({ cachedInputTokens: 300, cacheWriteTokens: 40 })
    );
  });

  it('keeps embedding usage classified as embedding when settling a reserved call', async () => {
    const reservation = await reserveCompletionCredits(req(), 0.1, 'semantic search embedding');
    await settleCompletion(reservation, req(), {
      model: 'text-embedding-3-small',
      provider: 'openai',
      usd: 0.001,
      inputTokens: 100,
      outputTokens: 0,
      feature: 'embedding',
    });
    expect(m.recordUsageEvent).toHaveBeenCalledWith(
      expect.objectContaining({ feature: 'embedding', model: 'text-embedding-3-small' })
    );
  });

  it('gives each settled call its own requestId while keeping the session id', async () => {
    for (let i = 0; i < 2; i++) {
      const reservation = await reserveCompletionCredits(req(), 0.1, 'QuestMaster planning');
      await settleCompletion(reservation, req(), {
        model: 'sonnet',
        provider: 'anthropic',
        usd: 0.001,
        inputTokens: 10,
        outputTokens: 5,
        sessionId: 's1',
      });
    }
    const [first, second] = m.recordUsageEvent.mock.calls.map(call => call[0]);
    expect(first.sessionId).toBe('s1');
    expect(second.sessionId).toBe('s1');
    expect(first.requestId).not.toBe(first.sessionId);
    expect(first.requestId).not.toBe(second.requestId);
  });

  it.each(['cacheReadInputTokens', 'cacheCreationInputTokens'] as const)(
    'settles cache-only %s usage at its actual price rather than the ceiling',
    async field => {
      m.findBySettingName.mockResolvedValue(null);
      const metered = await createRequestCompletionMeter(req(), 'cached completion')(model, [], 1000, [model]);
      const usage = { inputTokens: 0, outputTokens: 0, [field]: 1000 };

      await metered.settle(usage);

      expect(m.recordUsageEvent).toHaveBeenCalledWith(
        expect.objectContaining({ costUsd: completionUsd(model, usage) })
      );
    }
  );

  describe('record-only mode', () => {
    const principal = { id: 'platform-principal', organizationId: null, tags: [], isAdmin: false };
    const metered = () =>
      createCompletionMeter(principal as never, logger as never, 'data lake memory extraction', {
        systemModel: true,
        recordOnly: { dataLakeId: 'lake-1' },
      })(model, [], 1000, [model]);

    it('places no hold and never reads a balance, even at zero credits', async () => {
      m.findBySettingName.mockResolvedValue(null);
      balance = 0;
      const entry = await metered();
      await entry.settle({ inputTokens: 1000, outputTokens: 500 });
      await entry.refund();
      expect(m.userIncrement).not.toHaveBeenCalled();
      expect(m.orgIncrement).not.toHaveBeenCalled();
      expect(m.deductCredits).not.toHaveBeenCalled();
      expect(m.findFreeze).not.toHaveBeenCalled();
    });

    it('records one turn ceiling as the cost when the adapter reports no usage', async () => {
      m.findBySettingName.mockResolvedValue(null);
      const messages = [{ role: 'user' as const, content: 'x'.repeat(250) }];
      const entry = await createCompletionMeter(principal as never, logger as never, 'data lake memory extraction', {
        systemModel: true,
        recordOnly: { dataLakeId: 'lake-1' },
      })(model, messages, 1000, [model]);
      await entry.settle({});
      expect(m.recordUsageEvent).toHaveBeenCalledWith(
        expect.objectContaining({ costUsd: completionCeilingUsd(model, messages, 1000) })
      );
    });

    it('still refuses a catalog-disabled model', async () => {
      const off = { ...model, id: 'off', disabled: true } as unknown as ModelInfo;
      await expect(
        createCompletionMeter(principal as never, logger as never, 'data lake memory extraction', {
          systemModel: true,
          recordOnly: { dataLakeId: 'lake-1' },
        })(off, [], 1000, [off])
      ).rejects.toBeTruthy();
      expect(m.recordUsageEvent).not.toHaveBeenCalled();
    });

    it('records one zero-credit usage event under the passed subject with the lake', async () => {
      m.findBySettingName.mockResolvedValue(null);
      const entry = await metered();
      const charged = await entry.settle({ inputTokens: 1000, outputTokens: 500 });
      expect(charged).toBe(0);
      expect(m.recordUsageEvent).toHaveBeenCalledTimes(1);
      expect(m.recordUsageEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'platform-principal',
          ownerId: 'platform-principal',
          ownerType: CreditHolderType.User,
          dataLakeId: 'lake-1',
          creditsCharged: 0,
          source: 'system',
          inputTokens: 1000,
          outputTokens: 500,
        })
      );
    });
  });

  describe('operation label', () => {
    const usage = { inputTokens: 1000, outputTokens: 500 };

    const settleOnce = async (operation?: 'lake_inconsistency_detection') => {
      m.findBySettingName.mockResolvedValue(null);
      m.deductCredits.mockClear();
      m.recordUsageEvent.mockClear();
      balance = 1000;
      const metered = await createRequestCompletionMeter(req(), 'data lake inconsistency detection', {
        systemModel: true,
        ...(operation ? { operation } : {}),
      })(model, [], 1000, [model]);
      const charged = await metered.settle(usage);
      return { charged, deduct: m.deductCredits.mock.calls[0][0], event: m.recordUsageEvent.mock.calls[0][0] };
    };

    it('stamps the label on the usage event requestMeta', async () => {
      const { event } = await settleOnce('lake_inconsistency_detection');
      expect(event.requestMeta).toEqual({ operation: 'lake_inconsistency_detection' });
    });

    it('leaves requestMeta off an unlabelled settlement', async () => {
      const { event } = await settleOnce();
      expect(event).not.toHaveProperty('requestMeta');
    });

    it('leaves tokens, credits and cost identical to an unlabelled settlement', async () => {
      const plain = await settleOnce();
      const labelled = await settleOnce('lake_inconsistency_detection');

      expect(labelled.charged).toBeGreaterThan(0);
      expect(labelled.event).toMatchObject({ inputTokens: 1000, outputTokens: 500, feature: 'completion_api' });
      expect(labelled.deduct).toMatchObject({ inputTokens: 1000, outputTokens: 500 });
      const { requestMeta: _meta, creditsCharged: labelledCredits, requestId: _a, ...labelledRest } = labelled.event;
      const { creditsCharged: plainCredits, requestId: _b, ...plainRest } = plain.event;
      expect(labelledRest).toEqual(plainRest);
      // Credits round stochastically, so only the two adjacent integers are acceptable for the same usd.
      const raw = completionUsd(model, usage) * CREDITS_PER_USD_COST;
      expect([Math.floor(raw), Math.ceil(raw)]).toContain(labelledCredits);
      expect([Math.floor(raw), Math.ceil(raw)]).toContain(plainCredits);
    });
  });

  it("stamps a queued turn's API key on the ledger row and usage event without changing the billing owner", async () => {
    m.findBySettingName.mockResolvedValue(null);
    const metered = await createRequestCompletionMeter(req(), 'queued chat', { apiKeyId: 'k-queued' })(
      model,
      [],
      1000,
      [model]
    );

    await metered.settle({ inputTokens: 1000, outputTokens: 500 });

    expect(m.deductCredits).toHaveBeenCalledWith(
      expect.objectContaining({ apiKeyId: 'k-queued', source: undefined }),
      expect.anything(),
      expect.anything()
    );
    expect(m.recordUsageEvent).toHaveBeenCalledWith(expect.objectContaining({ apiKeyId: 'k-queued' }));
  });

  describe("an in-turn meter's spend freeze subject", () => {
    type Subject = { userId?: string | null; organizationId?: string | null; apiKeyId?: string | null };
    const frozenWhen = (matches: (subject: Subject) => boolean) =>
      m.findFreeze.mockImplementation(async (...args: unknown[]) =>
        matches(args[0] as Subject) ? { scopeType: 'User', frozenAt: new Date('2026-11-01T00:00:00Z') } : null
      );
    const meterFor = (apiKeyBillingOwnerType?: CreditHolderType.User | CreditHolderType.Organization) =>
      createRequestCompletionMeter(req(), 'QuestMaster planning', {
        organizationId: 'o1',
        apiKeyId: 'k-org',
        apiKeyBillingOwnerType,
      })(model, [], 1000, [model]);

    beforeEach(() => {
      // The freeze runs ahead of the enforceCredits short-circuit, so no hold is needed to reach it.
      m.enforceCredits = false;
      m.findBySettingName.mockResolvedValue(null);
    });
    // clearAllMocks keeps implementations, so the freeze stub would leak into later describes.
    afterEach(() => m.findFreeze.mockImplementation(async () => null));

    it("refuses an org-billed key's turn when its acting user is frozen", async () => {
      frozenWhen(subject => subject.userId === 'u1');

      await expect(meterFor(CreditHolderType.Organization)).rejects.toMatchObject({
        additionalInfo: { errorCode: 'spend_frozen' },
      });
      expect(m.findFreeze).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'u1', organizationId: 'o1', apiKeyId: 'k-org' })
      );
    });

    it.each([
      ['the key', (subject: Subject) => subject.apiKeyId === 'k-org'],
      ['the org', (subject: Subject) => subject.organizationId === 'o1'],
    ])("refuses an org-billed key's turn when %s is frozen", async (_label, matches) => {
      frozenWhen(matches);

      await expect(meterFor(CreditHolderType.Organization)).rejects.toMatchObject({
        statusCode: 403,
        additionalInfo: { errorCode: 'spend_frozen' },
      });
    });

    it('keeps the creator in the subject when the key billing owner type is unknown', async () => {
      frozenWhen(subject => subject.userId === 'u1');

      await expect(meterFor(undefined)).rejects.toMatchObject({ additionalInfo: { errorCode: 'spend_frozen' } });
    });
  });

  it('holds the ceiling once per provider turn and charges one turn when no usage is reported', async () => {
    m.findBySettingName.mockResolvedValue(null);
    const messages = [{ role: 'user' as const, content: 'x'.repeat(250) }];
    const oneTurnCredits = Math.ceil(completionCeilingUsd(model, messages, 1000) * CREDITS_PER_USD_COST);
    const metered = await createRequestCompletionMeter(req(), 'proactive messages')(model, messages, 1000, [model], 3);
    expect(1000 - balance).toBeGreaterThanOrEqual(3 * oneTurnCredits - 2);
    await metered.settle({});
    expect(1000 - balance).toBeLessThanOrEqual(oneTurnCredits + 1);
  });
});

describe('meterPlatformCompletion for a restricted-tier caller', () => {
  const restrictedReq = () => ({ user: user({ throttle: { tier: 'shadow' } }), logger, headers: {} }) as never;

  beforeEach(() => {
    vi.clearAllMocks();
    m.enforceCredits = true;
    m.recordUsageEvent.mockResolvedValue(undefined);
    m.userFindById.mockResolvedValue({ id: 'u1', isAdmin: false });
    m.tokenCounter.mockResolvedValue({ success: true, count: 1, expiresAt: new Date() });
  });

  describe('resolveShadowSubstitute', () => {
    const text = (id: string, extra: Record<string, unknown> = {}) => ({ id, type: 'text', ...extra }) as ModelInfo;
    const premium = text('premium');
    const cheapA = text('cheap-a');
    const cheapB = text('cheap-b', { supportsTools: true });
    const catalog = [premium, cheapA, cheapB];
    const allow = () =>
      vi.mocked(loadShadowTierSettings).mockResolvedValueOnce({
        allowlist: ['cheap-a', 'cheap-b'],
        dailyTokenCap: 20000,
        requestsPerMin: 60,
      });

    it('picks the first allowlisted model, or the first tool-capable one when tools are required', async () => {
      allow();
      await expect(resolveShadowSubstitute(restrictedReq(), premium, catalog)).resolves.toBe(cheapA);
      allow();
      await expect(resolveShadowSubstitute(restrictedReq(), premium, catalog, { requireTools: true })).resolves.toBe(
        cheapB
      );
    });

    it('returns undefined without reading settings for an unrestricted caller', async () => {
      vi.mocked(loadShadowTierSettings).mockClear();
      await expect(resolveShadowSubstitute(req(), premium, catalog)).resolves.toBeUndefined();
      expect(loadShadowTierSettings).not.toHaveBeenCalled();
    });

    it('returns undefined when the requested model is already allowlisted', async () => {
      allow();
      await expect(resolveShadowSubstitute(restrictedReq(), cheapA, catalog)).resolves.toBeUndefined();
    });

    it('returns undefined for a stored admin with a withheld role', async () => {
      const owner = withholdAdminRole({ id: 'u1', isAdmin: true, tags: [], throttle: { tier: 'shadow' as const } });
      allow();
      await expect(
        resolveShadowSubstitute({ user: owner, logger, headers: {} } as never, premium, catalog)
      ).resolves.toBeUndefined();
    });
  });

  it('does not reserve or record restricted tokens for a stored admin with a withheld role', async () => {
    const owner = withholdAdminRole({ id: 'u1', isAdmin: true, tags: [], throttle: { tier: 'shadow' as const } });
    const request = { user: owner, logger, headers: {} } as never;
    m.userIncrement.mockResolvedValue({ currentCredits: 1000 });
    m.tokenCounter.mockResolvedValue({ success: false, count: 20000, expiresAt: new Date() });
    expect(owner.isAdmin).toBe(false);

    const reservation = await reserveCompletionCredits(request, 0.01, 'completion');
    await settleCompletion(reservation, request, {
      model: 'sonnet',
      provider: 'anthropic',
      usd: 0.001,
      inputTokens: 100,
      outputTokens: 20,
    });

    expect(m.tokenCounter).not.toHaveBeenCalled();
  });

  it('over the daily token cap is refused with the same 422 an empty balance gets', async () => {
    m.userIncrement.mockResolvedValue({ currentCredits: -5 });
    const empty = await reserveCompletionCredits(req(), 0.01, 'Lattice chat').catch(err => err);
    m.tokenCounter.mockResolvedValue({ success: false, count: 20000, expiresAt: new Date() });
    const overCap = await reserveCompletionCredits(restrictedReq(), 0.01, 'Lattice chat').catch(err => err);

    const shape = (err: { statusCode: number; additionalInfo: unknown; message: string }) => ({
      statusCode: err.statusCode,
      additionalInfo: err.additionalInfo,
      message: err.message.replace(/\d+/g, 'N'),
    });
    expect(empty.additionalInfo).toEqual({ errorCode: 'insufficient_credits' });
    expect(shape(overCap)).toEqual(shape(empty));
  });

  it('refuses a frozen caller with spend_frozen before spending any daily token budget', async () => {
    m.findFreeze.mockResolvedValueOnce({ scopeType: 'User', frozenAt: new Date() });
    const err = await reserveCompletionCredits(restrictedReq(), 0.01, 'Lattice chat').catch(error => error);

    expect(err.statusCode).toBe(403);
    expect(err.additionalInfo).toEqual(expect.objectContaining({ errorCode: 'spend_frozen' }));
    expect(m.tokenCounter).not.toHaveBeenCalled();
    expect(m.userIncrement).not.toHaveBeenCalled();
  });

  it('adds settled tokens to the daily counter and leaves other callers alone', async () => {
    m.userIncrement.mockResolvedValue({ currentCredits: 1000 });
    const reservation = await reserveCompletionCredits(restrictedReq(), 0.01, 'Lattice chat');
    await settleCompletion(reservation, restrictedReq(), {
      model: 'sonnet',
      provider: 'anthropic',
      usd: 0.001,
      inputTokens: 100,
      outputTokens: 20,
      cacheReadInputTokens: 5,
    });
    expect(m.tokenCounter).toHaveBeenCalledWith(
      expect.stringMatching(/^shadow-tokens:u1:/),
      1,
      20000,
      expect.any(Number)
    );
    expect(m.tokenCounter).toHaveBeenCalledWith(
      expect.stringMatching(/^shadow-tokens:u1:/),
      125,
      Number.MAX_SAFE_INTEGER,
      expect.any(Number)
    );

    m.tokenCounter.mockClear();
    const other = await reserveCompletionCredits(req(), 0.01, 'Lattice chat');
    await settleCompletion(other, req(), {
      model: 'sonnet',
      provider: 'anthropic',
      usd: 0.001,
      inputTokens: 1,
      outputTokens: 1,
    });
    expect(m.tokenCounter).not.toHaveBeenCalled();
  });
});

describe('isCreditsEnforced', () => {
  it('reads enforceCredits fresh, bypassing the per-process settings cache', async () => {
    await isCreditsEnforced();
    expect(m.getSettingsMap).toHaveBeenCalledWith(expect.anything(), { names: ['enforceCredits'], skipCache: true });
  });
});

describe('createModelAdmission', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.findBySettingName.mockResolvedValue({
      settingValue: [
        { id: 'disabled', enabled: false },
        { id: 'gated', enabled: true, allowedUserTags: [], allowedEntitlements: ['pro'] },
      ],
    });
    m.getUserEntitlements.mockResolvedValue([]);
    m.loadFreeTierAllowedModels.mockResolvedValue(undefined);
  });

  it('refuses a catalog-disabled model, even for an admin', async () => {
    await expect((await createModelAdmission(user({ isAdmin: true }))).assert('disabled')).rejects.toMatchObject({
      statusCode: 403,
      message: 'Model "disabled" is not accessible and no fallback available',
    });
  });

  it('refuses an entitlement-gated model to a non-entitled user', async () => {
    await expect((await createModelAdmission(user())).assert('gated')).rejects.toMatchObject({ statusCode: 403 });
  });

  it('admits an entitled user and an admin to a gated model', async () => {
    m.getUserEntitlements.mockResolvedValue(['pro']);
    await expect((await createModelAdmission(user())).assert('gated')).resolves.toBeUndefined();
    m.getUserEntitlements.mockClear();
    await expect((await createModelAdmission(user({ isAdmin: true }))).assert('gated')).resolves.toBeUndefined();
    expect(m.getUserEntitlements).not.toHaveBeenCalled();
  });

  it('admits a model with no config entry, and fails safe when entitlements cannot resolve', async () => {
    const admission = await createModelAdmission(user());
    expect(await admission.admits('unlisted')).toBe(true);
    m.getUserEntitlements.mockRejectedValue(new Error('db down'));
    expect(await (await createModelAdmission(user())).admits('gated')).toBe(false);
  });

  it('skips the picker access rules for a platform-chosen model but keeps the catalog checks', async () => {
    const system = await createModelAdmission(user(), [{ id: 'off', disabled: true } as unknown as ModelInfo], true);
    expect(await system.admits('gated')).toBe(true);
    expect(await system.admits('off')).toBe(false);
  });

  describe('organization model policy', () => {
    const catalog = [
      { id: 'gpt', backend: 'openai' } as unknown as ModelInfo,
      { id: 'claude', backend: 'anthropic' } as unknown as ModelInfo,
    ];
    const policy = { allowedProviders: null, allowedModels: ['claude'], allowedTools: null };
    const snapshots: Array<[ReadOrgModelPolicy, boolean]> = [
      [policy, false],
      [null, true],
      ['invalid', false],
    ];

    it.each(snapshots)(
      'reuses the supplied snapshot without reloading the organization (%j)',
      async (snapshot, admitted) => {
        m.orgFindById.mockRejectedValue(new Error('precomputed policy must not be reloaded'));
        const admission = await createModelAdmission(user(), catalog, false, {
          organizationId: 'org1',
          orgModelPolicy: snapshot,
        });
        await expect(admission.admits('gpt')).resolves.toBe(admitted);
        expect(m.orgFindById).not.toHaveBeenCalled();
      }
    );

    it('preserves the platform-selected exemption even when a precomputed policy is invalid', async () => {
      const admission = await createModelAdmission(user(), catalog, true, {
        organizationId: 'org1',
        orgModelPolicy: 'invalid',
      });
      await expect(admission.assert('gpt')).resolves.toBeUndefined();
      expect(m.orgFindById).not.toHaveBeenCalled();
    });

    it('forwards authoritative provider metadata through both methods without reloading the org', async () => {
      m.orgFindById.mockResolvedValue({ id: 'org1', modelPolicy: { allowedProviders: ['openai'] } });
      const backend = vi.fn(() => ModelBackend.OpenAI);
      const scoped = await createModelAdmission(user(), undefined, false, {
        organizationId: 'org1',
        getOrgModelBackend: backend,
      });
      await expect(scoped.assert('future-tts')).resolves.toBeUndefined();
      await expect(scoped.admits('future-tts', { orgModelBackend: null })).resolves.toBe(false);
      await expect(scoped.assert('tts-1', { orgModelBackend: null })).rejects.toMatchObject({
        additionalInfo: { errorCode: 'org_model_not_allowed' },
      });
      await expect(scoped.admits('tts-1', { orgModelBackend: ModelBackend.OpenAI })).resolves.toBe(true);
      expect(backend).toHaveBeenCalledExactlyOnceWith('future-tts');
      expect(m.orgFindById).toHaveBeenCalledExactlyOnceWith('org1');
    });

    it('refuses a model the given org does not allow, and admits it with no org', async () => {
      m.orgFindById.mockResolvedValue({ id: 'org1', modelPolicy: policy });
      const scoped = await createModelAdmission(user(), catalog, false, { organizationId: 'org1' });
      await expect(scoped.assert('gpt')).rejects.toMatchObject({
        statusCode: 403,
        additionalInfo: { errorCode: 'org_model_not_allowed' },
      });
      await expect(scoped.assert('claude')).resolves.toBeUndefined();
      await expect((await createModelAdmission(user(), catalog)).assert('gpt')).resolves.toBeUndefined();
    });

    it("admits the meter's model against a caller-supplied snapshot without loading the org", async () => {
      m.orgFindById.mockRejectedValue(new Error('precomputed policy must not be reloaded'));
      const meter = createCompletionMeter(user({ organizationId: 'org1' }), logger as never, 'scheduled', {
        orgModelPolicy: policy,
      });

      await expect(meter(catalog[0], [], 1000, catalog)).rejects.toMatchObject({
        statusCode: 403,
        additionalInfo: { errorCode: 'org_model_not_allowed' },
      });
      expect(m.orgFindById).not.toHaveBeenCalled();
    });

    it('does not apply the org policy to a platform-chosen model', async () => {
      m.orgFindById.mockResolvedValue({ id: 'org1', modelPolicy: policy });
      const system = await createModelAdmission(user(), catalog, true, { organizationId: 'org1' });
      await expect(system.assert('gpt')).resolves.toBeUndefined();
      expect(m.orgFindById).not.toHaveBeenCalled();
    });
  });

  describe('free-tier gate', () => {
    const gatedModel = { ...model, id: 'premium-model', type: 'text' } as unknown as ModelInfo;

    beforeEach(() => {
      m.loadFreeTierAllowedModels.mockResolvedValue(new Set(['free-model']));
      m.getUserEntitlements.mockResolvedValue(['base']);
    });

    it('refuses a model outside the allowlist to a user without a paid plan with model_requires_subscription', async () => {
      const error: unknown = await (
        await createModelAdmission(user(), [gatedModel])
      )
        .assert('premium-model')
        .catch((e: unknown) => e);

      expect(error).toMatchObject({ statusCode: 403, additionalInfo: { errorCode: 'model_requires_subscription' } });
    });

    it.each([
      ['a request without a key', () => createRequestCompletionMeter(req(), 'f'), true],
      ['a request with a key', () => createRequestCompletionMeter(req({ keyId: 'k1' }), 'f'), false],
      ['queued work', () => createCompletionMeter(user(), logger as never, 'f'), true],
      ['queued work of a key', () => createCompletionMeter(user(), logger as never, 'f', { apiKeyId: 'k1' }), false],
      [
        'queued work an API key asked for',
        () => createCompletionMeter(user(), logger as never, 'f', { viaApiKey: true }),
        false,
      ],
      [
        'record-only work an API key asked for',
        () =>
          createCompletionMeter(user(), logger as never, 'f', { viaApiKey: true, recordOnly: { dataLakeId: 'l1' } }),
        false,
      ],
      [
        'a platform-chosen model',
        () => createRequestCompletionMeter(req({ keyId: 'k1' }), 'f', { systemModel: true }),
        true,
      ],
    ])('meters %s under the chat rule', async (_label, meter, admitted) => {
      m.loadFreeTierAllowedModels.mockResolvedValue(
        Object.assign(new Set(['free-model']), { featureRules: { chat: { models: ['sonnet'], allowApiKey: false } } })
      );
      m.enforceCredits = false;
      const call = meter()(model, [], 10);

      if (admitted) await expect(call).resolves.toBeDefined();
      else await expect(call).rejects.toMatchObject({ additionalInfo: { errorCode: 'model_requires_subscription' } });
    });

    it.each([
      ['a browser session', undefined, true],
      ['an API key', { keyId: 'k1' }, false],
    ])('applies the API block list to a request from %s', async (_label, apiKeyInfo, admitted) => {
      m.loadFreeTierAllowedModels.mockResolvedValue(
        Object.assign(new Set([model.id]), { apiBlockedModels: [model.id] })
      );
      m.enforceCredits = false;
      const call = createRequestCompletionMeter(req(apiKeyInfo), 'f')(model, [], 10);

      if (admitted) await expect(call).resolves.toBeDefined();
      else {
        await expect(call).rejects.toMatchObject({
          additionalInfo: { reason: 'api_key_model_requires_subscription' },
        });
      }
    });

    it('admits a platform-chosen model without consulting the free-tier loader', async () => {
      const system = await createModelAdmission(user(), [gatedModel], true);

      await expect(system.assert('premium-model')).resolves.toBeUndefined();
      expect(m.loadFreeTierAllowedModels).not.toHaveBeenCalled();
    });

    it('consults paid standing for a queued key whose admin role is withheld', async () => {
      m.loadFreeTierAllowedModels.mockResolvedValue(
        Object.assign(new Set([model.id]), { featureRules: { chat: { allowApiKey: false } } })
      );
      m.enforceCredits = false;
      const principal = user({ isAdmin: true });
      const meter = createCompletionMeter(principal, logger as never, 'proactive messages', {
        viaApiKey: true,
        featureAdminRoleWithheld: true,
      });

      await expect(meter(model, [], 10)).rejects.toMatchObject({
        additionalInfo: { errorCode: 'model_requires_subscription', reason: 'api_key_requires_subscription' },
      });
      expect(m.findFreeze).not.toHaveBeenCalled();

      m.getUserEntitlements.mockResolvedValue([PAID_PLAN_ENTITLEMENT_KEY]);
      await expect(meter(model, [], 10)).resolves.toBeDefined();
      expect(m.findFreeze).toHaveBeenCalled();
      expect(principal).toMatchObject({ id: 'u1', isAdmin: true });
    });
  });
});

describe('assertOwnerCanAfford', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.enforceCredits = true;
  });

  it('refuses a user with no credits and admits one with credits', async () => {
    await expect(assertOwnerCanAfford({ id: 'u1', currentCredits: 0 } as never)).rejects.toMatchObject({
      statusCode: 422,
      additionalInfo: { errorCode: 'insufficient_credits' },
    });
    await expect(assertOwnerCanAfford({ id: 'u1', currentCredits: 5 } as never)).resolves.toBeUndefined();
  });

  it('checks the org pool, not the user, for an org seat', async () => {
    m.orgFindById.mockResolvedValue({ id: 'o1', currentCredits: 0, userDetails: [], users: [{ userId: 'u1' }] });
    await expect(
      assertOwnerCanAfford({ id: 'u1', organizationId: 'o1', currentCredits: 500 } as never)
    ).rejects.toMatchObject({ statusCode: 422 });
  });

  it('admits anyone when credits are not enforced', async () => {
    m.enforceCredits = false;
    await expect(assertOwnerCanAfford({ id: 'u1', currentCredits: 0 } as never)).resolves.toBeUndefined();
  });

  it('refuses a frozen owner with 403 spend_frozen ahead of the balance, credits on or off', async () => {
    m.enforceCredits = false;
    m.findFreeze.mockResolvedValueOnce({ scopeType: 'Organization', frozenAt: new Date('2026-11-01T00:00:00Z') });
    await expect(
      assertOwnerCanAfford({ id: 'u1', organizationId: 'o1', currentCredits: 500 } as never)
    ).rejects.toMatchObject({ statusCode: 403, additionalInfo: { errorCode: 'spend_frozen' } });
    expect(m.findFreeze).toHaveBeenCalledWith({ userId: 'u1', organizationId: 'o1' });
  });
});

describe('assertRequestCanAfford', () => {
  const seatHolder = { id: 'u1', organizationId: 'seat', currentCredits: 500 };
  const keyReq = (apiKeyInfo: unknown) => ({ user: seatHolder, apiKeyInfo, logger, headers: {} }) as never;

  beforeEach(() => {
    vi.clearAllMocks();
    m.enforceCredits = true;
    m.orgFindById.mockImplementation(async (id: string) =>
      id === 'seat'
        ? { id, currentCredits: 500, userDetails: [], users: [{ userId: 'u1' }] }
        : { id, currentCredits: 0, userDetails: [], users: [{ userId: 'u1' }] }
    );
  });

  it("gates an org-billed key's org, not the holder's funded seat", async () => {
    await expect(
      assertRequestCanAfford(keyReq({ billingOwnerType: CreditHolderType.Organization, organizationId: 'key-org' }))
    ).rejects.toMatchObject({ statusCode: 422 });
    expect(m.orgFindById).toHaveBeenCalledWith('key-org');
  });

  it("gates a user-billed key's user, not the holder's org seat", async () => {
    await expect(
      assertRequestCanAfford({
        user: { ...seatHolder, currentCredits: 0 },
        apiKeyInfo: { billingOwnerType: CreditHolderType.User },
        logger,
        headers: {},
      } as never)
    ).rejects.toMatchObject({ statusCode: 422 });
    expect(m.orgFindById).not.toHaveBeenCalled();
  });

  it("gates a JWT caller's org seat", async () => {
    m.orgFindById.mockResolvedValue({ id: 'seat', currentCredits: 0, userDetails: [], users: [{ userId: 'u1' }] });
    await expect(assertRequestCanAfford(keyReq(undefined))).rejects.toMatchObject({ statusCode: 422 });
    expect(m.orgFindById).toHaveBeenCalledWith('seat');
  });

  it('checks an org-billed key against its org, the key and its user', async () => {
    m.findFreeze.mockResolvedValueOnce({ scopeType: 'apiKey', frozenAt: new Date('2026-11-01T00:00:00Z') });
    await expect(
      assertRequestCanAfford(
        keyReq({ billingOwnerType: CreditHolderType.Organization, organizationId: 'key-org', keyId: 'k1' })
      )
    ).rejects.toMatchObject({ statusCode: 403, additionalInfo: { errorCode: 'spend_frozen', frozenScope: 'api_key' } });
    expect(m.findFreeze).toHaveBeenCalledWith({ userId: 'u1', organizationId: 'key-org', apiKeyId: 'k1' });
    expect(m.orgFindById).not.toHaveBeenCalled();
  });

  it('refuses an org-billed key whose holder has left the org with a 400, even when the org is funded', async () => {
    m.orgFindById.mockResolvedValue({ id: 'key-org', currentCredits: 500, userDetails: [], users: [] });
    await expect(
      assertRequestCanAfford(keyReq({ billingOwnerType: CreditHolderType.Organization, organizationId: 'key-org' }))
    ).rejects.toMatchObject({ statusCode: 400 });
  });
});

describe('one payer for every step of a web call', () => {
  const policy = { allowedProviders: null, allowedModels: ['claude'], allowedTools: null };
  const seatHolder = (over: Record<string, unknown> = {}) => user({ organizationId: 'seat', ...over });
  const selecting = (account: string | undefined, over?: Record<string, unknown>) =>
    ({ user: seatHolder(over), logger, headers: account ? { 'x-billing-account': account } : {} }) as never;

  beforeEach(() => {
    vi.clearAllMocks();
    m.findMembershipOrgIds.mockResolvedValue(['o1', 'org1', 'seat']);
    m.enforceCredits = true;
    m.recordUsageEvent.mockReset().mockResolvedValue(undefined);
    m.findBySettingName.mockResolvedValue(null);
    m.getUserEntitlements.mockResolvedValue([]);
    m.userFindById.mockResolvedValue({ id: 'u1', isAdmin: false, currentCredits: 500 });
    m.userIncrement.mockResolvedValue({ currentCredits: 500 });
    m.orgIncrement.mockResolvedValue({ currentCredits: 500 });
    m.orgFindById.mockImplementation(async (id: string) => ({
      id,
      currentCredits: 0,
      userDetails: [],
      users: [{ userId: 'u1' }],
      modelPolicy: policy,
    }));
  });

  it('admits, freeze-checks, holds, settles and records against personal credits when Personal is selected', async () => {
    const meter = createRequestCompletionMeter(selecting('personal'), 'help chat');
    const metered = await meter(model, [], 1000, [model]);
    await metered.settle({ inputTokens: 1000, outputTokens: 1000 });

    expect(m.orgFindById).not.toHaveBeenCalled();
    expect(m.orgIncrement).not.toHaveBeenCalled();
    for (const [subject] of m.findFreeze.mock.calls) {
      expect((subject as { organizationId?: string | null }).organizationId ?? null).toBeNull();
    }
    expect(m.recordUsageEvent).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ ownerId: 'u1', ownerType: CreditHolderType.User })
    );
  });

  it('applies the home org policy to the same call when nothing is selected', async () => {
    const meter = createRequestCompletionMeter(selecting(undefined), 'help chat');
    await expect(meter(model, [], 1000, [model])).rejects.toMatchObject({
      additionalInfo: { errorCode: 'org_model_not_allowed' },
    });
  });

  it('bills the org for a platform-chosen model without applying its model policy', async () => {
    const meter = createRequestCompletionMeter(selecting(undefined), 'rapid reply', { systemModel: true });
    const metered = await meter(model, [], 1000, [model]);
    await metered.settle({ inputTokens: 1000, outputTokens: 1000 });
    expect(m.recordUsageEvent).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ ownerId: 'seat', ownerType: CreditHolderType.Organization })
    );
  });

  it('checks affordability against the selected account', async () => {
    await expect(assertRequestCanAfford(selecting('personal', { currentCredits: 5 }))).resolves.toBeUndefined();
    await expect(assertRequestCanAfford(selecting(undefined, { currentCredits: 5 }))).rejects.toMatchObject({
      statusCode: 422,
    });
  });

  it('checks queued work against the account it was started with, not the org seat', async () => {
    const owner = seatHolder({ currentCredits: 5 });
    await expect(assertOwnerCanAfford(owner, null)).resolves.toBeUndefined();
    expect(m.orgFindById).not.toHaveBeenCalled();
    await expect(assertOwnerCanAfford(owner, 'other')).rejects.toMatchObject({ statusCode: 422 });
    expect(m.orgFindById).toHaveBeenCalledExactlyOnceWith('other');
  });

  it.each([
    ['chosen-org', ['chosen-org', 'chosen-org']],
    [null, ['u1', 'u1']],
    [undefined, ['seat', 'new-seat']],
  ] as const)('records each wake against the account for stored payer %s', async (billingOrganizationId, ownerIds) => {
    const store = {
      loadCharter: async () => ({ identity: { ownerUserId: 'u1' }, billingOrganizationId }),
    } as unknown as DeepAgentStore;
    m.findMembershipOrgIds.mockResolvedValue(['chosen-org', 'seat', 'new-seat']);
    m.orgFindById.mockImplementation(async (id: string) => ({ id, currentCredits: 500, userDetails: [] }));

    for (const organizationId of ['seat', 'new-seat']) {
      m.userFindById.mockResolvedValue(user({ organizationId, currentCredits: 500 }));
      const meter = await missionWakeMeter(store, 'mission', logger as never);
      const entry = await meter(model, [], 1000, [model]);
      await entry.settle({ inputTokens: 1000, outputTokens: 1000 });
    }

    const ownerType = billingOrganizationId === null ? CreditHolderType.User : CreditHolderType.Organization;
    expect(m.recordUsageEvent).toHaveBeenCalledTimes(2);
    for (const [index, ownerId] of ownerIds.entries()) {
      expect(m.recordUsageEvent).toHaveBeenNthCalledWith(
        index + 1,
        expect.objectContaining({ userId: 'u1', ownerId, ownerType })
      );
      expect(m.deductCredits).toHaveBeenNthCalledWith(
        index + 1,
        expect.objectContaining({
          user: expect.objectContaining({ id: 'u1' }),
          organization: billingOrganizationId === null ? null : expect.objectContaining({ id: ownerId }),
        }),
        expect.anything(),
        expect.objectContaining({ skipBalanceUpdate: true })
      );
    }
  });

  it('picks a substitute model under the selected account, not the home org policy', async () => {
    const [premium, cheap] = ['premium', 'cheap'].map(id => ({ id, type: 'text' }) as ModelInfo);
    vi.mocked(loadShadowTierSettings).mockResolvedValue({ allowlist: ['cheap'], dailyTokenCap: 20000 } as never);
    const throttled = { throttle: { tier: 'shadow' } };
    await expect(resolveShadowSubstitute(selecting('personal', throttled), premium, [premium, cheap])).resolves.toBe(
      cheap
    );
    expect(m.orgFindById).not.toHaveBeenCalled();
  });
});

describe('direct completion ceilings', () => {
  it('includes the initial tool schemas in the held input budget', () => {
    const tools = [
      {
        toolFn: async () => '',
        toolSchema: {
          name: 'lookup',
          description: 'x'.repeat(250),
          parameters: { type: 'object' as const, properties: {} },
        },
      },
    ];
    const messages = [{ role: 'user' as const, content: 'Explain this' }];
    const schemaTokens = Math.ceil(JSON.stringify(tools[0].toolSchema).length / 2.5);

    expect(completionRequestCeilingUsd(model, messages, 1000, tools)).toBeCloseTo(
      completionRequestCeilingUsd(model, messages, 1000) + getTextModelCost(model, schemaTokens, 0)
    );
  });

  const messages = [{ role: 'user' as const, content: 'Explain this' }];

  it.each([1000, 4000, 4096])('reserves Gemini thinking headroom for a %i-token direct call', maxTokens => {
    const thinkingModel = { ...model, backend: 'gemini', can_think: true, max_tokens: 65536 } as ModelInfo;

    expect(completionRequestCeilingUsd(thinkingModel, messages, maxTokens)).toBe(
      completionCeilingUsd(thinkingModel, messages, maxTokens + 16000)
    );
  });

  it('clamps thinking headroom to the declared Gemini output limit', () => {
    const thinkingModel = { ...model, backend: 'gemini', can_think: true, max_tokens: 16384 } as ModelInfo;

    expect(completionRequestCeilingUsd(thinkingModel, messages, 4000)).toBe(
      completionCeilingUsd(thinkingModel, messages, 16384)
    );
  });

  it.each(['gemini', 'openai', 'anthropic'])('preserves non-thinking %s call ceilings', backend => {
    const plainModel = { ...model, backend } as ModelInfo;

    expect(completionRequestCeilingUsd(plainModel, messages, 4000)).toBe(
      completionCeilingUsd(plainModel, messages, 4000)
    );
  });
});
