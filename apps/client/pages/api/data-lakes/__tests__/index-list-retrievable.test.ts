// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { captured, mockToAccessContext, mockResolveScope, mockListAll, mockList } = vi.hoisted(() => ({
  captured: {} as { get?: (req: unknown, res: unknown) => Promise<unknown> },
  mockToAccessContext: vi.fn(),
  mockResolveScope: vi.fn(),
  mockListAll: vi.fn(),
  mockList: vi.fn(),
}));

// The plan gate has its own tests (server/entitlements/lakePlanGate.test.ts).
vi.mock('@server/entitlements/lakePlanGate', () => ({ assertLakePlanAllowed: vi.fn(async () => undefined) }));
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const chain: Record<string, unknown> = {};
    chain.use = () => chain;
    chain.get = (fn: (req: unknown, res: unknown) => Promise<unknown>) => {
      captured.get = fn;
      return chain;
    };
    chain.post = () => chain;
    return chain;
  },
}));
vi.mock('@bike4mind/server-utils/middlewares/featureFlag', () => ({
  requireFeatureEnabled: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  isFeatureEnabled: vi.fn(async () => false),
}));
vi.mock('@bike4mind/server-utils/dataLakes/dataLakeScopes', () => ({
  DATA_LAKE_READ_SCOPES: [],
  assertDataLakeWriteScope: vi.fn(),
}));
vi.mock('@bike4mind/server-utils/dataLakes/toAccessContext', () => ({ toAccessContext: mockToAccessContext }));
vi.mock('@server/dataLakes/resolveLakeListRetrievalScope', () => ({ resolveLakeListRetrievalScope: mockResolveScope }));
vi.mock('@bike4mind/server-utils/utils/resolveActiveOrg', () => ({ resolveActiveOrg: vi.fn() }));
vi.mock('@server/dataLakes/resolveCallerFollowedLakeIds', () => ({
  resolveCallerFollowedLakeIds: vi.fn(async () => undefined),
}));
vi.mock('@bike4mind/services/dataLakeService/listDataLakes', async importOriginal => {
  const root = await import('@bike4mind/services');
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    listAllDataLakes: root.dataLakeService.listAllDataLakes,
    listDataLakes: root.dataLakeService.listDataLakes,
  };
});
vi.mock('@bike4mind/database/models/ai/DataLakeModel', async importOriginal => {
  const root = await import('@bike4mind/database');
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    dataLakeRepository: root.dataLakeRepository,
  };
});
vi.mock('@bike4mind/database/models/ai/DataLakeAccessGrantModel', async importOriginal => {
  const root = await import('@bike4mind/database');
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    dataLakeAccessGrantRepository: root.dataLakeAccessGrantRepository,
  };
});
vi.mock('@bike4mind/database/models/ai/DataLakeProposalModel', async importOriginal => {
  const root = await import('@bike4mind/database');
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    dataLakeProposalRepository: root.dataLakeProposalRepository,
  };
});
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', async importOriginal => {
  const root = await import('@bike4mind/database');
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    organizationRepository: root.organizationRepository,
  };
});
vi.mock('@bike4mind/database/models/auth/UserModel', async importOriginal => {
  const root = await import('@bike4mind/database');
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    userRepository: root.userRepository,
  };
});
vi.mock('@bike4mind/database/models/infra/ops/AdminSettingsModel', async importOriginal => {
  const root = await import('@bike4mind/database');
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    adminSettingsRepository: root.adminSettingsRepository,
  };
});
vi.mock('@bike4mind/database/models/infra/ops/FallbackLakeSettingModel', async importOriginal => {
  const root = await import('@bike4mind/database');
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    fallbackLakeSettingsRepository: root.fallbackLakeSettingsRepository,
  };
});
vi.mock('@bike4mind/database/models/infra/integrations/OrgGitHubLakeConnectionModel', async importOriginal => {
  const root = await import('@bike4mind/database');
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    orgGitHubLakeConnectionRepository: root.orgGitHubLakeConnectionRepository,
  };
});
vi.mock('@bike4mind/services/dataLakeService/resolveLakeReadAccess', async importOriginal => {
  const root = await import('@bike4mind/services');
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    resolveEnforceReadGrantsResult: root.dataLakeService.resolveEnforceReadGrantsResult,
    grantedLakeReachFor: root.dataLakeService.grantedLakeReachFor,
  };
});
vi.mock('@bike4mind/services', () => ({
  dataLakeService: {
    listAllDataLakes: mockListAll,
    listDataLakes: mockList,
    resolveEnforceReadGrantsResult: vi.fn(async () => ({ enforced: false, readSucceeded: true })),
    grantedLakeReachFor: vi.fn(async () => ({ grantedLakeIds: [], orgGrantedLakes: {} })),
  },
}));
vi.mock('@bike4mind/server-utils/dataLakes/lakeConfigAuditDb', () => ({ lakeConfigAuditDb: {} }));
vi.mock('@server/dataLakes/lakeConfigAuditPrincipal', () => ({ lakeConfigAuditPrincipal: vi.fn() }));
vi.mock('@bike4mind/database', () => ({
  dataLakeRepository: {},
  dataLakeAccessGrantRepository: {},
  dataLakeProposalRepository: {},
  organizationRepository: {},
  userRepository: {},
  adminSettingsRepository: {},
  fallbackLakeSettingsRepository: {},
  orgGitHubLakeConnectionRepository: {},
}));

