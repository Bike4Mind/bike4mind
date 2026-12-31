import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Hoisted so the vi.mock factories (hoisted above imports) can reference them.
const {
  mockResolveScope,
  mockSemanticSearch,
  mockGetEffectiveApiKey,
  mockGetEffectiveLLMApiKeys,
  mockFindUserById,
  mockGetSettingsValue,
  mockResolveSearchBudgets,
  mockEmbeddingBackendForModel,
  mockFindOrgById,
  mockFindAccessibleOrgById,
  mockGetSettingsMap,
  mockRecordOperationalUsage,
  mockRecordLakeAccessEvent,
  mockCountTokens,
  mockFindMembershipOrgIds,
  mockFollowedLakeIds,
} = vi.hoisted(() => ({
  mockResolveScope: vi.fn(),
  mockSemanticSearch: vi.fn(),
  mockGetEffectiveApiKey: vi.fn(),
  mockGetEffectiveLLMApiKeys: vi.fn(),
  mockFindUserById: vi.fn(),
  mockGetSettingsValue: vi.fn(),
  mockResolveSearchBudgets: vi.fn(),
  mockEmbeddingBackendForModel: vi.fn(),
  mockFindOrgById: vi.fn(),
  mockFindAccessibleOrgById: vi.fn(),
  mockGetSettingsMap: vi.fn(async () => ({}) as Record<string, unknown>),
  mockRecordOperationalUsage: vi.fn(),
  mockRecordLakeAccessEvent: vi.fn().mockResolvedValue(undefined),
  mockCountTokens: vi.fn(async () => 3),
  // Starting point: the caller is a member of nothing, so the selected-org pointer never verifies.
  // Cases that care about the org rung set this explicitly - and the suite's beforeEach restores it,
  // since vi.clearAllMocks() drops recorded calls but keeps whatever implementation was last set.
  mockFindMembershipOrgIds: vi.fn(async () => [] as string[]),
  mockFollowedLakeIds: vi.fn(async (): Promise<string[] | undefined> => undefined),
}));

vi.mock('@server/dataLakes/resolveCallerFollowedLakeIds', () => ({
  resolveCallerFollowedLakeIds: mockFollowedLakeIds,
}));

// Only the middleware chain and the seams below are mocked; @bike4mind/common stays real so
// the embedding-model allowlist and provider enums behave as they do in production.
vi.mock('@bike4mind/server-utils/billing/keySpendMeter', () => ({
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
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const chain: Record<string, unknown> = {};
    chain.use = () => chain;
    chain.post = (handler: (...a: unknown[]) => unknown) => handler;
    return chain;
  },
}));
vi.mock('@server/middlewares/asyncHandler', () => ({
  asyncHandler: (handler: (...a: unknown[]) => unknown) => handler,
}));
vi.mock('@bike4mind/server-utils/middlewares/rateLimit', () => ({
  rateLimit: () => (_req: unknown, _res: unknown) => undefined,
}));
vi.mock('@bike4mind/server-utils/utils/userRateTier', () => ({ resolveUserRateLimitPerMin: async () => 10 }));
vi.mock('@bike4mind/server-utils/dataLakes/resolveRetrievalLakeScope', () => ({
  resolveRetrievalLakeScope: mockResolveScope,
}));
// Paying by default, so the toggle tests below are not changed by the free-tier carve-out.
vi.mock('@bike4mind/server-utils/entitlements/activeSubscriptions', () => ({
  activePlanResolver: { hasActivePlan: async () => true },
}));
// embeddingBackendForModel is stubbed so a test can choose the provider, but resolveEmbeddingCredentials
// is the real one: which credential a provider needs is the behaviour under test here.

vi.mock('@bike4mind/utils', () => ({
  createTokenizer: () => ({ countTokens: mockCountTokens }),
  getSettingsByNames: vi.fn(),
  getSettingsMap: mockGetSettingsMap,
  // Real lookup semantics over whatever map getSettingsMap returned - the billing gate is a
  // plain read of two keys, and stubbing the read would only prove the stub.
  getSettingsValue: (name: string, settings: Record<string, unknown>) => settings?.[name],
  normalizeId: (value: unknown) => (value == null ? undefined : String(value)),
}));
vi.mock('@bike4mind/database', () => ({
  fabFileRepository: {},
  fabFileChunkRepository: {},
  apiKeyRepository: {},
  adminSettingsRepository: { getSettingsValue: mockGetSettingsValue },
  creditTransactionRepository: {},
  organizationRepository: {
    // Kept as its own spy purely so the billing tests can assert it is NOT called: the
    // plain accessor skips the membership ACL, and a revert to it has to fail the suite
    // rather than pass silently.
    findById: mockFindOrgById,
    shareable: { findAccessibleById: mockFindAccessibleOrgById },
    findMembershipOrgIds: mockFindMembershipOrgIds,
  },
  usageEventRepository: {},
  userRepository: { findById: mockFindUserById },
  lakeAccessEventRepository: { record: mockRecordLakeAccessEvent },
  // Identifiable marker rather than a stub repo: the budget assertions below check that the route
  // wires the overlay store through, which is half of what #2709 fixed.
  scopedSettingsRepository: 'SCOPED_SETTINGS_REPO_MARKER',
  spendFreezeRepository: { findActiveForSubject: async () => null },
}));
// requestMembership imports the model directly; it has to see the same spies as the route.
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', async importOriginal => ({
  ...(await importOriginal<object>()),
  organizationRepository: (await import('@bike4mind/database')).organizationRepository,
}));
// The report helpers are the REAL ones: the wording and snake_case mapping are what these tests
// check, so a reimplementation here would prove nothing. Imported from source because the module
// is pure, while pulling the whole services barrel into jsdom is not.
vi.mock('@bike4mind/services', async () => ({
  apiKeyService: {
    getEffectiveApiKey: mockGetEffectiveApiKey,
    getEffectiveLLMApiKeys: mockGetEffectiveLLMApiKeys,
  },
  // Real `scopeForCaller`: the point of these assertions is which org id the route DERIVES and
  // hands it, so a stub would only prove the stub.
  scopedSettingsService: {
    scopeForCaller: (await import('../../../../../../b4m-core/services/src/settings/resolveScopedSetting'))
      .scopeForCaller,
  },
  ...(await import('../../../../../../b4m-core/services/src/dataLakeService/embeddingMismatch').then(m => ({
    __mismatch: m,
  }))),
  dataLakeService: {
    semanticDataLakeSearch: mockSemanticSearch,
    // Real: which lakes the follow filter keeps is what the follow cases below check.
    sessionNamesALake: (
      await import('../../../../../../b4m-core/services/src/dataLakeService/narrowLakeAccessToSession')
    ).sessionNamesALake,
    dropUnfollowedPublic: (
      await import('../../../../../../b4m-core/services/src/dataLakeService/narrowLakeAccessToSession')
    ).dropUnfollowedPublic,
    describeEmbeddingMismatch: (
      await import('../../../../../../b4m-core/services/src/dataLakeService/embeddingMismatch')
    ).describeEmbeddingMismatch,
    // Same rule as the mismatch helpers above - real, because the wording and the partial_results
    // mapping are exactly what these tests check.
    describeSearchLimitations: (
      await import('../../../../../../b4m-core/services/src/dataLakeService/retrievalUnavailable')
    ).describeSearchLimitations,
    isPartialSearch: (await import('../../../../../../b4m-core/services/src/dataLakeService/retrievalUnavailable'))
      .isPartialSearch,
    emptyEmbeddingMismatchReport: (
      await import('../../../../../../b4m-core/services/src/dataLakeService/embeddingMismatch')
    ).emptyEmbeddingMismatchReport,
    emptyRetrievalUnavailableReport: (
      await import('../../../../../../b4m-core/services/src/dataLakeService/retrievalUnavailable')
    ).emptyRetrievalUnavailableReport,
    emptySupersessionReport: (await import('../../../../../../b4m-core/services/src/dataLakeService/supersession'))
      .emptySupersessionReport,
    // Real implementations (pure, already unit-tested on their own) so this suite can assert on
    // the actual lakeAccessEventRepository.record call args rather than a reimplementation.
    attributeAccessedLakeIds: (
      await import('../../../../../../b4m-core/services/src/dataLakeService/attributeAccessedLakes')
    ).attributeAccessedLakeIds,
    recordLakeAccessEvent: (
      await import('../../../../../../b4m-core/services/src/dataLakeService/recordLakeAccessEvent')
    ).recordLakeAccessEvent,
    lakeMembershipsFrom: (
      await import('../../../../../../b4m-core/services/src/dataLakeService/getDynamicDataLakeTags')
    ).lakeMembershipsFrom,
    warnIfManyLakeMemberships: (
      await import('../../../../../../b4m-core/services/src/dataLakeService/getDynamicDataLakeTags')
    ).warnIfManyLakeMemberships,
    resolveSearchBudgets: mockResolveSearchBudgets,
    // A distinct, identifiable value (not a real adapter) so a test can assert reference
    // equality without depending on openSearchChunkAdapter's own implementation.
    openSearchChunkAdapter: 'OPENSEARCH_CHUNK_ADAPTER_MARKER',
    emptyScanAccounting: (b?: { maxFiles?: number; maxChunks?: number }) => ({
      truncated: false,
      fileBudgetHit: false,
      chunkBudgetHit: false,
      filesMatching: 0,
      filesScoped: 0,
      filesScanned: 0,
      chunksScanned: 0,
      chunksSkippedDimensionMismatch: 0,
      annFilesQueried: 0,
      annHits: 0,
      annModelsQueried: 0,
      capPromotions: 0,
      candidatePoolK: 0,
      budgets: { maxFiles: b?.maxFiles ?? 20000, maxChunks: b?.maxChunks ?? 100000 },
    }),
  },
  recordOperationalUsage: mockRecordOperationalUsage,
  // Real gate, so the settings-driven billing behaviour these tests assert stays the behaviour
  // the route actually gets - it reads through the mocked getSettingsMap/getSettingsValue above.
  memoizeOperationalBillingCheck: (
    await import('../../../../../../b4m-core/services/src/billing/isOperationalBillingEnabled')
  ).memoizeOperationalBillingCheck,
  // Real per-member cap predicate - it is the shared billing decision under test, so a
  // reimplementation here would prove nothing.
  creditService: await import('../../../../../../b4m-core/services/src/creditService/memberCreditCap'),
  // Real roster predicate, for the same reason: the API-key membership refusal is decided by it.
  organizationService: await import('../../../../../../b4m-core/services/src/organizationService/orgAuthority'),
}));

