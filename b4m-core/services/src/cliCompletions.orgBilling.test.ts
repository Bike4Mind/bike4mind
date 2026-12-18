import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BadRequestError, CreditHolderType, ForbiddenError, ORG_MODEL_NOT_ALLOWED_ERROR_CODE } from '@bike4mind/common';

// Isolate the billing routing: stub the LLM layer, settings, and credit math so
// the test asserts *which pool* is reserved/settled, not token accounting.
// The free-tier gate reads settings these fixtures do not model; llm/modelAdmission.test.ts covers it.
// Pricing is stubbed flat in this file, so the per-round credit cap cannot be priced here; it is held
// open, and cliCompletions.creditCap.test.ts covers it on real pricing.
vi.mock('./completionCreditBudget', async importOriginal => ({
  ...(await importOriginal<typeof import('./completionCreditBudget')>()),
  affordableRoundBudget: () => ({ affordable: true, outputTokens: Number.MAX_SAFE_INTEGER }),
}));
vi.mock('./llm/modelAdmission', async importOriginal => ({
  ...(await importOriginal<typeof import('./llm/modelAdmission')>()),
  loadFreeTierAllowedModels: async () => undefined,
}));

vi.mock('./apiKeyService', () => ({ getEffectiveLLMApiKeys: vi.fn().mockResolvedValue({}) }));
// Keep the real pure cap helpers (isMemberCreditCapExceeded etc.); only stub the write.
vi.mock('./creditService', async importOriginal => ({
  ...(await importOriginal<typeof import('./creditService')>()),
  subtractCredits: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@bike4mind/llm-adapters/resolveDeprecatedModel', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/llm-adapters/resolveDeprecatedModel')>()),
  resolveSuccessorChain: (id: string) => id,
}));
vi.mock('@bike4mind/llm-adapters', () => ({
  buildApiKeyTable: (keys: object) => keys,
  reasonsWithinOutputBudget: vi.fn(() => false),
  isAdaptiveThinkingByDefault: vi.fn(() => false),
  // See cliCompletions.maxTokens.test.ts for coverage against the real implementation.
  resolveOutputMaxTokens: vi.fn(
    ({ requested, fallback }: { requested?: number; fallback: number }) => requested ?? fallback
  ),
  getAvailableModels: vi.fn().mockResolvedValue([
    {
      id: 'test-model',
      type: 'text',
      backend: 'anthropic',
      pricing: { 200_000: { input: 1 / 1_000_000, output: 1 / 1_000_000 } },
    },
  ]),
  getLlmByModel: vi.fn(() => ({
    currentModel: '',
    complete: vi.fn(async (_model, _messages, _options, onChunk) => {
      await onChunk([''], { inputTokens: 100, outputTokens: 50 });
    }),
  })),
}));
vi.mock('@bike4mind/utils', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/utils')>()),
  usdToCredits: vi.fn(() => 10),
  usdToCreditsStochastic: vi.fn(() => 10),
  getSettingsMap: vi.fn().mockResolvedValue({}),
  getSettingsValue: vi.fn(() => true), // enforceCredits = true
  getSettingsByNames: vi.fn(),
}));
vi.mock('@bike4mind/common', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/common')>()),
  getTextModelCost: vi.fn(() => 0.001),
}));

import { executeCompletion, type CompletionCreditHolds } from './cliCompletions';
import { subtractCredits } from './creditService';

const mockSubtractCredits = vi.mocked(subtractCredits);

/**
 * executeCompletion re-verifies org membership at USE time, so every org fixture that expects to
 * bill the org must carry the acting user on its roster. Built here rather than inline so a new
 * case cannot forget the row and silently assert against the fail-closed path instead.
 */
function buildOrg(overrides: Record<string, unknown> = {}) {
  return {
    id: 'org1',
    currentCredits: 500,
    maxCreditsPerMember: null,
    userDetails: [],
    users: [{ userId: 'user1' }],
    ...overrides,
  };
}

function buildDb(overrides: { org?: any } = {}) {
  const org = overrides.org ?? buildOrg();
  const users = {
    incrementCredits: vi.fn().mockResolvedValue({ id: 'user1', currentCredits: 100 }),
    findById: vi.fn().mockResolvedValue({ id: 'user1', currentCredits: 100 }),
  };
  const organizations = {
    findById: vi.fn().mockResolvedValue(org),
    incrementCredits: vi.fn().mockResolvedValue({ ...org, currentCredits: org.currentCredits - 10 }),
    ensureUserDetails: vi.fn().mockResolvedValue(undefined),
    updateUserDetails: vi.fn().mockResolvedValue(undefined),
  };
  const usageEvents = { record: vi.fn().mockResolvedValue(undefined) };
  return {
    db: {
      adminSettings: {} as any,
      apiKeys: {} as any,
      creditTransactions: {} as any,
      users: users as any,
      usageEvents: usageEvents as any,
      spendFreezes: { findActiveForSubject: vi.fn().mockResolvedValue(null) },
      organizations: organizations as any,
    },
    users,
    organizations,
    usageEvents,
  };
}

