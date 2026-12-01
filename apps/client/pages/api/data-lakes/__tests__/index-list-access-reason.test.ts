// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  get: null as null | ((req: unknown, res: unknown) => Promise<unknown>),
  toAccessContext: vi.fn(),
  list: vi.fn(),
  listAll: vi.fn(),
  followed: vi.fn(),
  flag: vi.fn(),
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
  isFeatureEnabled: h.flag,
}));
vi.mock('@bike4mind/server-utils/dataLakes/dataLakeScopes', () => ({
  DATA_LAKE_READ_SCOPES: [],
  assertDataLakeWriteScope: vi.fn(),
}));
vi.mock('@bike4mind/server-utils/dataLakes/toAccessContext', () => ({ toAccessContext: h.toAccessContext }));
vi.mock('@server/dataLakes/resolveLakeListRetrievalScope', () => ({ resolveLakeListRetrievalScope: vi.fn() }));
vi.mock('@bike4mind/server-utils/utils/resolveActiveOrg', () => ({ resolveActiveOrg: vi.fn() }));
vi.mock('@bike4mind/server-utils/dataLakes/lakeConfigAuditDb', () => ({ lakeConfigAuditDb: {} }));
vi.mock('@server/dataLakes/lakeConfigAuditPrincipal', () => ({ lakeConfigAuditPrincipal: vi.fn() }));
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
  lakeFollowRepository: { listLakeIdsForUser: h.followed },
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
  h.followed.mockReset().mockResolvedValue(['followed']);
  h.reach.mockReset().mockResolvedValue({ grantedLakeIds: ['granted'], orgGrantedLakes: {} });
  h.flag.mockReset().mockResolvedValue(false);
});

describe('GET /api/data-lakes - accessReason', () => {
  it('labels every row and keeps them all while EnableLakeFollow is off', async () => {
    const data = await run();
    expect(data.map(r => [r.id, r.accessReason])).toEqual([
      ['mine', 'owner'],
      ['tagged', 'tag'],
      ['followed', 'followed'],
      ['unfollowed', 'public'],
      ['granted', 'shared'],
    ]);
  });

  it('with the flag on, drops only the unfollowed public lake', async () => {
    h.flag.mockResolvedValue(true);
    expect((await run()).map(r => r.id)).toEqual(['mine', 'tagged', 'followed', 'granted']);
  });

  it('leaves the admin list unlabeled and unfiltered', async () => {
    h.toAccessContext.mockResolvedValue({ userId: 'admin', isAdmin: true, userTags: [] });
    h.listAll.mockResolvedValue(ROWS);
    h.flag.mockResolvedValue(true);
    const data = await run();
    expect(data).toHaveLength(5);
    expect(data.every(r => r.accessReason === undefined)).toBe(true);
  });
});