import {
  BedrockEmbeddingModel,
  BadRequestError,
  CreditHolderType,
  getQuestErrorCode,
  ModelBackend,
  OllamaEmbeddingModel,
} from '@bike4mind/common';
import handler from '@pages/api/data-lakes/semantic-search';
import { emptyEmbeddingMismatchReport } from '../../../../../../b4m-core/services/src/dataLakeService/embeddingMismatch';
import { emptyRetrievalUnavailableReport } from '../../../../../../b4m-core/services/src/dataLakeService/retrievalUnavailable';
import { emptySupersessionReport } from '../../../../../../b4m-core/services/src/dataLakeService/supersession';

const ACME_MEMBERSHIP = {
  kind: 'owned' as const,
  datalakeTag: 'datalake:acme-handbook',
  fileTagPrefix: 'acme:',
  creatorUserId: 'creator-1',
};

const DYNAMIC_SCOPE = {
  dataLakeTags: ['datalake:acme-handbook'],
  dataLakeTagPrefixes: ['opti:'],
  scopedTagPrefixes: ['acme:'],
  lakes: [
    {
      id: 'lake-acme',
      name: 'Acme Handbook',
      slug: 'acme-handbook',
      datalakeTag: 'datalake:acme-handbook',
      fileTagPrefix: 'acme:',
      membership: ACME_MEMBERSHIP,
      source: 'dynamic' as const,
    },
  ],
};

const FULL_SCAN = {
  truncated: false,
  fileBudgetHit: false,
  chunkBudgetHit: false,
  filesMatching: 3,
  filesScoped: 3,
  filesScanned: 3,
  chunksScanned: 12,
  chunksSkippedDimensionMismatch: 0,
  budgets: { maxFiles: 20000, maxChunks: 100000 },
};
const EMPTY_RESULT = {
  results: [],
  totalChunksSearched: 0,
  filesInScope: 0,
  chunksScored: 0,
  embeddingModel: 'text-embedding-ada-002',
  embeddingMismatch: emptyEmbeddingMismatchReport(),
  retrievalUnavailable: emptyRetrievalUnavailableReport(),
  supersession: emptySupersessionReport(),
  scan: { ...FULL_SCAN, filesMatching: 0, filesScoped: 0, filesScanned: 0, chunksScanned: 0 },
};

