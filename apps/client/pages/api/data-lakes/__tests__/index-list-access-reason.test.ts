// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  get: null as null | ((req: unknown, res: unknown) => Promise<unknown>),
  toAccessContext: vi.fn(),
  list: vi.fn(),
  listAll: vi.fn(),
  followed: vi.fn(),
  reach: vi.fn(),
}));

vi.mock('@server/entitlements/lakePlanGate', () => ({ assertLakePlanAllowed: vi.fn() }));
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const chain: Record<string, unknown> = {};
    chain.use = () => chain;
    chain.get = (fn: typeof h.get) => ((h.get = fn), chain);
    chain.post = () => chain;
    return chain;
  },
}));
vi.mock('@bike4mind/server-utils/middlewares/featureFlag', () => ({
  requireFeatureEnabled: () => (_r: unknown, _s: unknown, next: () => void) => next(),
}));
vi.mock('@server/dataLakes/resolveCallerFollowedLakeIds', () => ({ resolveCallerFollowedLakeIds: h.followed }));
vi.mock('@bike4mind/server-utils/dataLakes/dataLakeScopes', () => ({
  DATA_LAKE_READ_SCOPES: [],
  assertDataLakeWriteScope: vi.fn(),
}));
vi.mock('@bike4mind/server-utils/dataLakes/toAccessContext', () => ({ toAccessContext: h.toAccessContext }));
vi.mock('@server/dataLakes/resolveLakeListRetrievalScope', () => ({ resolveLakeListRetrievalScope: vi.fn() }));
vi.mock('@bike4mind/server-utils/utils/resolveActiveOrg', () => ({ resolveActiveOrg: vi.fn() }));
vi.mock('@bike4mind/server-utils/dataLakes/lakeConfigAuditDb', () => ({ lakeConfigAuditDb: {} }));
vi.mock('@server/dataLakes/lakeConfigAuditPrincipal', () => ({ lakeConfigAuditPrincipal: vi.fn() }));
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
    listDataLakes: h.list,
    listAllDataLakes: h.listAll,
    resolveEnforceReadGrantsResult: vi.fn(async () => ({ enforced: true, readSucceeded: true })),
    grantedLakeReachFor: h.reach,
  },
}));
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

const base = { isOwn: false, canManage: false };
const ROWS = [
  { ...base, id: 'mine', isOwn: true, canManage: true, isPublic: true },
  { ...base, id: 'tagged', isPublic: true, requiredUserTag: 'beta' },
  { ...base, id: 'followed', isPublic: true },
  { ...base, id: 'unfollowed', isPublic: true },
  { ...base, id: 'granted', isPublic: true },
];

const run = async () => {
  const res = { json: vi.fn(), status: vi.fn().mockReturnThis() };
  await h.get!({ query: {}, logger: { warn: vi.fn() }, user: { id: 'caller' } }, res);
  return (res.json.mock.calls[0][0] as { data: { id: string; accessReason?: string }[] }).data;
};

beforeEach(() => {
  h.toAccessContext.mockReset().mockResolvedValue({
    userId: 'caller',
    isAdmin: false,
    userTags: ['beta'],
    organizationIds: [],
    entitlementKeys: [],
  });
  h.list.mockReset().mockResolvedValue(ROWS);
  h.listAll.mockReset();
  h.followed.mockReset().mockResolvedValue(undefined);
  h.reach.mockReset().mockResolvedValue({ grantedLakeIds: ['granted'], orgGrantedLakes: {} });
});

describe('GET /api/data-lakes - accessReason', () => {
  it('labels every row and keeps them all while EnableLakeFollow is off', async () => {
    const data = await run();
    expect(data.map(r => [r.id, r.accessReason])).toEqual([
      ['mine', 'owner'],
      ['tagged', 'tag'],
      ['followed', 'public'],
      ['unfollowed', 'public'],
      ['granted', 'shared'],
    ]);
  });

  it('with the flag on, drops only the unfollowed public lake', async () => {
    h.followed.mockResolvedValue(['followed']);
    expect((await run()).map(r => r.id)).toEqual(['mine', 'tagged', 'followed', 'granted']);
  });

  it('leaves the admin list unlabeled and unfiltered', async () => {
    h.toAccessContext.mockResolvedValue({ userId: 'admin', isAdmin: true, userTags: [] });
    h.listAll.mockResolvedValue(ROWS);
    h.followed.mockResolvedValue(['followed']);
    const data = await run();
    expect(data).toHaveLength(5);
    expect(data.every(r => r.accessReason === undefined)).toBe(true);
  });
});
