/**
 * Unit tests for the shared semantic-search core. The SPA route's suite
 * (pages/api/data-lakes/__tests__/semantic-search.test.ts) covers billing, model binding and the
 * audit event through this module; these pin what only the public door relies on: the scope and
 * the `restrictToDataLake` opt-in reach the search call untouched, and each refusal is an outcome.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Logger } from '@bike4mind/observability';
import type { Request } from 'express';
import { BadRequestError, CreditHolderType, getQuestErrorCode, monthlySpendPeriod } from '@bike4mind/common';

const {
  mockSemanticSearch,
  mockGetEffectiveLLMApiKeys,
  mockUserFindById,
  mockOrgFindById,
  mockFindAccessibleById,
  mockFindMembershipOrgIds,
  mockBillingEnabled,
  mockRecordOperationalUsage,
  mockIsCurrentOrgMember,
  mockFindActiveFreeze,
  mockKeySpend,
} = vi.hoisted(() => ({
  mockSemanticSearch: vi.fn(),
  mockGetEffectiveLLMApiKeys: vi.fn(),
  mockUserFindById: vi.fn(),
  mockOrgFindById: vi.fn(),
  mockFindAccessibleById: vi.fn(),
  mockFindMembershipOrgIds: vi.fn(),
  mockBillingEnabled: vi.fn(),
  mockRecordOperationalUsage: vi.fn(),
  mockIsCurrentOrgMember: vi.fn(),
  mockFindActiveFreeze: vi.fn(),
  mockKeySpend: {
    userApiKeys: { findSpendState: vi.fn(), incrementSpend: vi.fn() },
    oauthGrants: {
      findSpendState: vi.fn(),
      findSpendStateById: vi.fn(),
      incrementMonthlySpend: vi.fn(),
      incrementMonthlySpendById: vi.fn(),
    },
  },
}));
vi.mock('@bike4mind/server-utils/billing/keySpendMeter', () => ({ keySpendMeterDb: mockKeySpend }));

vi.mock('@bike4mind/database/models/infra/ops/AdminSettingsModel', async importOriginal => {
  const root = await import('@bike4mind/database');
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    adminSettingsRepository: root.adminSettingsRepository,
  };
});
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', async () => ({
  organizationRepository: (await import('@bike4mind/database')).organizationRepository,
}));
vi.mock('@bike4mind/database', () => ({
  fabFileRepository: {},
  fabFileChunkRepository: {},
  apiKeyRepository: {},
  adminSettingsRepository: { getSettingsValue: async () => undefined },
  creditTransactionRepository: {},
  organizationRepository: {
    findById: mockOrgFindById,
    findMembershipOrgIds: mockFindMembershipOrgIds,
    shareable: { findAccessibleById: mockFindAccessibleById },
  },
  usageEventRepository: {},
  userRepository: { findById: mockUserFindById },
  lakeAccessEventRepository: {},
  scopedSettingsRepository: {},
  spendFreezeRepository: { findActiveForSubject: mockFindActiveFreeze },
}));
vi.mock('@bike4mind/services', () => ({
  apiKeyService: { getEffectiveLLMApiKeys: mockGetEffectiveLLMApiKeys },
  scopedSettingsService: { scopeForCaller: () => ({ userId: 'u1' }) },
  memoizeOperationalBillingCheck: (db: unknown, logger: unknown) => (holder?: unknown) =>
    mockBillingEnabled(db, logger, holder),
  recordOperationalUsage: mockRecordOperationalUsage,
  creditService: { isMemberCreditCapExceeded: () => false },
  dataLakeService: {
    semanticDataLakeSearch: mockSemanticSearch,
    resolveSearchBudgets: async () => ({ maxFiles: 10, maxChunks: 100 }),
    lakeMembershipsFrom: () => [],
    warnIfManyLakeMemberships: () => undefined,
    attributeAccessedLakeIds: () => [],
    recordLakeAccessEvent: vi.fn(),
    openSearchChunkAdapter: undefined,
  },
}));
vi.mock('@bike4mind/services/organizationService/orgAuthority', () => ({ isCurrentOrgMember: mockIsCurrentOrgMember }));
const mockCreateTokenizer = vi.hoisted(() => vi.fn(() => ({ countTokens: async () => 3 })));
vi.mock('@bike4mind/utils', () => ({
  createTokenizer: mockCreateTokenizer,
  getSettingsByNames: vi.fn(),
  normalizeId: (value: unknown) => (value == null ? undefined : String(value)),
}));
vi.mock('@bike4mind/db-core', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/db-core')>()),
  selfHostOpenSearchEnabled: () => false,
}));
const activePlanResolver = vi.hoisted(() => ({ hasActivePlan: vi.fn() }));
vi.mock('@bike4mind/server-utils/entitlements/activeSubscriptions', () => ({ activePlanResolver }));
vi.mock('@bike4mind/server-utils/dataLakes/requestMembership', () => ({
  getRequestMembershipOrgIds: () => mockFindMembershipOrgIds(),
}));
vi.mock('@bike4mind/server-utils/dataLakes/resolveAuditPrincipal', () => ({ resolveAuditPrincipal: () => ({}) }));

import {
  runLakeSemanticSearch,
  resetSharedTokenizerForTests,
  type LakeSemanticSearchInput,
} from './runLakeSemanticSearch';

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
const req = { user: { id: 'u1', groups: [] }, headers: {}, logger } as unknown as Request;

const SCOPE = {
  dataLakeTags: ['datalake:target'],
  dataLakeTagPrefixes: [],
  scopedTagPrefixes: ['target:'],
  lakes: [],
} as unknown as LakeSemanticSearchInput['scope'];

const input = (overrides: Partial<LakeSemanticSearchInput> = {}): LakeSemanticSearchInput => ({
  query: 'refund policy',
  topK: 5,
  minScore: 0,
  tags: [],
  embeddingModel: 'text-embedding-3-small',
  embeddingModelExplicit: false,
  scope: SCOPE,
  isAborted: () => false,
  surface: 'data-lake-semantic-search',
  ...overrides,
});

const SEARCH = { results: [], alternateModelsEmbedded: [] };

beforeEach(() => {
  vi.clearAllMocks();
  resetSharedTokenizerForTests();
  mockGetEffectiveLLMApiKeys.mockResolvedValue({ openai: 'sk-test' });
  mockSemanticSearch.mockResolvedValue(SEARCH);
  mockUserFindById.mockResolvedValue(null);
  mockOrgFindById.mockResolvedValue(null);
  mockFindAccessibleById.mockResolvedValue(null);
  mockFindMembershipOrgIds.mockResolvedValue([]);
  mockBillingEnabled.mockResolvedValue(false);
  mockIsCurrentOrgMember.mockReturnValue(true);
  mockFindActiveFreeze.mockResolvedValue(null);
  mockKeySpend.userApiKeys.findSpendState.mockResolvedValue(null);
  mockKeySpend.oauthGrants.findSpendState.mockResolvedValue(null);
});

describe('runLakeSemanticSearch', () => {
  it('builds the shared tokenizer with a neutral logger, not the request logger it would pin', async () => {
    await runLakeSemanticSearch(req, input());
    expect(mockCreateTokenizer).toHaveBeenCalledOnce();
    expect(mockCreateTokenizer.mock.calls[0][0]).toEqual({ logger: expect.any(Logger) });
  });

  it('hands the scope to the search and sets restrictToDataLake only when asked', async () => {
    await expect(runLakeSemanticSearch(req, input({ restrictToDataLake: true }))).resolves.toEqual({
      kind: 'ok',
      search: SEARCH,
    });
    expect(mockSemanticSearch.mock.calls[0][0]).toMatchObject({
      dataLakeTags: ['datalake:target'],
      restrictToDataLake: true,
      topK: 5,
    });

    await runLakeSemanticSearch(req, input());
    expect(mockSemanticSearch.mock.calls[1][0]).not.toHaveProperty('restrictToDataLake');
  });

  it('returns empty without embedding when the scope holds no lake', async () => {
    const outcome = await runLakeSemanticSearch(req, input({ scope: { ...SCOPE, dataLakeTags: [] } }));
    expect(outcome).toMatchObject({ kind: 'empty', embeddingModel: 'text-embedding-3-small' });
    expect(mockSemanticSearch).not.toHaveBeenCalled();
  });

  it('returns provider_not_configured for a named model with no credential', async () => {
    mockGetEffectiveLLMApiKeys.mockResolvedValue({});
    const outcome = await runLakeSemanticSearch(req, input({ embeddingModelExplicit: true }));
    expect(outcome).toEqual({ kind: 'provider_not_configured', message: expect.stringContaining('not configured') });
    expect(mockSemanticSearch).not.toHaveBeenCalled();
  });

  it('stops before searching once the caller has gone', async () => {
    await expect(runLakeSemanticSearch(req, input({ isAborted: () => true }))).resolves.toEqual({ kind: 'aborted' });
    expect(mockSemanticSearch).not.toHaveBeenCalled();
  });
});

describe('runLakeSemanticSearch billing owner and source', () => {
  const SEAT_ORG = { id: 'seat-org', currentCredits: 1000 };
  const KEY_ORG = { id: 'key-org', currentCredits: 1000 };
  const USER = { id: 'u1', organizationId: 'seat-org', currentCredits: 1000, isAdmin: false };

  const apiKeyReq = (apiKeyInfo: Record<string, unknown>, headers: Record<string, string> = {}) =>
    ({ user: { id: 'u1', groups: [], organizationId: 'seat-org' }, apiKeyInfo, headers, logger }) as unknown as Request;
  const jwtReq = {
    user: { id: 'u1', groups: [], organizationId: 'seat-org' },
    headers: {},
    logger,
  } as unknown as Request;
  const recorded = () => mockRecordOperationalUsage.mock.calls[0][0];

  beforeEach(() => {
    mockUserFindById.mockResolvedValue(USER);
    mockOrgFindById.mockImplementation(async (id: string) => (id === 'seat-org' ? SEAT_ORG : KEY_ORG));
    mockFindMembershipOrgIds.mockResolvedValue(['seat-org']);
  });

  describe('monthly key spend cap', () => {
    const keyReq = apiKeyReq({ keyId: 'key-1', billingOwnerType: CreditHolderType.User });
    const keyState = (monthlySpendCap: number | undefined, spent: number) => ({
      name: 'search key',
      userId: 'u1',
      monthlySpendCap,
      monthSpend: { period: monthlySpendPeriod(new Date()), credits: spent },
    });

    it('refuses a key at its cap with spend_cap_exceeded before embedding anything', async () => {
      mockKeySpend.userApiKeys.findSpendState.mockResolvedValue(keyState(200, 200));

      const error = await runLakeSemanticSearch(keyReq, input()).catch((err: unknown) => err);

      expect(getQuestErrorCode(error)).toBe('spend_cap_exceeded');
      expect(mockKeySpend.userApiKeys.findSpendState).toHaveBeenCalledWith('key-1');
      expect(mockGetEffectiveLLMApiKeys).not.toHaveBeenCalled();
      expect(mockSemanticSearch).not.toHaveBeenCalled();
      expect(mockRecordOperationalUsage).not.toHaveBeenCalled();
    });

    it('searches normally for a key with no cap', async () => {
      mockKeySpend.userApiKeys.findSpendState.mockResolvedValue(keyState(undefined, 1_000_000));

      await runLakeSemanticSearch(keyReq, input());

      expect(mockSemanticSearch).toHaveBeenCalledTimes(1);
    });

    it('searches normally for a key under its cap', async () => {
      mockKeySpend.userApiKeys.findSpendState.mockResolvedValue(keyState(200, 199));

      await runLakeSemanticSearch(keyReq, input());

      expect(mockSemanticSearch).toHaveBeenCalledTimes(1);
    });

    it('does not consult the meter for a JWT caller', async () => {
      await runLakeSemanticSearch(jwtReq, input());

      expect(mockKeySpend.userApiKeys.findSpendState).not.toHaveBeenCalled();
      expect(mockSemanticSearch).toHaveBeenCalledTimes(1);
    });

    it('hands the meter to the embedding charge so the key is metered on settlement', async () => {
      await runLakeSemanticSearch(keyReq, input());

      expect(recorded()).toMatchObject({ apiKeyId: 'key-1' });
      expect(mockRecordOperationalUsage.mock.calls[0][1].db.keySpend).toBe(mockKeySpend);
    });
  });

  it("bills an org-billed key's organization, not the caller's seat, and stamps cli for the CLI", async () => {
    await runLakeSemanticSearch(
      apiKeyReq(
        { billingOwnerType: CreditHolderType.Organization, organizationId: 'key-org' },
        { 'user-agent': 'b4m-cli/0.9.3' }
      ),
      input()
    );

    expect(mockOrgFindById).toHaveBeenCalledWith('key-org');
    expect(mockFindAccessibleById).not.toHaveBeenCalled();
    expect(recorded()).toMatchObject({ organization: KEY_ORG, source: 'cli' });
  });

  it('bills the user for a user-billed key even when they hold an org seat', async () => {
    await runLakeSemanticSearch(
      apiKeyReq({ billingOwnerType: CreditHolderType.User, organizationId: 'seat-org' }),
      input()
    );

    expect(mockFindAccessibleById).not.toHaveBeenCalled();
    expect(recorded()).toMatchObject({ organization: null, source: 'api' });
  });

  it('records the authenticating key on the embedding charge, and none for a JWT caller', async () => {
    await runLakeSemanticSearch(apiKeyReq({ keyId: 'key-1', billingOwnerType: CreditHolderType.User }), input());
    expect(recorded()).toMatchObject({ apiKeyId: 'key-1' });

    mockRecordOperationalUsage.mockClear();
    await runLakeSemanticSearch(jwtReq, input());
    expect(recorded().apiKeyId).toBeUndefined();
  });

  it('bills the user for an org-billed key that carries no organization id', async () => {
    await runLakeSemanticSearch(apiKeyReq({ billingOwnerType: CreditHolderType.Organization }), input());

    expect(mockOrgFindById).not.toHaveBeenCalled();
    expect(recorded()).toMatchObject({ organization: null });
  });

  it("bills a browser/JWT caller's org seat", async () => {
    await runLakeSemanticSearch(jwtReq, input());

    expect(recorded()).toMatchObject({ organization: SEAT_ORG, source: 'api' });
  });

  it('bills the user once they left the organization saved as their payer', async () => {
    mockFindMembershipOrgIds.mockResolvedValue([]);
    await runLakeSemanticSearch(jwtReq, input());

    expect(recorded()).toMatchObject({ organization: null });
  });

  it('bills the account selected in the web app instead of the saved payer', async () => {
    const personal = { ...jwtReq, headers: { 'x-billing-account': 'personal' } } as unknown as Request;
    await runLakeSemanticSearch(personal, input());

    expect(recorded()).toMatchObject({ organization: null });
  });

  it('refuses a selected organization the caller cannot use rather than searching unbilled', async () => {
    mockFindAccessibleById.mockResolvedValue(null);
    const outsider = { ...jwtReq, headers: { 'x-billing-account': 'c'.repeat(24) } } as unknown as Request;

    await expect(runLakeSemanticSearch(outsider, input())).rejects.toMatchObject({ statusCode: 403 });
    expect(mockSemanticSearch).not.toHaveBeenCalled();
  });

  it('refuses a frozen caller with 403 spend_frozen before searching, even when nothing is billed', async () => {
    mockFindActiveFreeze.mockResolvedValue({ scopeType: 'User', frozenAt: new Date('2026-11-01T00:00:00Z') });

    const error = await runLakeSemanticSearch(jwtReq, input()).catch((err: unknown) => err);

    expect(getQuestErrorCode(error)).toBe('spend_frozen');
    expect(mockFindActiveFreeze).toHaveBeenCalledWith({ userId: 'u1', organizationId: 'seat-org', apiKeyId: null });
    expect(mockSemanticSearch).not.toHaveBeenCalled();
    expect(mockRecordOperationalUsage).not.toHaveBeenCalled();
  });

  it('checks an org-billed key against its org and key, not the holder', async () => {
    await runLakeSemanticSearch(
      apiKeyReq({ keyId: 'key-1', billingOwnerType: CreditHolderType.Organization, organizationId: 'key-org' }),
      input()
    );

    expect(mockFindActiveFreeze).toHaveBeenCalledWith({ userId: 'u1', organizationId: 'key-org', apiKeyId: 'key-1' });
  });

  it("still checks an org-billed key's org when the holder read fails", async () => {
    mockUserFindById.mockRejectedValue(new Error('store down'));

    await runLakeSemanticSearch(
      apiKeyReq({ keyId: 'key-1', billingOwnerType: CreditHolderType.Organization, organizationId: 'key-org' }),
      input()
    );

    expect(mockFindActiveFreeze).toHaveBeenCalledWith({ userId: 'u1', organizationId: 'key-org', apiKeyId: 'key-1' });
  });

  // The toggle alone is off; billing applies only once the helper sees this holder (free tier).
  it('refuses a free-tier holder who cannot cover the query, asking with the holder and plan resolver', async () => {
    const brokeUser = { ...USER, organizationId: undefined, currentCredits: 0 };
    mockUserFindById.mockResolvedValue(brokeUser);
    mockBillingEnabled.mockImplementation(async (_db: unknown, _logger: unknown, holder?: unknown) => !!holder);

    const error = await runLakeSemanticSearch(apiKeyReq({ billingOwnerType: CreditHolderType.User }), input()).catch(
      (err: unknown) => err
    );

    expect(getQuestErrorCode(error)).toBe('insufficient_credits');
    expect(mockBillingEnabled).toHaveBeenCalledWith(expect.anything(), logger, {
      user: brokeUser,
      organization: null,
      activePlans: activePlanResolver,
    });
    expect(mockSemanticSearch).not.toHaveBeenCalled();
  });

  it('settles with the plan resolver so the charge agrees with the pre-flight', async () => {
    await runLakeSemanticSearch(apiKeyReq({ billingOwnerType: CreditHolderType.User }), input());

    const adapters = mockRecordOperationalUsage.mock.calls[0][1];
    expect(adapters.db.activePlans).toBe(activePlanResolver);
    expect(adapters.billingCheck).toEqual(expect.any(Function));
  });

  it('refuses an org-billed key whose holder has left the org when billing is on', async () => {
    mockBillingEnabled.mockResolvedValue(true);
    mockIsCurrentOrgMember.mockReturnValue(false);

    await expect(
      runLakeSemanticSearch(
        apiKeyReq({ billingOwnerType: CreditHolderType.Organization, organizationId: 'key-org' }),
        input()
      )
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof BadRequestError && err.statusCode === 400 && /no longer a member/.test(err.message)
    );
    expect(mockIsCurrentOrgMember).toHaveBeenCalledWith(KEY_ORG, 'u1');
    expect(mockSemanticSearch).not.toHaveBeenCalled();
  });

  it('admits a platform admin holding an org-billed key for an org they are not on', async () => {
    mockBillingEnabled.mockResolvedValue(true);
    mockIsCurrentOrgMember.mockReturnValue(false);
    mockUserFindById.mockResolvedValue({ ...USER, isAdmin: true });

    await runLakeSemanticSearch(
      apiKeyReq({ billingOwnerType: CreditHolderType.Organization, organizationId: 'key-org' }),
      input()
    );

    expect(mockSemanticSearch).toHaveBeenCalled();
  });

  it('refuses an org-billed key whose organization no longer exists when billing is on', async () => {
    mockBillingEnabled.mockResolvedValue(true);
    mockOrgFindById.mockResolvedValue(null);

    await expect(
      runLakeSemanticSearch(
        apiKeyReq({ billingOwnerType: CreditHolderType.Organization, organizationId: 'key-org' }),
        input()
      )
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof BadRequestError && err.statusCode === 400 && /Billing organization not found/.test(err.message)
    );
    expect(mockSemanticSearch).not.toHaveBeenCalled();
  });

  it('searches without recording usage when billing is off and the key org no longer exists', async () => {
    mockOrgFindById.mockResolvedValue(null);

    await expect(
      runLakeSemanticSearch(
        apiKeyReq({ billingOwnerType: CreditHolderType.Organization, organizationId: 'key-org' }),
        input()
      )
    ).resolves.toMatchObject({ kind: 'ok' });
    expect(mockSemanticSearch).toHaveBeenCalled();
    expect(mockRecordOperationalUsage).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      '[semantic-search] failed to resolve user/organization for billing',
      expect.any(BadRequestError)
    );
  });

  it("does not refuse a departed holder's org-billed key when billing is off, and records against the key org", async () => {
    mockIsCurrentOrgMember.mockReturnValue(false);

    await expect(
      runLakeSemanticSearch(
        apiKeyReq({ billingOwnerType: CreditHolderType.Organization, organizationId: 'key-org' }),
        input()
      )
    ).resolves.toMatchObject({ kind: 'ok' });
    expect(mockSemanticSearch).toHaveBeenCalled();
    expect(recorded().organization).toBe(KEY_ORG);
  });
});