// req.on is required by the client-disconnect listener; the logger by the usage-recording catch.
const makeReq = (
  body: unknown,
  user: Record<string, unknown> = { id: 'u1', tags: [] },
  apiKeyInfo?: Record<string, unknown>
) =>
  ({
    user,
    apiKeyInfo,
    body,
    headers: {},
    on: vi.fn(),
    logger: { warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
  }) as never;

const makeRes = () => {
  const res: Record<string, unknown> = { writableEnded: false };
  res.json = vi.fn(() => res);
  res.status = vi.fn(() => res);
  res.end = vi.fn(() => res);
  return res as never as { json: ReturnType<typeof vi.fn>; status: ReturnType<typeof vi.fn> };
};

const searchParams = () => mockSemanticSearch.mock.calls[0][0];
const searchAdapters = () => mockSemanticSearch.mock.calls[0][1];

describe('POST /api/data-lakes/semantic-search lake scoping', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFindMembershipOrgIds.mockResolvedValue([]);
    mockResolveScope.mockResolvedValue(DYNAMIC_SCOPE);
    mockSemanticSearch.mockResolvedValue(EMPTY_RESULT);
    mockResolveSearchBudgets.mockResolvedValue({ maxFiles: 20000, maxChunks: 100000 });
    mockGetEffectiveLLMApiKeys.mockResolvedValue({ openai: 'test-openai-key' });
    mockGetSettingsValue.mockResolvedValue('text-embedding-ada-002');
    mockEmbeddingBackendForModel.mockReturnValue(ModelBackend.OpenAI);
    // Null user short-circuits the best-effort usage recording, keeping these tests on the
    // search path only.
    mockFindUserById.mockResolvedValue(null);
  });

  it('embeds the query with the model the corpus was vectorized with, not a hardcoded default', async () => {
    // The vectorize pipeline and the chat tool both use defaultEmbeddingModel; querying in a
    // different space returns nothing (dimension skip) or nonsense (same dim, other space).
    mockGetSettingsValue.mockResolvedValue('voyage-3-large');
    // The block default holds an OpenAI key only. Give the model the caller is asserting on its
    // OWN credential: this test is about the SETTING driving the query model, and without the
    // key it would also be asserting that an unreachable model is used anyway - which is the
    // keyless fallback's job to prevent, and is covered in the keyless-providers block below.
    mockGetEffectiveLLMApiKeys.mockResolvedValue({ openai: 'test-openai-key', voyageai: 'test-voyage-key' });

    await handler(makeReq({ query: 'onboarding' }), makeRes());

    expect(searchParams().embeddingModel).toBe('voyage-3-large');
  });

  it('still honours an explicit embedding_model without reading the defaultEmbeddingModel setting', async () => {
    await handler(makeReq({ query: 'onboarding', embedding_model: 'text-embedding-3-small' }), makeRes());

    expect(searchParams().embeddingModel).toBe('text-embedding-3-small');
    // Not a blanket "never calls getSettingsValue": the vector-search kill-switch is read
    // regardless of how embeddingModel was resolved, since it gates a separate concern.
    expect(mockGetSettingsValue).not.toHaveBeenCalledWith('defaultEmbeddingModel');
  });

  it('threads the EnableDataLakeVectorSearch setting through as vectorSearchEnabled', async () => {
    mockGetSettingsValue.mockImplementation(async (key: string) =>
      key === 'EnableDataLakeVectorSearch' ? true : 'text-embedding-ada-002'
    );

    await handler(makeReq({ query: 'onboarding' }), makeRes());

    expect(searchParams().vectorSearchEnabled).toBe(true);
  });

  it('defaults vectorSearchEnabled to false when the setting is unset', async () => {
    mockGetSettingsValue.mockImplementation(async (key: string) =>
      key === 'EnableDataLakeVectorSearch' ? undefined : 'text-embedding-ada-002'
    );

    await handler(makeReq({ query: 'onboarding' }), makeRes());

    expect(searchParams().vectorSearchEnabled).toBe(false);
  });

  it('threads the EnableRetrievalSupersessionCollapse setting through, with the resolved lakes', async () => {
    mockGetSettingsValue.mockImplementation(async (key: string) =>
      key === 'EnableRetrievalSupersessionCollapse' ? true : 'text-embedding-ada-002'
    );

    await handler(makeReq({ query: 'onboarding' }), makeRes());

    expect(searchParams().supersessionCollapseEnabled).toBe(true);
    // Both halves are needed for the collapse to run at all - the flag alone cannot attribute a
    // file to a lake, so a caller that passes one without the other silently gets today's behaviour.
    // Asserted on the resolved lake rather than with toBeDefined, because an EMPTY array is the
    // value the search treats as "off" and a presence check alone would stay green through that
    // regression. toMatchObject, not toEqual: the collapse reads only these two fields, so the rest
    // of the resolved shape is free to grow without dragging this assertion along.
    expect(searchParams().lakes).toHaveLength(1);
    expect(searchParams().lakes[0]).toMatchObject({ id: 'lake-acme', datalakeTag: 'datalake:acme-handbook' });
  });

  it('defaults supersessionCollapseEnabled to false when the setting is unset', async () => {
    mockGetSettingsValue.mockImplementation(async (key: string) =>
      key === 'EnableRetrievalSupersessionCollapse' ? undefined : 'text-embedding-ada-002'
    );

    await handler(makeReq({ query: 'onboarding' }), makeRes());

    expect(searchParams().supersessionCollapseEnabled).toBe(false);
  });

  it('wires the self-host OpenSearch adapter when the backend and flag are on', async () => {
    const originalEnv = { ...process.env };
    process.env.B4M_SELF_HOST = 'true';
    process.env.B4M_SELF_HOST_OPENSEARCH = 'true';
    process.env.OPENSEARCH_ENDPOINT = 'localhost:9200';
    try {
      await handler(makeReq({ query: 'onboarding' }), makeRes());
      expect(searchAdapters().vectorIndex).toBe('OPENSEARCH_CHUNK_ADAPTER_MARKER');
    } finally {
      process.env = originalEnv;
    }
  });

  it('never wires the OpenSearch adapter on the default (Atlas) backend', async () => {
    await handler(makeReq({ query: 'onboarding' }), makeRes());
    expect(searchAdapters().vectorIndex).toBeUndefined();
  });

  it('falls back to the deployment default when the admin setting is unset or no longer supported', async () => {
    mockGetSettingsValue.mockResolvedValue('some-retired-model');

    await handler(makeReq({ query: 'onboarding' }), makeRes());

    // The default for NEW work, not the assumed space of an unlabeled legacy row - those are
    // different questions and this route answers the first one. See resolveDefaultEmbeddingModel.
    expect(searchParams().embeddingModel).toBe('text-embedding-3-small');
  });

  it('warns when the configured model is unsupported, since the symptom is an empty result set', async () => {
    mockGetSettingsValue.mockResolvedValue('some-retired-model');
    const req = makeReq({ query: 'onboarding' });

    await handler(req, makeRes());

    expect(req.logger.warn).toHaveBeenCalledWith(expect.stringContaining('some-retired-model'));
  });

  it('does not warn when the setting is simply unset', async () => {
    mockGetSettingsValue.mockResolvedValue(undefined);
    const req = makeReq({ query: 'onboarding' });

    await handler(req, makeRes());

    expect(searchParams().embeddingModel).toBe('text-embedding-3-small');
    expect(req.logger.warn).not.toHaveBeenCalled();
  });

  it('rejects an unsupported explicit embedding_model rather than silently falling back', async () => {
    const res = makeRes();

    await handler(makeReq({ query: 'onboarding', embedding_model: 'not-a-model' }), res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(mockSemanticSearch).not.toHaveBeenCalled();
  });

  it('forwards the meta/OPEN buckets verbatim and derives lakeMemberships from lakes', async () => {
    await handler(makeReq({ query: 'onboarding' }), makeRes());

    expect(mockSemanticSearch).toHaveBeenCalledTimes(1);
    expect(searchParams()).toMatchObject({
      dataLakeTags: DYNAMIC_SCOPE.dataLakeTags,
      dataLakeTagPrefixes: DYNAMIC_SCOPE.dataLakeTagPrefixes,
      lakeMemberships: [ACME_MEMBERSHIP],
    });
    expect(searchParams()).not.toHaveProperty('scopedTagPrefixes');
  });

  it('forwards an EMPTY lakeMemberships rather than omitting it, for a registry-only lake set', async () => {
    // The service defaults the field to [], so omission is invisible unless the empty case is
    // asserted for presence rather than truthiness.
    //
    // Reached through a REGISTRY lake rather than a membership-less one: every lake carries a scope
    // now (#2265), and what empties this list is `lakeMembershipsFrom` dropping the unanchored
    // `registry` kind - which is also the live path, since registry lakes match through the OPEN
    // `dataLakeTagPrefixes` arm instead.
    mockResolveScope.mockResolvedValue({
      ...DYNAMIC_SCOPE,
      lakes: [
        {
          ...DYNAMIC_SCOPE.lakes[0],
          membership: { kind: 'registry' as const, datalakeTag: 'datalake:acme-handbook', fileTagPrefix: 'acme:' },
          source: 'registry' as const,
        },
      ],
    });

    await handler(makeReq({ query: 'onboarding' }), makeRes());

    expect(searchParams()).toHaveProperty('lakeMemberships');
    expect(searchParams().lakeMemberships).toEqual([]);
  });

  describe('unfollowed public lakes', () => {
    const PUBLIC_LAKE = {
      ...DYNAMIC_SCOPE.lakes[0],
      id: 'lake-pub',
      slug: 'pub',
      datalakeTag: 'datalake:pub',
      fileTagPrefix: 'pub:',
      membership: { ...ACME_MEMBERSHIP, datalakeTag: 'datalake:pub', fileTagPrefix: 'pub:' },
      publicOnlyReach: true as const,
    };
    const WITH_PUBLIC = {
      ...DYNAMIC_SCOPE,
      dataLakeTags: [...DYNAMIC_SCOPE.dataLakeTags, 'datalake:pub'],
      scopedTagPrefixes: [...DYNAMIC_SCOPE.scopedTagPrefixes, 'pub:'],
      lakes: [...DYNAMIC_SCOPE.lakes, PUBLIC_LAKE],
    };
    afterEach(() => mockFollowedLakeIds.mockResolvedValue(undefined));

    it('searches no unfollowed public lake when the request names no lake', async () => {
      mockResolveScope.mockResolvedValue(WITH_PUBLIC);
      mockFollowedLakeIds.mockResolvedValue([]);
      await handler(makeReq({ query: 'onboarding' }), makeRes());
      expect(searchParams().dataLakeTags).toEqual(['datalake:acme-handbook']);
    });

    it('searches a followed public lake, and every lake when the follow gate is off', async () => {
      mockResolveScope.mockResolvedValue(WITH_PUBLIC);
      mockFollowedLakeIds.mockResolvedValue(['lake-pub']);
      await handler(makeReq({ query: 'onboarding' }), makeRes());
      expect(searchParams().dataLakeTags).toContain('datalake:pub');

      mockSemanticSearch.mockClear();
      mockFollowedLakeIds.mockResolvedValue(undefined);
      await handler(makeReq({ query: 'onboarding' }), makeRes());
      expect(searchParams().dataLakeTags).toContain('datalake:pub');
    });

    it('keeps an unfollowed public lake the request names by tag', async () => {
      mockResolveScope.mockResolvedValue(WITH_PUBLIC);
      mockFollowedLakeIds.mockResolvedValue([]);
      await handler(makeReq({ query: 'onboarding', tags: ['datalake:pub'] }), makeRes());
      expect(searchParams().dataLakeTags).toContain('datalake:pub');
    });
    describe('API-key caller', () => {
      const KEY = { keyId: 'key-1', scopes: ['datalake:query'] };

      it('keeps an unfollowed public lake by default', async () => {
        mockResolveScope.mockResolvedValue(WITH_PUBLIC);
        mockFollowedLakeIds.mockResolvedValue([]);
        await handler(makeReq({ query: 'onboarding' }, undefined, KEY), makeRes());
        expect(searchParams().dataLakeTags).toContain('datalake:pub');
      });

      it("drops it with public_lakes: 'followed'", async () => {
        mockResolveScope.mockResolvedValue(WITH_PUBLIC);
        mockFollowedLakeIds.mockResolvedValue([]);
        await handler(makeReq({ query: 'onboarding', public_lakes: 'followed' }, undefined, KEY), makeRes());
        expect(searchParams().dataLakeTags).toEqual(['datalake:acme-handbook']);
      });

      it("ignores public_lakes: 'all' from a browser caller", async () => {
        mockResolveScope.mockResolvedValue(WITH_PUBLIC);
        mockFollowedLakeIds.mockResolvedValue([]);
        await handler(makeReq({ query: 'onboarding', public_lakes: 'all' }), makeRes());
        expect(searchParams().dataLakeTags).toEqual(['datalake:acme-handbook']);
      });

      it('rejects an unknown value', async () => {
        const res = makeRes();
        await handler(makeReq({ query: 'onboarding', public_lakes: 'some' }, undefined, KEY), res);
        expect(res.status).toHaveBeenCalledWith(400);
        expect(mockSemanticSearch).not.toHaveBeenCalled();
      });
    });
  });

  it('hands the live request to the scope resolver, preserving its entitlement memo', async () => {
    const req = makeReq({ query: 'onboarding' });

    await handler(req, makeRes());

    expect(mockResolveScope).toHaveBeenCalledWith(req);
  });

  it('never lets a dynamic prefix reach the ownership-bypassing OPEN param', async () => {
    await handler(makeReq({ query: 'onboarding' }), makeRes());

    expect(searchParams().dataLakeTagPrefixes).not.toContain('acme:');
    // The dynamic lake's prefix arm travels only inside its creator-anchored membership scope.
    expect(JSON.stringify(searchParams().lakeMemberships)).toContain('acme:');
  });

  it('proceeds when the caller holds only dynamic lakes (no open prefixes)', async () => {
    mockResolveScope.mockResolvedValue({
      dataLakeTags: ['datalake:acme-handbook'],
      dataLakeTagPrefixes: [],
      scopedTagPrefixes: ['acme:'],
      lakes: DYNAMIC_SCOPE.lakes,
    });

    await handler(makeReq({ query: 'onboarding' }), makeRes());

    // Gating on prefixes instead of meta-tags would wrongly short-circuit this caller.
    expect(mockSemanticSearch).toHaveBeenCalledTimes(1);
    expect(searchParams().dataLakeTagPrefixes).toEqual([]);
  });

  it('returns an empty payload with no embedding spend when no lakes are accessible', async () => {
    mockResolveScope.mockResolvedValue({ dataLakeTags: [], dataLakeTagPrefixes: [], scopedTagPrefixes: [], lakes: [] });
    const res = makeRes();

    await handler(makeReq({ query: 'onboarding' }), res);

    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        results: [],
        total_chunks_searched: 0,
        files_in_scope: 0,
        embedding_model: 'text-embedding-ada-002',
        // The short-circuit must carry the SAME shape as the success path: the RLM loopback
        // forwards this JSON verbatim, so a missing `scan` would be an inconsistent contract.
        scan: expect.objectContaining({ truncated: false, files_matching: 0, chunks_scanned: 0 }),
        // Same contract, and the field #2096 was missing here: the RLM prompt documents
        // `retrieval_unavailable` as always present, so REPL code reading
        // `retrieval_unavailable.indexing_files` TypeErrored for any caller with no lakes - the
        // most likely state for a new user.
        retrieval_unavailable: { indexing_files: 0, paused_files: 0, partial: false },
      })
    );
    // Without these the test still passes with the short-circuit deleted.
    expect(mockGetEffectiveLLMApiKeys).not.toHaveBeenCalled();
    expect(mockSemanticSearch).not.toHaveBeenCalled();
  });

  it('rejects a malformed body before resolving any lakes', async () => {
    const res = makeRes();

    await handler(makeReq({ top_k: 5 }), res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(mockResolveScope).not.toHaveBeenCalled();
  });

  it('surfaces a scope-resolution failure without a partial search', async () => {
    mockResolveScope.mockRejectedValue(new Error('lake lookup failed'));

    await expect(handler(makeReq({ query: 'onboarding' }), makeRes())).rejects.toThrow('lake lookup failed');
    expect(mockSemanticSearch).not.toHaveBeenCalled();
  });

  it('sends no retrievalFilter - the route has no session to derive one from', async () => {
    await handler(makeReq({ query: 'onboarding' }), makeRes());

    // Deliberate divergence from the chat tool, which forwards context.retrievalFilter.
    expect(searchParams().retrievalFilter).toBeUndefined();
  });

  it('resolves scope through the shared helper for an admin too, with no route-local privilege branch', async () => {
    await handler(makeReq({ query: 'onboarding' }, { id: 'admin', tags: [], isAdmin: true }), makeRes());

    expect(mockResolveScope).toHaveBeenCalledTimes(1);
    expect(searchParams()).toMatchObject({ lakeMemberships: [ACME_MEMBERSHIP] });
  });

  it('maps chunk results onto the response contract the RLM loopback consumes', async () => {
    mockSemanticSearch.mockResolvedValue({
      results: [
        {
          chunkId: 'c1',
          fileId: 'f1',
          fileName: 'handbook.md',
          fileTags: ['acme:policy'],
          chunkText: 'pto policy',
          score: 0.82,
        },
      ],
      totalChunksSearched: 12,
      chunksScored: 12,
      embeddingMismatch: emptyEmbeddingMismatchReport(),
      retrievalUnavailable: emptyRetrievalUnavailableReport(),
      supersession: emptySupersessionReport(),
      filesInScope: 3,
      embeddingModel: 'text-embedding-ada-002',
      scan: FULL_SCAN,
    });
    const res = makeRes();

    await handler(makeReq({ query: 'pto' }), res);

    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        results: [
          {
            chunk_id: 'c1',
            file_id: 'f1',
            file_name: 'handbook.md',
            file_tags: ['acme:policy'],
            chunk_text: 'pto policy',
            score: 0.82,
          },
        ],
        total_chunks_searched: 12,
        files_in_scope: 3,
      })
    );
  });
});