const baseParams = {
  userId: 'user1',
  model: 'test-model',
  messages: [{ role: 'user' as const, content: 'hi' }],
  apiKeyInfo: { keyId: 'k1', keyName: 'CI key' },
  onChunk: vi.fn().mockResolvedValue(undefined),
};

describe('executeCompletion - org billing routing', () => {
  beforeEach(() => vi.clearAllMocks());

  it('reserves from and settles to the organization when billingOrganizationId is set', async () => {
    const { db, users, organizations, usageEvents } = buildDb();

    await executeCompletion({ ...baseParams, db, billingOrganizationId: 'org1' });

    // Reservation + adjustment go to the org pool, never the user's.
    expect(organizations.incrementCredits).toHaveBeenCalledWith('org1', -10);
    expect(users.incrementCredits).not.toHaveBeenCalled();

    // Per-member usage recorded against the acting user.
    expect(organizations.updateUserDetails).toHaveBeenCalledWith(
      'org1',
      'user1',
      expect.objectContaining({ creditsDelta: 10 })
    );

    // Ledger transaction owned by the org, tagged with the key.
    expect(mockSubtractCredits).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'completion_api_usage',
        ownerId: 'org1',
        ownerType: CreditHolderType.Organization,
        apiKeyId: 'k1',
      }),
      expect.anything()
    );

    // Usage event owned by the org, actor preserved.
    expect(usageEvents.record).toHaveBeenCalledWith(
      expect.objectContaining({ ownerId: 'org1', ownerType: CreditHolderType.Organization, userId: 'user1' })
    );
  });

  it('bills the user (not any org) when no billingOrganizationId is set', async () => {
    const { db, users, organizations } = buildDb();

    await executeCompletion({ ...baseParams, db });

    expect(users.incrementCredits).toHaveBeenCalledWith('user1', -10);
    expect(organizations.incrementCredits).not.toHaveBeenCalled();
    expect(organizations.updateUserDetails).not.toHaveBeenCalled();
    expect(mockSubtractCredits).toHaveBeenCalledWith(
      expect.objectContaining({ ownerId: 'user1', ownerType: CreditHolderType.User }),
      expect.anything()
    );
  });

  it('skips BOTH member tracking and the ledger row if the settlement holder fetch returns null', async () => {
    // Regression guard: updateUserDetails must not advance usedCredits without a
    // matching ledger transaction. Org loads fine at the top, then the settlement
    // re-fetch (creditDifference === 0 branch) comes back null.
    const { db, organizations, usageEvents } = buildDb();
    const org = buildOrg();
    organizations.findById.mockReset();
    organizations.findById.mockResolvedValueOnce(org).mockResolvedValue(null);

    await executeCompletion({ ...baseParams, db, billingOrganizationId: 'org1' });

    // Balance already moved atomically at reservation; but with no holder to
    // anchor the transaction, neither the member tracking nor the ledger write fire.
    expect(organizations.updateUserDetails).not.toHaveBeenCalled();
    expect(mockSubtractCredits).not.toHaveBeenCalled();
    expect(usageEvents.record).not.toHaveBeenCalled();
  });

  it('self-heals a missing userDetails row before recording org-billed usage', async () => {
    // Org snapshot carries no row for the acting member (added before grant-point seeding existed).
    // The positional $inc in updateUserDetails cannot create it, so without this self-heal their
    // usage would never track and maxCreditsPerMember would never trip. Guards the deleteable
    // `if (!member)` block in cliCompletions.
    const { db, organizations } = buildDb();
    db.users.findById = vi
      .fn()
      .mockResolvedValue({ id: 'user1', email: 'u1@example.com', username: 'u1', name: 'User One' });

    await executeCompletion({ ...baseParams, db, billingOrganizationId: 'org1' });

    expect(organizations.ensureUserDetails).toHaveBeenCalledWith('org1', {
      id: 'user1',
      email: 'u1@example.com',
      name: 'User One',
    });
    expect(organizations.updateUserDetails).toHaveBeenCalledWith(
      'org1',
      'user1',
      expect.objectContaining({ creditsDelta: 10 })
    );
  });

  it('does not self-heal when the member already has a userDetails row', async () => {
    const { db, organizations } = buildDb({ org: buildOrg({ userDetails: [{ id: 'user1', usedCredits: 0 }] }) });

    await executeCompletion({ ...baseParams, db, billingOrganizationId: 'org1' });

    expect(organizations.ensureUserDetails).not.toHaveBeenCalled();
    expect(organizations.updateUserDetails).toHaveBeenCalledWith(
      'org1',
      'user1',
      expect.objectContaining({ creditsDelta: 10 })
    );
  });

  it('rejects when the org member credit cap would be exceeded', async () => {
    const { db } = buildDb({
      org: buildOrg({ maxCreditsPerMember: 5, userDetails: [{ id: 'user1', usedCredits: 0 }] }),
    });

    await expect(executeCompletion({ ...baseParams, db, billingOrganizationId: 'org1' })).rejects.toThrow(
      /member credit limit/i
    );
  });
  it('fails closed without reserving when the acting user has left the billing organization', async () => {
    // The billing target is stamped on the API key at mint time; a key whose holder was since
    // removed must stop drawing on that org's pool rather than fall back to personal billing.
    const { db, users, organizations } = buildDb({ org: buildOrg({ users: [{ userId: 'someone-else' }] }) });

    const rejection = executeCompletion({ ...baseParams, db, billingOrganizationId: 'org1' });
    await expect(rejection).rejects.toThrow(/no longer a member of/i);
    await expect(rejection).rejects.toBeInstanceOf(BadRequestError);

    // Nothing was reserved from either pool - the refusal precedes the credit hold.
    expect(organizations.incrementCredits).not.toHaveBeenCalled();
    expect(users.incrementCredits).not.toHaveBeenCalled();
    expect(mockSubtractCredits).not.toHaveBeenCalled();
  });

  it('refuses a model the billing organization does not allow, before reserving', async () => {
    const modelPolicy = { allowedProviders: null, allowedModels: ['other-model'], allowedTools: null };
    const { db, users, organizations } = buildDb({ org: buildOrg({ modelPolicy }) });

    const err = await executeCompletion({ ...baseParams, db, billingOrganizationId: 'org1' }).catch(e => e);
    expect(err).toBeInstanceOf(ForbiddenError);
    expect(err.additionalInfo?.errorCode).toBe(ORG_MODEL_NOT_ALLOWED_ERROR_CODE);
    expect(organizations.incrementCredits).not.toHaveBeenCalled();
    expect(users.incrementCredits).not.toHaveBeenCalled();
  });

  it('runs a model the billing organization allows, and ignores org policy for personal billing', async () => {
    const modelPolicy = { allowedProviders: null, allowedModels: ['test-model'], allowedTools: null };
    const allowed = buildDb({ org: buildOrg({ modelPolicy }) });
    await executeCompletion({ ...baseParams, db: allowed.db, billingOrganizationId: 'org1' });
    expect(allowed.organizations.incrementCredits).toHaveBeenCalledWith('org1', -10);

    const blocked = { allowedProviders: null, allowedModels: ['other-model'], allowedTools: null };
    const personal = buildDb({ org: buildOrg({ modelPolicy: blocked }) });
    await executeCompletion({ ...baseParams, db: personal.db });
    expect(personal.users.incrementCredits).toHaveBeenCalledWith('user1', -10);
  });

  it('applies a governing org policy to a personally billed turn, and lets the billing org win', async () => {
    const blocked = { allowedProviders: null, allowedModels: ['other-model'], allowedTools: null };
    const governed = buildDb();
    const err = await executeCompletion({ ...baseParams, db: governed.db, governingOrgModelPolicy: blocked }).catch(
      e => e
    );
    expect(err.additionalInfo?.errorCode).toBe(ORG_MODEL_NOT_ALLOWED_ERROR_CODE);
    expect(governed.users.incrementCredits).not.toHaveBeenCalled();

    const allows = { allowedProviders: null, allowedModels: ['test-model'], allowedTools: null };
    const billed = buildDb({ org: buildOrg({ modelPolicy: allows }) });
    await executeCompletion({
      ...baseParams,
      db: billed.db,
      billingOrganizationId: 'org1',
      governingOrgModelPolicy: blocked,
    });
    expect(billed.organizations.incrementCredits).toHaveBeenCalledWith('org1', -10);
  });

  it('bills the org for a platform admin, who is on no org roster', async () => {
    // The mint route lets a platform admin create an org-billed key for a customer org, so a
    // roster-only gate would break that key on its very first call, not just after someone left.
    const { db, organizations } = buildDb({ org: buildOrg({ users: [{ userId: 'someone-else' }] }) });
    db.users.findById = vi.fn().mockResolvedValue({ id: 'user1', currentCredits: 100, isAdmin: true });

    await executeCompletion({ ...baseParams, db, billingOrganizationId: 'org1' });

    expect(organizations.incrementCredits).toHaveBeenCalledWith('org1', -10);
  });

  it("admits the org's own service account without a roster row and seeds no member row", async () => {
    const { db, organizations } = buildDb({ org: buildOrg({ users: [{ userId: 'someone-else' }] }) });
    db.users.findById = vi
      .fn()
      .mockResolvedValue({ id: 'user1', currentCredits: 100, isSystem: true, serviceAccountOrganizationId: 'org1' });

    await executeCompletion({ ...baseParams, db, billingOrganizationId: 'org1' });

    expect(organizations.incrementCredits).toHaveBeenCalledWith('org1', -10);
    expect(organizations.ensureUserDetails).not.toHaveBeenCalled();
  });

  it("still refuses another org's service account that is on no roster", async () => {
    const { db, organizations } = buildDb({ org: buildOrg({ users: [{ userId: 'someone-else' }] }) });
    db.users.findById = vi
      .fn()
      .mockResolvedValue({ id: 'user1', currentCredits: 100, isSystem: true, serviceAccountOrganizationId: 'org2' });

    await expect(executeCompletion({ ...baseParams, db, billingOrganizationId: 'org1' })).rejects.toThrow(
      /no longer a member of/i
    );
    expect(organizations.incrementCredits).not.toHaveBeenCalled();
  });

  it('bills the org for its billing owner, who holds no users[] row', async () => {
    // Ownership never writes a roster row, so a roster-only check would 403 the principal most
    // entitled to spend the pool.
    const { db, organizations } = buildDb({ org: buildOrg({ userId: 'user1', users: [] }) });

    await executeCompletion({ ...baseParams, db, billingOrganizationId: 'org1' });

    expect(organizations.incrementCredits).toHaveBeenCalledWith('org1', -10);
  });
});