import '../index';

const ROWS = [
  { id: 'own', datalakeTag: 'datalake:own' },
  { id: 'other', datalakeTag: 'datalake:other' },
];
const scopeOf = (tags: string[], lakeViewComplete?: boolean) => ({
  lakeViewComplete,
  lakes: tags.map(datalakeTag => ({ datalakeTag })),
});

const makeRes = () => ({ json: vi.fn(), status: vi.fn().mockReturnThis() });
const OPT_IN = { includeRetrievability: 'true' };
const makeReq = (query: Record<string, unknown> = OPT_IN) => ({
  query,
  logger: { warn: vi.fn(), error: vi.fn() },
  user: { id: 'caller' },
});
const bodyOf = (res: ReturnType<typeof makeRes>) =>
  (res.json.mock.calls[0][0] as { data: { id: string; retrievable?: boolean }[] }).data;

beforeEach(() => {
  mockToAccessContext.mockReset().mockResolvedValue({ userId: 'caller', isAdmin: true, userTags: [] });
  mockListAll.mockReset().mockResolvedValue(ROWS);
  mockList.mockReset().mockResolvedValue(ROWS);
  mockResolveScope.mockReset().mockResolvedValue(scopeOf(['datalake:own']));
});

describe('GET /api/data-lakes - retrievable label', () => {
  it('labels admin rows against the list retrieval scope when opted in', async () => {
    const req = makeReq();
    const res = makeRes();
    await captured.get!(req, res);

    expect(mockResolveScope).toHaveBeenCalledWith(req, undefined);
    expect(bodyOf(res)).toEqual([
      { id: 'own', datalakeTag: 'datalake:own', retrievable: true },
      { id: 'other', datalakeTag: 'datalake:other', retrievable: false },
    ]);
  });

  it('labels non-admin rows too', async () => {
    mockToAccessContext.mockResolvedValue({ userId: 'caller', isAdmin: false, userTags: [] });
    const res = makeRes();
    await captured.get!(makeReq(), res);

    expect(mockList).toHaveBeenCalled();
    expect(bodyOf(res).map(l => l.retrievable)).toEqual([true, false]);
  });

  it('keeps the CALLER label when ?preauthorizableFor relabels admission for another user', async () => {
    const req = makeReq({ ...OPT_IN, preauthorizableFor: '507f1f77bcf86cd799439011' });
    const res = makeRes();
    await captured.get!(req, res);

    expect(mockResolveScope).toHaveBeenCalledWith(req, undefined);
    expect(bodyOf(res).map(l => l.retrievable)).toEqual([true, false]);
  });

  it('serves unlabeled rows and warns when the scope cannot be resolved', async () => {
    mockResolveScope.mockRejectedValue(new Error('entitlements down'));
    const req = makeReq();
    const res = makeRes();
    await captured.get!(req, res);

    expect(bodyOf(res)).toEqual(ROWS);
    expect(req.logger.warn).toHaveBeenCalled();
  });

  it('serves unlabeled rows when the scope reports an incomplete lake view', async () => {
    mockResolveScope.mockResolvedValue(scopeOf([], false));
    const res = makeRes();
    await captured.get!(makeReq(), res);

    expect(bodyOf(res).every(l => l.retrievable === undefined)).toBe(true);
  });

  it('does not resolve or label anything unless the caller opts in', async () => {
    const res = makeRes();
    await captured.get!(makeReq({}), res);

    expect(mockResolveScope).not.toHaveBeenCalled();
    expect(bodyOf(res)).toEqual(ROWS);
  });

  it('hands the raw sessionId to the session-aware scope', async () => {
    const req = makeReq({ ...OPT_IN, sessionId: 'sess-1' });
    await captured.get!(req, makeRes());

    expect(mockResolveScope).toHaveBeenCalledWith(req, 'sess-1');
  });

  it('fails the request when the list rejects, even though the label scope resolved', async () => {
    mockListAll.mockRejectedValue(new Error('list down'));
    const res = makeRes();

    await expect(captured.get!(makeReq(), res)).rejects.toThrow('list down');
    expect(res.json).not.toHaveBeenCalled();
  });
});