describe('POST /api/data-lakes/semantic-search scan accounting', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockResolveScope.mockResolvedValue(DYNAMIC_SCOPE);
    mockGetEffectiveLLMApiKeys.mockResolvedValue({ openai: 'test-openai-key' });
    mockGetSettingsValue.mockResolvedValue('text-embedding-ada-002');
    mockFindUserById.mockResolvedValue(null);
    mockResolveSearchBudgets.mockResolvedValue({ maxFiles: 20000, maxChunks: 100000 });
  });

  it('reports a complete scan as not truncated, with the flat counters agreeing with scan', async () => {
    mockSemanticSearch.mockResolvedValue({
      results: [],
      totalChunksSearched: 12,
      chunksScored: 12,
      embeddingMismatch: emptyEmbeddingMismatchReport(),
      retrievalUnavailable: emptyRetrievalUnavailableReport(),
      supersession: emptySupersessionReport(),
      filesInScope: 3,
      embeddingModel: 'text-embedding-ada-002',
      scan: FULL_SCAN,
    });
    const res = makeRes();

    await handler(makeReq({ query: 'pto' }), res);

    const body = res.json.mock.calls[0][0];
    expect(body.scan.truncated).toBe(false);
    // The pre-existing flat fields must keep meaning the same thing as the new block.
    expect(body.total_chunks_searched).toBe(body.scan.chunks_scanned);
    expect(body.files_in_scope).toBe(body.scan.files_scoped);
  });

  it('surfaces a truncated scan so a caller cannot read an absence of hits as an absence of content', async () => {
    mockSemanticSearch.mockResolvedValue({
      results: [],
      totalChunksSearched: 100000,
      chunksScored: 12,
      embeddingMismatch: emptyEmbeddingMismatchReport(),
      retrievalUnavailable: emptyRetrievalUnavailableReport(),
      supersession: emptySupersessionReport(),
      filesInScope: 2314,
      embeddingModel: 'text-embedding-ada-002',
      scan: {
        truncated: true,
        fileBudgetHit: false,
        chunkBudgetHit: true,
        filesMatching: 2314,
        filesScoped: 2314,
        filesScanned: 800,
        chunksScanned: 100000,
        chunksSkippedDimensionMismatch: 7,
        budgets: { maxFiles: 20000, maxChunks: 100000 },
      },
    });
    const res = makeRes();

    await handler(makeReq({ query: 'pto' }), res);

    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        scan: expect.objectContaining({
          truncated: true,
          chunk_budget_hit: true,
          file_budget_hit: false,
          files_scanned: 800,
          files_matching: 2314,
          chunks_skipped_dimension_mismatch: 7,
          budgets: { max_files: 20000, max_chunks: 100000 },
        }),
      })
    );
  });

  it('passes the operator-configured budgets into the search', async () => {
    mockResolveSearchBudgets.mockResolvedValue({ maxFiles: 50, maxChunks: 100 });
    mockSemanticSearch.mockResolvedValue(EMPTY_RESULT);

    await handler(makeReq({ query: 'pto' }), makeRes());

    expect(searchParams().budgets).toEqual({ maxFiles: 50, maxChunks: 100 });
  });
});

describe('POST /api/data-lakes/semantic-search embedding-mismatch reporting', () => {
  const SMALL_3 = 'text-embedding-3-small';

  const mismatchReport = () => {
    const report = emptyEmbeddingMismatchReport();
    report.excludedFiles = {
      count: 1,
      models: [SMALL_3],
      estimatedChunks: 4,
      sample: [{ fileId: 'f9', fileName: 'foreign.md', embeddingModel: SMALL_3 }],
    };
    report.partial = true;
    return report;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockResolveScope.mockResolvedValue(DYNAMIC_SCOPE);
    mockSemanticSearch.mockResolvedValue(EMPTY_RESULT);
    mockGetEffectiveLLMApiKeys.mockResolvedValue({ openai: 'test-openai-key' });
    mockGetSettingsValue.mockResolvedValue('text-embedding-ada-002');
    mockFindUserById.mockResolvedValue(null);
  });

  it('flags a partial result and names the model to re-embed', async () => {
    mockSemanticSearch.mockResolvedValue({ ...EMPTY_RESULT, chunksScored: 3, embeddingMismatch: mismatchReport() });
    const res = makeRes();

    await handler(makeReq({ query: 'onboarding' }), res);

    const body = res.json.mock.calls[0][0];
    expect(body.partial_results).toBe(true);
    expect(body.chunks_scored).toBe(3);
    expect(body.embedding_mismatch.excluded_files.models).toEqual([SMALL_3]);
    expect(body.warning).toContain(SMALL_3);
  });

  it('adds no warning key at all to a healthy search', async () => {
    const res = makeRes();

    await handler(makeReq({ query: 'onboarding' }), res);

    const body = res.json.mock.calls[0][0];
    expect(body.partial_results).toBe(false);
    expect('warning' in body).toBe(false);
  });

  it('reports mismatch independently of scan truncation - they are different facts', async () => {
    // A lake can be fully scanned and still return content that could not be compared, and vice
    // versa; a caller must be able to tell the two apart.
    mockSemanticSearch.mockResolvedValue({ ...EMPTY_RESULT, embeddingMismatch: mismatchReport() });
    const res = makeRes();

    await handler(makeReq({ query: 'onboarding' }), res);

    const body = res.json.mock.calls[0][0];
    expect(body.partial_results).toBe(true);
    expect(body.scan.truncated).toBe(false);
  });
});