describe('executeCompletion durable credit lifecycle', () => {
  beforeEach(() => vi.clearAllMocks());

  function lifecycle() {
    return {
      reserve: vi.fn<CompletionCreditHolds['reserve']>(async (_hold, debit) => {
        await debit();
      }),
      refund: vi.fn<CompletionCreditHolds['refund']>(async refund => {
        await refund();
        return true;
      }),
      settle: vi.fn<CompletionCreditHolds['settle']>(async (_credits, settle) => {
        await settle();
        return true;
      }),
    };
  }

  it.each([undefined, 'org1'])(
    'persists the paying owner and settles through the transaction boundary (%s)',
    async billingOrganizationId => {
      const { db, usageEvents } = buildDb();
      const creditHolds = lifecycle();
      await executeCompletion({ ...baseParams, db, billingOrganizationId, creditHolds });
      expect(creditHolds.reserve).toHaveBeenCalledWith(
        expect.objectContaining({
          ownerId: billingOrganizationId ?? 'user1',
          ownerType: billingOrganizationId ? CreditHolderType.Organization : CreditHolderType.User,
          userId: 'user1',
          reservedCredits: 10,
        }),
        expect.any(Function),
        undefined
      );
      expect(creditHolds.settle).toHaveBeenCalledWith(10, expect.any(Function));
      expect(mockSubtractCredits).toHaveBeenCalledTimes(1);
      expect(usageEvents.record).toHaveBeenCalledTimes(1);
    }
  );

  it('refunds through the durable boundary when a provider cannot start', async () => {
    const { db } = buildDb();
    const creditHolds = lifecycle();
    await expect(
      executeCompletion({
        ...baseParams,
        db,
        creditHolds,
        onReady: () => {
          throw new Error('provider unavailable');
        },
      })
    ).rejects.toThrow('provider unavailable');
    expect(creditHolds.refund).toHaveBeenCalledTimes(1);
    expect(creditHolds.settle).not.toHaveBeenCalled();
  });

  it('does not write a ledger or charged usage after the hold was swept', async () => {
    const { db, usageEvents } = buildDb();
    const creditHolds = lifecycle();
    creditHolds.settle.mockResolvedValue(false);
    await executeCompletion({ ...baseParams, db, creditHolds });
    expect(mockSubtractCredits).not.toHaveBeenCalled();
    expect(usageEvents.record).not.toHaveBeenCalled();
  });

  it('lets a ledger error escape the settlement callback so the durable adapter can roll back', async () => {
    const { db } = buildDb();
    const creditHolds = lifecycle();
    mockSubtractCredits.mockRejectedValueOnce(new Error('ledger unavailable'));
    await executeCompletion({ ...baseParams, db, creditHolds });
    await expect(creditHolds.settle.mock.results[0]?.value).rejects.toThrow('ledger unavailable');
  });
  it('meters provider work with zero charged credits when durable settlement was swept', async () => {
    const { db, usageEvents } = buildDb();
    const creditHolds = lifecycle();
    creditHolds.settle.mockResolvedValue(false);
    await executeCompletion({ ...baseParams, db, creditHolds, alwaysRecordUsage: true });
    expect(usageEvents.record).toHaveBeenCalledWith(expect.objectContaining({ creditsCharged: 0 }));
    expect(mockSubtractCredits).not.toHaveBeenCalled();
  });
});