// #1122: the admin dropdown offers Bedrock embedders and the vectorize pipeline accepts them,
// but this route resolved credentials through a catch-all `else` that assumed any provider it
// did not recognise needed an OpenAI or VoyageAI key. Bedrock authenticates through the AWS
// credential chain and has no key to find, so a corpus that ingested fine failed on every query.
describe('POST /api/data-lakes/semantic-search keyless embedding providers', () => {
  const savedLambdaName = process.env.AWS_LAMBDA_FUNCTION_NAME;
  beforeEach(() => {
    vi.clearAllMocks();
    mockResolveScope.mockResolvedValue(DYNAMIC_SCOPE);
    mockSemanticSearch.mockResolvedValue(EMPTY_RESULT);
    mockResolveSearchBudgets.mockResolvedValue({ maxFiles: 20000, maxChunks: 100000 });
    mockGetSettingsValue.mockResolvedValue(BedrockEmbeddingModel.TITAN_TEXT_EMBEDDINGS_V2);
    mockEmbeddingBackendForModel.mockReturnValue(ModelBackend.Bedrock);
    mockFindUserById.mockResolvedValue(null);
    // This route runs in the Next server Lambda. hasKeylessCloudEmbedder wants positive evidence
    // of an execution role, so the hosted runtime is stated here rather than inherited from the
    // test process - which has none, and would read as "cannot reach Bedrock".
    process.env.AWS_LAMBDA_FUNCTION_NAME = 'some-stage-frontendServer';
  });
  afterEach(() => {
    if (savedLambdaName === undefined) delete process.env.AWS_LAMBDA_FUNCTION_NAME;
    else process.env.AWS_LAMBDA_FUNCTION_NAME = savedLambdaName;
  });

  it('searches with a Bedrock model on an environment holding no provider key at all', async () => {
    // The environments where Bedrock is most attractive are exactly the ones with no OpenAI key.
    mockGetEffectiveLLMApiKeys.mockResolvedValue({});
    const res = makeRes();

    await handler(makeReq({ query: 'onboarding' }), res);

    expect(res.status).not.toHaveBeenCalledWith(500);
    expect(mockSemanticSearch).toHaveBeenCalledTimes(1);
  });

  it('calls getEffectiveLLMApiKeys even for a keyless primary provider', async () => {
    // Post-#1474: this now runs unconditionally (not gated on the primary provider needing a
    // key), because the mixed-embeddingModel ANN cutover may need OTHER providers' credentials
    // for alternate models even when the primary model itself is keyless.
    mockGetEffectiveLLMApiKeys.mockResolvedValue({ openai: 'an-openai-key-a-voyage-alternate-could-use' });

    await handler(makeReq({ query: 'onboarding' }), makeRes());

    expect(mockGetEffectiveLLMApiKeys).toHaveBeenCalledTimes(1);
  });

  it('hands the search the FULL multi-provider key table, not narrowed to the (keyless) primary provider', async () => {
    // Post-#1474: an alternate model from a different provider than the keyless primary can still
    // be attempted, so the table must carry every provider's key, not collapse to {}.
    mockGetEffectiveLLMApiKeys.mockResolvedValue({ openai: 'k-openai', voyageai: 'k-voyage', ollama: null });

    await handler(makeReq({ query: 'onboarding' }), makeRes());

    expect(searchParams().apiKeyTable).toEqual({ openai: 'k-openai', voyageai: 'k-voyage', ollama: null });
  });

  it('still rejects a keyed provider whose credential is genuinely absent, on self-host', async () => {
    // Self-host has no AWS role, so there is nothing to fall back TO: the actionable error
    // naming the missing key is the only useful answer, and must not degrade into a silent
    // empty result. This is the half of the old guard that survives.
    const originalEnv = { ...process.env };
    process.env.B4M_SELF_HOST = 'true';
    try {
      mockEmbeddingBackendForModel.mockReturnValue(ModelBackend.OpenAI);
      mockGetSettingsValue.mockResolvedValue('text-embedding-3-small');
      mockGetEffectiveLLMApiKeys.mockResolvedValue({ openai: null });
      const res = makeRes();

      await handler(makeReq({ query: 'onboarding' }), res);

      expect(res.status).toHaveBeenCalledWith(500);
      expect(mockSemanticSearch).not.toHaveBeenCalled();
    } finally {
      process.env = originalEnv;
    }
  });

  it('embeds the query with the keyless model rather than failing when the DEFAULT has no credential', async () => {
    // On a cloud stage the vectorizer already fell back to Bedrock when it wrote this corpus, so
    // failing the query is answering from a space nothing was written into. The search has to run,
    // and it has to run under the model that was actually reachable.
    mockEmbeddingBackendForModel.mockReturnValue(ModelBackend.OpenAI);
    mockGetSettingsValue.mockResolvedValue('text-embedding-3-small');
    mockGetEffectiveLLMApiKeys.mockResolvedValue({ openai: null });
    const res = makeRes();

    await handler(makeReq({ query: 'onboarding' }), res);

    expect(res.status).not.toHaveBeenCalledWith(500);
    expect(searchParams().embeddingModel).toBe(BedrockEmbeddingModel.TITAN_TEXT_EMBEDDINGS_V2);
  });

  it('says in the log which model it substituted, so an empty result is distinguishable', async () => {
    // A stage that HAD a key and lost it searches a corpus it cannot match and returns nothing.
    // This line is the only thing separating that from a genuine no-hits answer.
    mockEmbeddingBackendForModel.mockReturnValue(ModelBackend.OpenAI);
    mockGetSettingsValue.mockResolvedValue('text-embedding-3-small');
    mockGetEffectiveLLMApiKeys.mockResolvedValue({ openai: null });
    const req = makeReq({ query: 'onboarding' });

    await handler(req, makeRes());

    const warned = (req as unknown as { logger: { warn: ReturnType<typeof vi.fn> } }).logger.warn.mock.calls
      .map(c => String(c[0]))
      .join('\n');
    expect(warned).toContain('text-embedding-3-small');
    expect(warned).toContain(BedrockEmbeddingModel.TITAN_TEXT_EMBEDDINGS_V2);
  });

  it('rejects an EXPIRED caller key with the crafted error, not a truthy-sentinel pass-through', async () => {
    // `getEffectiveLLMApiKeys` returns the literal string 'expired' rather than falling through to
    // the platform key, deliberately, so the user is told to rotate. It is TRUTHY, so a raw
    // `!effectiveKeys?.openai` test read it as a key present and skipped this route's crafted
    // provider-naming 500 - in the one case where the message is the whole point. The resolver
    // normalizes it to absent AND refuses to substitute for it (one caller's expiry says nothing
    // about the deployment's keys), so `missing` comes back 'openai' even on a keyless cloud stage.
    mockEmbeddingBackendForModel.mockReturnValue(ModelBackend.OpenAI);
    mockGetSettingsValue.mockResolvedValue('text-embedding-3-small');
    mockGetEffectiveLLMApiKeys.mockResolvedValue({ openai: 'expired' });
    const res = makeRes();

    await handler(makeReq({ query: 'onboarding' }), res);

    expect(res.status).toHaveBeenCalledWith(500);
    expect(mockSemanticSearch).not.toHaveBeenCalled();
  });

  it('still rejects when the CALLER named the model, rather than answering from another space', async () => {
    // A caller who passed embedding_model asked about one specific vector space. Silently
    // answering out of a different one is worse than telling them it is unreachable - the
    // fallback covers the deployment default only.
    mockEmbeddingBackendForModel.mockReturnValue(ModelBackend.OpenAI);
    mockGetEffectiveLLMApiKeys.mockResolvedValue({ openai: null });
    const res = makeRes();

    await handler(makeReq({ query: 'onboarding', embedding_model: 'text-embedding-3-small' }), res);

    expect(res.status).toHaveBeenCalledWith(500);
    expect(mockSemanticSearch).not.toHaveBeenCalled();
  });
});

describe('POST /api/data-lakes/semantic-search alternate-model billing', () => {
  const VOYAGE_3 = 'voyage-3';
  const SMALL_3 = 'text-embedding-3-small';

  beforeEach(() => {
    vi.clearAllMocks();
    mockResolveScope.mockResolvedValue(DYNAMIC_SCOPE);
    mockResolveSearchBudgets.mockResolvedValue({ maxFiles: 20000, maxChunks: 100000 });
    mockGetEffectiveLLMApiKeys.mockResolvedValue({ openai: 'k-openai', voyageai: 'k-voyage' });
    mockGetSettingsValue.mockResolvedValue('text-embedding-ada-002');
    mockEmbeddingBackendForModel.mockReturnValue(ModelBackend.OpenAI);
    // A real user (with no organizationId) so recordEmbeddingUsage's short-circuit doesn't skip
    // recording - the opposite of every OTHER describe block's null-user setup here.
    mockFindUserById.mockResolvedValue({ id: 'u1' });
  });

  it('bills one usage event per alternate model actually embedded, in addition to the primary', async () => {
    mockSemanticSearch.mockResolvedValue({ ...EMPTY_RESULT, alternateModelsEmbedded: [SMALL_3, VOYAGE_3] });

    await handler(makeReq({ query: 'onboarding' }), makeRes());

    expect(mockRecordOperationalUsage).toHaveBeenCalledTimes(3);
    expect(mockRecordOperationalUsage).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'text-embedding-ada-002', provider: ModelBackend.OpenAI }),
      expect.anything()
    );
    expect(mockRecordOperationalUsage).toHaveBeenCalledWith(
      expect.objectContaining({ model: SMALL_3 }),
      expect.anything()
    );
    expect(mockRecordOperationalUsage).toHaveBeenCalledWith(
      expect.objectContaining({ model: VOYAGE_3 }),
      expect.anything()
    );
  });

  it('bills only the primary model when no alternates were embedded', async () => {
    mockSemanticSearch.mockResolvedValue(EMPTY_RESULT);

    await handler(makeReq({ query: 'onboarding' }), makeRes());

    expect(mockRecordOperationalUsage).toHaveBeenCalledTimes(1);
  });

  it('still returns the search response when resolving the user for billing throws', async () => {
    mockSemanticSearch.mockResolvedValue(EMPTY_RESULT);
    mockFindUserById.mockRejectedValueOnce(new Error('db unavailable'));
    const req = makeReq({ query: 'onboarding' });
    const res = makeRes();

    await handler(req, res);

    expect(res.status).not.toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ results: [] }));
    expect(mockRecordOperationalUsage).not.toHaveBeenCalled();
    expect(req.logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('failed to resolve user/organization'),
      expect.any(Error)
    );
  });

  it('still records the alternate model when the primary recording fails first', async () => {
    mockSemanticSearch.mockResolvedValue({ ...EMPTY_RESULT, alternateModelsEmbedded: [SMALL_3] });
    // recordEmbeddingUsage awaits the primary before looping alternates, so a rejection here hits
    // the primary call - it must be caught (not propagate) and must not skip the alternate after it.
    mockRecordOperationalUsage.mockRejectedValueOnce(new Error('ledger unavailable'));

    const req = makeReq({ query: 'onboarding' });
    await handler(req, makeRes());

    expect(mockRecordOperationalUsage).toHaveBeenCalledTimes(2);
    expect(mockRecordOperationalUsage).toHaveBeenCalledWith(
      expect.objectContaining({ model: SMALL_3 }),
      expect.anything()
    );
    expect(req.logger.warn).toHaveBeenCalledWith(expect.stringContaining('text-embedding-ada-002'), expect.any(Error));
  });
});

describe('POST /api/data-lakes/semantic-search mixed-model payload shape', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockResolveScope.mockResolvedValue(DYNAMIC_SCOPE);
    mockResolveSearchBudgets.mockResolvedValue({ maxFiles: 20000, maxChunks: 100000 });
    mockGetEffectiveLLMApiKeys.mockResolvedValue({ openai: 'k' });
    mockGetSettingsValue.mockResolvedValue('text-embedding-ada-002');
    mockEmbeddingBackendForModel.mockReturnValue(ModelBackend.OpenAI);
    mockFindUserById.mockResolvedValue(null);
  });

  it('serializes ann_models_queried and alternate_model_served on the wire', async () => {
    const report = emptyEmbeddingMismatchReport();
    report.alternateModelServed = { files: 2, models: ['text-embedding-3-small'] };
    mockSemanticSearch.mockResolvedValue({
      ...EMPTY_RESULT,
      embeddingMismatch: report,
      scan: { ...FULL_SCAN, annFilesQueried: 5, annHits: 6, annModelsQueried: 2 },
    });
    const res = makeRes();

    await handler(makeReq({ query: 'onboarding' }), res);

    const body = res.json.mock.calls[0][0];
    expect(body.scan.ann_models_queried).toBe(2);
    expect(body.embedding_mismatch.alternate_model_served).toEqual({
      files: 2,
      models: ['text-embedding-3-small'],
    });
  });

  // The attribution the originating issue could not make from outside the VPC: latency_ms alone
  // cannot say whether a 49s search was the aggregation or everything else around it.
  it('serializes the ANN share of latency_ms so a slow search can be attributed', async () => {
    mockSemanticSearch.mockResolvedValue({
      ...EMPTY_RESULT,
      scan: { ...FULL_SCAN, annModelsQueried: 1, annSlowestQueryMs: 45_400 },
    });
    const res = makeRes();

    await handler(makeReq({ query: 'onboarding' }), res);

    const body = res.json.mock.calls[0][0];
    expect(body.scan.ann_slowest_query_ms).toBe(45_400);
  });

  // null, not absent and not 0: a scan-only search has no ANN duration to report, and a caller
  // reading 0 would conclude the index answered instantly.
  it('reports a null ANN duration when no query reached a backend', async () => {
    mockSemanticSearch.mockResolvedValue({
      ...EMPTY_RESULT,
      scan: { ...FULL_SCAN, annModelsQueried: 0, annSlowestQueryMs: null },
    });
    const res = makeRes();

    await handler(makeReq({ query: 'onboarding' }), res);

    const body = res.json.mock.calls[0][0];
    expect(body.scan.ann_slowest_query_ms).toBeNull();
  });

  it('serializes the per-document cap counters, which no log level can surface', async () => {
    mockSemanticSearch.mockResolvedValue({
      ...EMPTY_RESULT,
      scan: { ...FULL_SCAN, annHits: 18, capPromotions: 2, candidatePoolK: 18 },
    });
    const res = makeRes();

    await handler(makeReq({ query: 'onboarding' }), res);

    const body = res.json.mock.calls[0][0];
    // cap_pool is what explains the ann_hits beside it: a wider ask, not a retrieval change.
    expect(body.scan).toMatchObject({ cap_promotions: 2, cap_pool: 18, ann_hits: 18 });
  });

  it('empty-scope short-circuit still carries the new fields at their zero state', async () => {
    mockResolveScope.mockResolvedValue({ dataLakeTags: [], dataLakeTagPrefixes: [], scopedTagPrefixes: [], lakes: [] });
    const res = makeRes();

    await handler(makeReq({ query: 'onboarding' }), res);

    const body = res.json.mock.calls[0][0];
    expect(body.scan.ann_models_queried).toBe(0);
    expect(body.embedding_mismatch.alternate_model_served).toEqual({ files: 0, models: [] });
  });
});

describe('POST /api/data-lakes/semantic-search access-event audit', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockResolveScope.mockResolvedValue(DYNAMIC_SCOPE);
    mockGetEffectiveLLMApiKeys.mockResolvedValue({ openai: 'k' });
    mockEmbeddingBackendForModel.mockReturnValue(ModelBackend.OpenAI);
    mockGetSettingsValue.mockResolvedValue(undefined);
    mockResolveSearchBudgets.mockResolvedValue({ maxFiles: 20000, maxChunks: 100000 });
    mockFindUserById.mockResolvedValue(null); // billing resolution is not under test here
  });

  const RESULT_WITH_LAKE_TAG = {
    results: [
      {
        chunkId: 'c1',
        fileId: 'f1',
        fileName: 'handbook.md',
        fileTags: ['datalake:acme-handbook'],
        chunkText: 'pto policy',
        score: 0.82,
      },
    ],
    totalChunksSearched: 12,
    chunksScored: 12,
    embeddingMismatch: emptyEmbeddingMismatchReport(),
    retrievalUnavailable: emptyRetrievalUnavailableReport(),
    supersession: emptySupersessionReport(),
    filesInScope: 3,
    embeddingModel: 'text-embedding-ada-002',
    scan: FULL_SCAN,
  };

  it('records an event attributed to the tag-matched lake, with chunk/file ids and the query text', async () => {
    mockSemanticSearch.mockResolvedValue(RESULT_WITH_LAKE_TAG);

    await handler(makeReq({ query: 'pto policy' }, { id: 'u1', tags: [] }), makeRes());

    expect(mockRecordLakeAccessEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        principalKind: 'user',
        principalId: 'u1',
        resolvedLakeIds: ['lake-acme'],
        chunkIds: ['c1'],
        fileIds: ['f1'],
        surface: 'data-lake-semantic-search',
        queryText: 'pto policy',
        // #1867 similarity scores: this is a quest-less HTTP route, so no questId/sessionId,
        // but the semantic search result carries a real per-chunk score, index-aligned with
        // chunkIds.
        scores: [0.82],
      })
    );
  });

  // baseApi() accepts both a session and a b4m_live_ API key on this route - the audit row must
  // name the KEY as principal (not the human owner it authenticates), or an API-key-driven read
  // is permanently indistinguishable from an in-app human one in this immutable, floor-retained
  // trail. Confirms the route actually wires req.apiKeyInfo through, not just the pure helper.
  it('records the API key as principal, with the human owner preserved separately, when authenticated by key', async () => {
    mockSemanticSearch.mockResolvedValue(RESULT_WITH_LAKE_TAG);

    await handler(makeReq({ query: 'pto policy' }, { id: 'u1', tags: [] }, { keyId: 'key-abc' }), makeRes());

    expect(mockRecordLakeAccessEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        principalKind: 'apiKey',
        principalId: 'key-abc',
        onBehalfOfUserId: 'u1',
      })
    );
  });

  // semanticDataLakeSearch's own file search is a MIXED corpus (includeShared: true, no
  // restrictToDataLake - collectScopedFiles ORs the caller's own/shared files in alongside the
  // lake arms), despite ranking by a lake-scoped embedding query - a hit with no recoverable tag
  // may be the caller's own private file, so this must NOT fall back to the full authorized scope.
  it('does not record when no result carries a recoverable datalake tag (mixed corpus, no fallback)', async () => {
    mockSemanticSearch.mockResolvedValue({
      ...RESULT_WITH_LAKE_TAG,
      results: [{ ...RESULT_WITH_LAKE_TAG.results[0], fileTags: ['opti:policy'] }],
    });

    await handler(makeReq({ query: 'pto policy' }), makeRes());

    expect(mockRecordLakeAccessEvent).not.toHaveBeenCalled();
  });

  it('does not record an event on the empty-scope short-circuit (nothing was read)', async () => {
    mockResolveScope.mockResolvedValue({ dataLakeTags: [], dataLakeTagPrefixes: [], scopedTagPrefixes: [], lakes: [] });

    await handler(makeReq({ query: 'pto policy' }), makeRes());

    expect(mockRecordLakeAccessEvent).not.toHaveBeenCalled();
  });

  it('does not record an event when the caller has accessible lakes but the search finds nothing', async () => {
    mockSemanticSearch.mockResolvedValue({ ...RESULT_WITH_LAKE_TAG, results: [] });

    await handler(makeReq({ query: 'pto policy' }), makeRes());

    expect(mockRecordLakeAccessEvent).not.toHaveBeenCalled();
  });

  it('still returns the search response when the audit write rejects', async () => {
    mockSemanticSearch.mockResolvedValue(RESULT_WITH_LAKE_TAG);
    mockRecordLakeAccessEvent.mockRejectedValueOnce(new Error('mongo blip'));
    const res = makeRes();

    await handler(makeReq({ query: 'pto policy' }), res);

    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ results: expect.any(Array) }));
  });

  it('still records the event when the client disconnects right after the search resolves', async () => {
    // The audit write happens as soon as search results are in hand, not after the later
    // isAborted() gate - the read already happened server-side by then regardless of whether the
    // client is still around to receive the response.
    let closeCallback: (() => void) | undefined;
    const req = {
      user: { id: 'u1', tags: [] },
      body: { query: 'pto policy' },
      headers: {},
      on: vi.fn((event: string, cb: () => void) => {
        if (event === 'close') closeCallback = cb;
      }),
      logger: { warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
    } as never;
    mockSemanticSearch.mockImplementation(async () => {
      // Simulate the client going away between the search resolving and the response being sent.
      closeCallback?.();
      return RESULT_WITH_LAKE_TAG;
    });
    const res = makeRes() as unknown as { json: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn> };

    await handler(req, res as never);

    expect(mockRecordLakeAccessEvent).toHaveBeenCalledWith(expect.objectContaining({ resolvedLakeIds: ['lake-acme'] }));
    // The abort still short-circuits the actual response, confirming the abort really fired.
    expect(res.json).not.toHaveBeenCalled();
    expect(res.end).toHaveBeenCalled();
  });
});

// The endpoint spends org credits on the query embedding, so it has to answer the same two
// questions the other standalone spend paths do before doing any work: is this member capped,
// and is there a pool to draw from.
describe('POST /api/data-lakes/semantic-search credit pre-flight', () => {
  const BILLING_ON = { billOperationalUsage: true, enforceCredits: true };
  const user = (over: Record<string, unknown> = {}) => ({ id: 'u1', currentCredits: 1000, ...over });

  beforeEach(() => {
    vi.clearAllMocks();
    mockResolveScope.mockResolvedValue(DYNAMIC_SCOPE);
    mockSemanticSearch.mockResolvedValue(EMPTY_RESULT);
    mockResolveSearchBudgets.mockResolvedValue({ maxFiles: 20000, maxChunks: 100000 });
    mockGetEffectiveLLMApiKeys.mockResolvedValue({ openai: 'test-openai-key' });
    mockGetSettingsValue.mockResolvedValue('text-embedding-ada-002');
    mockEmbeddingBackendForModel.mockReturnValue(ModelBackend.OpenAI);
    mockGetSettingsMap.mockResolvedValue(BILLING_ON);
    mockFindUserById.mockResolvedValue(user());
    mockFindOrgById.mockResolvedValue(null);
    mockFindMembershipOrgIds.mockResolvedValue(['org1', 'seat-org']);
  });

  it('rejects a member who has spent their organization cap, before embedding anything', async () => {
    mockFindUserById.mockResolvedValue(user({ organizationId: 'org1' }));
    mockFindOrgById.mockResolvedValue({
      id: 'org1',
      currentCredits: 1_000_000,
      maxCreditsPerMember: 500,
      userDetails: [{ id: 'u1', usedCredits: 500, periodStart: new Date() }],
    });

    await expect(
      handler(makeReq({ query: 'onboarding' }, { id: 'u1', tags: [], organizationId: 'org1' }), makeRes())
    ).rejects.toThrow(/member credit limit/i);

    expect(mockSemanticSearch).not.toHaveBeenCalled();
    expect(mockRecordOperationalUsage).not.toHaveBeenCalled();
  });

  it('rejects when the organization pool is exhausted', async () => {
    mockFindUserById.mockResolvedValue(user({ organizationId: 'org1' }));
    mockFindOrgById.mockResolvedValue({ id: 'org1', currentCredits: 0, userDetails: [] });

    await expect(
      handler(makeReq({ query: 'onboarding' }, { id: 'u1', tags: [], organizationId: 'org1' }), makeRes())
    ).rejects.toThrow(/organization does not have enough credits/i);

    expect(mockSemanticSearch).not.toHaveBeenCalled();
    expect(mockRecordOperationalUsage).not.toHaveBeenCalled();
  });

  it('rejects an org-less user with no credits of their own', async () => {
    mockFindUserById.mockResolvedValue(user({ currentCredits: 0 }));

    await expect(handler(makeReq({ query: 'onboarding' }), makeRes())).rejects.toThrow(
      /you do not have enough credits/i
    );

    expect(mockSemanticSearch).not.toHaveBeenCalled();
  });

  it("refuses an org-billed API key whose holder has left the key's organization, with a 400", async () => {
    mockFindUserById.mockResolvedValue(user({ organizationId: 'seat-org' }));
    mockFindOrgById.mockResolvedValue({ id: 'key-org', userId: 'owner', users: [], currentCredits: 1000 });

    const rejection = handler(
      makeReq({ query: 'onboarding' }, undefined, {
        billingOwnerType: CreditHolderType.Organization,
        organizationId: 'key-org',
      }),
      makeRes()
    );

    await expect(rejection).rejects.toBeInstanceOf(BadRequestError);
    await expect(rejection).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringMatching(/no longer a member/),
    });
    expect(mockFindOrgById).toHaveBeenCalledWith('key-org');
    expect(mockSemanticSearch).not.toHaveBeenCalled();
    expect(mockRecordOperationalUsage).not.toHaveBeenCalled();
  });

  it('falls back to personal billing when the org pointer is stale - the caller is not on that roster (#2769)', async () => {
    // organizationId is SET, but the caller is no longer a member. Must bill/refuse against the
    // user's own balance, never the stale org's cap or pool.
    mockFindUserById.mockResolvedValue(user({ organizationId: 'stale-org', currentCredits: 0 }));
    mockFindOrgById.mockResolvedValue(null);

    await expect(handler(makeReq({ query: 'onboarding' }), makeRes())).rejects.toThrow(
      /you do not have enough credits/i
    );

    expect(mockSemanticSearch).not.toHaveBeenCalled();
    expect(mockFindMembershipOrgIds).toHaveBeenCalledWith('u1');
    expect(mockFindOrgById).not.toHaveBeenCalled();
  });

  it('rejects with the 422 insufficient-credits classifier the Add Credits CTA keys off', async () => {
    mockFindUserById.mockResolvedValue(user({ currentCredits: 0 }));

    const err = await handler(makeReq({ query: 'onboarding' }), makeRes()).catch((e: unknown) => e);

    expect(getQuestErrorCode(err)).toBe('insufficient_credits');
    expect((err as { statusCode?: number }).statusCode).toBe(422);
  });

  it('lets a funded member through and settles the spend', async () => {
    mockFindUserById.mockResolvedValue(user({ organizationId: 'org1' }));
    mockFindOrgById.mockResolvedValue({
      id: 'org1',
      currentCredits: 1_000_000,
      maxCreditsPerMember: 500,
      userDetails: [{ id: 'u1', usedCredits: 1, periodStart: new Date() }],
    });

    await handler(makeReq({ query: 'onboarding' }, { id: 'u1', tags: [], organizationId: 'org1' }), makeRes());

    expect(mockSemanticSearch).toHaveBeenCalledTimes(1);
    expect(mockRecordOperationalUsage).toHaveBeenCalledTimes(1);
  });

  it('does not gate a deployment that never bills, however empty the balance', async () => {
    // The debit needs billOperationalUsage AND enforceCredits; with either off nothing is
    // charged, so a zero balance must not start refusing searches.
    mockGetSettingsMap.mockResolvedValue({ billOperationalUsage: false, enforceCredits: true });
    mockFindUserById.mockResolvedValue(user({ currentCredits: 0 }));

    await handler(makeReq({ query: 'onboarding' }), makeRes());

    expect(mockSemanticSearch).toHaveBeenCalledTimes(1);
  });

  it('still searches when the caller has no user record to bill', async () => {
    mockFindUserById.mockResolvedValue(null);

    await handler(makeReq({ query: 'onboarding' }), makeRes());

    expect(mockSemanticSearch).toHaveBeenCalledTimes(1);
    expect(mockRecordOperationalUsage).not.toHaveBeenCalled();
  });

  it('does not refuse a zero-cost embedder to a caller with no credits', async () => {
    // Ollama models are priced at exactly 0, so they settle 0 credits; gating on
    // usdToCredits' 1-credit floor would refuse a search that costs the operator nothing.
    mockEmbeddingBackendForModel.mockReturnValue(ModelBackend.Ollama);
    mockGetEffectiveLLMApiKeys.mockResolvedValue({ ollama: 'http://localhost:11434' });
    mockFindUserById.mockResolvedValue(user({ currentCredits: 0 }));

    await handler(makeReq({ query: 'onboarding', embedding_model: OllamaEmbeddingModel.NOMIC_EMBED_TEXT }), makeRes());

    expect(mockSemanticSearch).toHaveBeenCalledTimes(1);
  });

  it('does not refuse a zero-cost embedder to a member already at their cap', async () => {
    mockEmbeddingBackendForModel.mockReturnValue(ModelBackend.Ollama);
    mockGetEffectiveLLMApiKeys.mockResolvedValue({ ollama: 'http://localhost:11434' });
    mockFindUserById.mockResolvedValue(user({ organizationId: 'org1' }));
    mockFindOrgById.mockResolvedValue({
      id: 'org1',
      currentCredits: 0,
      maxCreditsPerMember: 500,
      userDetails: [{ id: 'u1', usedCredits: 500, periodStart: new Date() }],
    });

    await handler(
      makeReq(
        { query: 'onboarding', embedding_model: OllamaEmbeddingModel.NOMIC_EMBED_TEXT },
        { id: 'u1', tags: [], organizationId: 'org1' }
      ),
      makeRes()
    );

    expect(mockSemanticSearch).toHaveBeenCalledTimes(1);
  });

  it('searches on the length estimate when the tokenizer fails, rather than 500ing', async () => {
    // 200 chars estimates to 50, which the happy-path tokenizer mock (3) can never return -
    // so the settled token count proves the fallback ran, not just that the search survived.
    const query = 'o'.repeat(200);
    mockCountTokens.mockRejectedValueOnce(new Error('tiktoken encoder unavailable'));

    await handler(makeReq({ query }), makeRes());

    expect(mockSemanticSearch).toHaveBeenCalledTimes(1);
    expect(mockRecordOperationalUsage).toHaveBeenCalledWith(
      expect.objectContaining({ inputTokens: 50 }),
      expect.anything()
    );
  });

  it('bills nobody when the organization read fails, rather than charging the member personally', async () => {
    // A half-resolved pair would skip the member cap and land org usage on the member's own
    // balance, which is worse than the pre-existing behaviour of charging nobody.
    mockFindUserById.mockResolvedValue(user({ organizationId: 'org1', currentCredits: 0 }));
    mockFindOrgById.mockRejectedValue(new Error('organizations read failed'));

    await handler(makeReq({ query: 'onboarding' }, { id: 'u1', tags: [], organizationId: 'org1' }), makeRes());

    expect(mockSemanticSearch).toHaveBeenCalledTimes(1);
    expect(mockRecordOperationalUsage).not.toHaveBeenCalled();
  });
});

/**
 * #2709: the route used to resolve its budgets platform-only, so an Organization/Owner override
 * applied on the chat knowledge-base-search path and did nothing here - the same lever reading
 * differently depending on which surface you asked. These pin the scope the route now derives.
 *
 * The org rung is keyed on MEMBERSHIP, not on `user.organizationId` alone: that field is the
 * selected-org display pointer (#1674), so it selects among the caller's orgs and the membership
 * set is what proves one.
 */
describe('POST /api/data-lakes/semantic-search budget scope (#2709)', () => {
  const budgetScopeArgs = () => mockResolveSearchBudgets.mock.calls[0];

  beforeEach(() => {
    vi.clearAllMocks();
    mockResolveScope.mockResolvedValue(DYNAMIC_SCOPE);
    mockSemanticSearch.mockResolvedValue(EMPTY_RESULT);
    mockResolveSearchBudgets.mockResolvedValue({ maxFiles: 20000, maxChunks: 100000 });
    mockGetEffectiveLLMApiKeys.mockResolvedValue({ openai: 'test-openai-key' });
    mockGetSettingsValue.mockResolvedValue('text-embedding-ada-002');
    mockEmbeddingBackendForModel.mockReturnValue(ModelBackend.OpenAI);
    mockFindUserById.mockResolvedValue(null);
    // clearAllMocks keeps the last-set implementation, so without this the no-org case inherits the
    // membership set of whichever case ran before it.
    mockFindMembershipOrgIds.mockResolvedValue([]);
  });

  it('wires the scoped-settings overlay store through, not just the platform repo', async () => {
    // Without the store the resolver takes the platform path no matter what scope it is handed,
    // so this is half of what made the override inert.
    await handler(makeReq({ query: 'onboarding' }, { id: 'u1', tags: [], organizationId: 'org1' }), makeRes());

    expect(budgetScopeArgs()[0]).toEqual(expect.objectContaining({ scopedSettings: 'SCOPED_SETTINGS_REPO_MARKER' }));
  });

  it('resolves at the org rung when the selected org is one the caller is a member of', async () => {
    mockFindMembershipOrgIds.mockResolvedValue(['org1', 'org2']);

    await handler(makeReq({ query: 'onboarding' }, { id: 'u1', tags: [], organizationId: 'org1' }), makeRes());

    expect(budgetScopeArgs()[2]).toEqual({
      organizationId: 'org1',
      owner: { id: 'org1', type: CreditHolderType.Organization },
    });
  });

  it('ignores a selected org the caller is NOT a member of, rather than reading that org ceiling', async () => {
    // The pointer is user-settable and is not proof of membership (#1674). A stale or forged one
    // must not silently key the budget to an org the caller has no claim on.
    mockFindMembershipOrgIds.mockResolvedValue(['org2', 'org3']);

    await handler(makeReq({ query: 'onboarding' }, { id: 'u1', tags: [], organizationId: 'org1' }), makeRes());

    expect(budgetScopeArgs()[2]).toEqual({
      organizationId: undefined,
      owner: { id: 'u1', type: CreditHolderType.User },
    });
  });

  it('falls back to the user owner rung for a caller with no org at all', async () => {
    await handler(makeReq({ query: 'onboarding' }, { id: 'u1', tags: [] }), makeRes());

    expect(budgetScopeArgs()[2]).toEqual({
      organizationId: undefined,
      owner: { id: 'u1', type: CreditHolderType.User },
    });
  });

  it('scopes the zero-accessible-lakes early return too, whose budgets are echoed as scan.budgets', async () => {
    // The easy site to forget: it returns before the search runs, but its budgets still reach the
    // caller in the response envelope, so a platform-only read here reports the wrong ceiling.
    mockResolveScope.mockResolvedValue({ dataLakeTags: [], dataLakeTagPrefixes: [], lakes: [] });
    mockFindMembershipOrgIds.mockResolvedValue(['org1']);

    await handler(makeReq({ query: 'onboarding' }, { id: 'u1', tags: [], organizationId: 'org1' }), makeRes());

    expect(mockResolveSearchBudgets).toHaveBeenCalledTimes(1);
    expect(budgetScopeArgs()[0]).toEqual(expect.objectContaining({ scopedSettings: 'SCOPED_SETTINGS_REPO_MARKER' }));
    expect(budgetScopeArgs()[2]).toEqual({
      organizationId: 'org1',
      owner: { id: 'org1', type: CreditHolderType.Organization },
    });
  });

  it('reuses the membership set the access gate already resolved, rather than re-querying', async () => {
    // The real gate (resolveRetrievalLakeScope) resolves membership through the same per-request
    // memo, so by the time the budget scope is derived the answer is already on the request. This
    // stands in for that: a route that looked membership up itself would show a call here.
    mockResolveScope.mockImplementation(async (req: { membershipOrgIds?: string[] }) => {
      req.membershipOrgIds = ['org1'];
      return DYNAMIC_SCOPE;
    });

    await handler(makeReq({ query: 'onboarding' }, { id: 'u1', tags: [], organizationId: 'org1' }), makeRes());

    expect(mockFindMembershipOrgIds).not.toHaveBeenCalled();
    expect(budgetScopeArgs()[2]).toEqual({
      organizationId: 'org1',
      owner: { id: 'org1', type: CreditHolderType.Organization },
    });
  });
});

vi.mock('@bike4mind/utils/embeddingProviders', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/utils/embeddingProviders')>()),
  embeddingBackendForModel: mockEmbeddingBackendForModel,
}));
