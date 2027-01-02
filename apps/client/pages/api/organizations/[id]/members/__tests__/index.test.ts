import { describe, it, expect, vi, beforeEach } from 'vitest';
const recordHandover = vi.hoisted(() => vi.fn(async (): Promise<unknown> => undefined));
const trackHandover = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => recordHandover));
vi.mock('@bike4mind/server-utils/services/publish/exploreListingLog', () => ({
  trackExploreListingHandover: trackHandover,
}));
vi.mock('@server/auth/assertOutboundActionAllowed', () => ({
  outboundActionGate: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  assertOutboundActionAllowed: async () => undefined,
}));
import { createMocks } from 'node-mocks-http';

/**
 * DELETE /api/organizations/[id]/members (leave) returns the updated org, which
 * is written into the client query cache. It must be routed through
 * toSafeOrganization so a leaving member does not receive billing identifiers.
 */

type RosterHandler = (req: unknown, res: unknown) => unknown;

const mockRefs = vi.hoisted(() => ({
  deleteHandler: null as null | ((req: any, res: any) => unknown),
  getHandler: null as null | RosterHandler,
  postHandler: null as null | ((req: unknown, res: unknown) => unknown),
}));

// Set by the withTransaction mock only after the wrapped callback resolves, so a test can assert the
// notifier saw a committed transaction rather than merely that both were called in some order.
const txState = vi.hoisted(() => ({ committed: false }));

const assertDataLakeShareScope = vi.hoisted(() => vi.fn());
const lakeConfigAuditPrincipal = vi.hoisted(() => vi.fn(() => undefined as unknown));
vi.mock('@bike4mind/server-utils/dataLakes/dataLakeScopes', () => ({
  assertDataLakeShareScope,
  DATA_LAKE_SHARE_SCOPES: ['datalake:share'],
}));
vi.mock('@server/dataLakes/lakeConfigAuditPrincipal', () => ({ lakeConfigAuditPrincipal }));

vi.mock('@server/middlewares/baseApi', () => {
  const chain: any = {
    use: () => chain,
    get: (fn: RosterHandler) => {
      mockRefs.getHandler = fn;
      return chain;
    },
    post: (...fns: unknown[]) => {
      mockRefs.postHandler = fns[fns.length - 1] as (req: unknown, res: unknown) => unknown;
      return chain;
    },
    delete: (fn: any) => {
      mockRefs.deleteHandler = fn;
      return chain;
    },
  };
  return { baseApi: () => chain };
});

const leave = vi.hoisted(() =>
  vi.fn(async () => ({
    id: 'org1',
    userId: 'owner1',
    name: 'Acme',
    billingContact: 'billing@acme.com',
    stripeCustomerId: 'cus_SECRET',
    users: [],
  }))
);
const reportAndNotifyKeptPersonalLakeShares = vi.hoisted(() => vi.fn().mockResolvedValue(1));
vi.mock('@server/utils/keptPersonalLakeSharesNotifier', () => ({ reportAndNotifyKeptPersonalLakeShares }));
const refreshSeatEntitlements = vi.hoisted(() => vi.fn(async (_userId: string) => ({ committed: txState.committed })));
vi.mock('@server/organizations/refreshSeatEntitlements', () => ({ refreshSeatEntitlements }));
const rescope = vi.hoisted(() =>
  vi.fn(async (_ids: string[], _logger?: unknown) => ({ committed: txState.committed }))
);
vi.mock('@server/websocket/rescopeUserSubscriptions', () => ({ rescopeUserSubscriptions: rescope }));
const getRoster = vi.hoisted(() =>
  vi.fn(async () => ({
    organization: {
      id: 'org1',
      userId: 'owner1',
      adminUserIds: ['manager1'],
      customRoles: [{ id: 'r1', name: 'Auditor', permissions: ['viewAudit'], memberUserIds: ['member2', 'manager1'] }],
      users: [
        { userId: 'manager1', permissions: ['read'] },
        { userId: 'member2', permissions: ['read'] },
      ],
    },
    users: [
      { id: 'owner1', name: 'Olive Owner', username: 'olive', email: 'olive@acme.test', isBanned: false },
      { id: 'manager1', name: 'Max Manager', username: 'max', email: 'max@acme.test', isBanned: false },
      { id: 'member2', name: 'Mia Member', username: 'mia', email: 'mia@acme.test', isBanned: true },
    ],
  }))
);
const addMember = vi.hoisted(() =>
  vi.fn(async () => ({ user: { id: 'newbie', name: 'New Bie', username: 'newbie', email: 'newbie@acme.test' } }))
);
vi.mock('@bike4mind/services/organizationService/addMember', () => ({ addMember }));
vi.mock('@bike4mind/services/organizationService/leave', () => ({ leave }));
vi.mock('@bike4mind/services/organizationService/getUsers', () => ({ getRoster }));
vi.mock('@bike4mind/db-core', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/db-core')>()),
  withTransaction: async (fn: any) => {
    const result = await fn();
    txState.committed = true;
    return result;
  },
}));
// The lake repos the route passes to the service throw when the handler runs.
vi.mock('@bike4mind/database/models/ai/DataLakeModel', () => ({ dataLakeRepository: {} }));
vi.mock('@bike4mind/database/models/ai/DataLakeAccessGrantModel', () => ({ dataLakeAccessGrantRepository: {} }));
vi.mock('@bike4mind/database/models/ai/DataLakeGrantOfferModel', () => ({ dataLakeGrantOfferRepository: {} }));
vi.mock('@bike4mind/database/models/ai/LakeConfigChangeEventModel', () => ({ lakeConfigChangeEventRepository: {} }));
vi.mock('@bike4mind/database/models/infra/ops/AdminSettingsModel', () => ({ adminSettingsRepository: {} }));
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/database/models/infra/admin/OrganizationModel')>()),
  organizationRepository: {},
}));
const recordOrganizationRead = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('@server/utils/orgReadAudit', () => ({ recordOrganizationRead }));
vi.mock('@bike4mind/database/models/auth/UserModel', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/database/models/auth/UserModel')>()),
  userRepository: {},
}));
vi.mock('@bike4mind/database/models/auth/UserApiKeyModel', () => ({ userApiKeyRepository: {} }));
vi.mock('@bike4mind/server-utils/utils/analyticsLog', () => ({ logEvent: vi.fn().mockResolvedValue(undefined) }));

import '@pages/api/organizations/[id]/members/index';

describe('DELETE /api/organizations/[id]/members (leave) - safe serialization', () => {
  beforeEach(() => {
    leave.mockClear();
    assertDataLakeShareScope.mockClear();
    assertDataLakeShareScope.mockImplementation(() => {});
    lakeConfigAuditPrincipal.mockClear();
    lakeConfigAuditPrincipal.mockReturnValue(undefined);
  });

  it('strips billing identifiers from the org returned to a leaving member', async () => {
    const { req, res } = createMocks({ method: 'DELETE', query: { id: 'org1' } });
    // A member (not the owner) leaving.
    (req as any).user = { id: 'member2', isAdmin: false };
    (req as any).ability = {};
    await mockRefs.deleteHandler!(req, res);

    const body = res._getJSONData();
    expect(body.name).toBe('Acme');
    expect('stripeCustomerId' in body).toBe(false);
    expect('billingContact' in body).toBe(false);
    expect(JSON.stringify(body)).not.toContain('cus_SECRET');
  });

  // Leaving expires the member's grants on the org's lakes and can pass ownership of lakes they
  // created to the billing owner. A scope-less route is fail-OPEN, so before this any valid key
  // could do that. In-handler rather than on baseApi() so GET/POST keep their current behaviour.
  it('refuses a key without datalake:share BEFORE any membership write', async () => {
    assertDataLakeShareScope.mockImplementation(() => {
      throw new Error('This API key cannot change who can reach a data lake; datalake:share is required');
    });

    const { req, res } = createMocks({ method: 'DELETE', query: { id: 'org1' } });
    (req as any).user = { id: 'member2', isAdmin: false };
    (req as any).ability = {};
    (req as any).apiKeyInfo = { keyId: 'key-7', scopes: [] };

    await expect(mockRefs.deleteHandler!(req, res)).rejects.toThrow('datalake:share');
    expect(leave).not.toHaveBeenCalled();
  });

  it('threads the API-key audit principal and the logger into the departure', async () => {
    // Without the principal the lake audit rows record `principalKind: 'user'` and the key id is
    // lost, so a scripted departure reads as the member clicking Leave themselves.
    lakeConfigAuditPrincipal.mockReturnValue({
      principalKind: 'apiKey',
      principalId: 'key-7',
      onBehalfOfUserId: 'member2',
    });

    const { req, res } = createMocks({ method: 'DELETE', query: { id: 'org1' } });
    const user = { id: 'member2', isAdmin: false };
    const logger = { warn: vi.fn() };
    (req as any).user = user;
    (req as any).ability = {};
    (req as any).apiKeyInfo = { keyId: 'key-7', scopes: ['datalake:share'] };
    (req as any).logger = logger;

    await mockRefs.deleteHandler!(req, res);

    expect(lakeConfigAuditPrincipal).toHaveBeenCalledWith(user, { keyId: 'key-7', scopes: ['datalake:share'] });
    expect(leave).toHaveBeenCalledWith(
      user,
      expect.anything(),
      expect.objectContaining({
        auditPrincipal: { principalKind: 'apiKey', principalId: 'key-7', onBehalfOfUserId: 'member2' },
        logger,
      })
    );
  });
});

describe('DELETE /api/organizations/[id]/members (leave) - personal-lake shares kept', () => {
  beforeEach(() => {
    txState.committed = false;
  });

  it('reports and notifies once after the commit, and returns no count to the leaver', async () => {
    reportAndNotifyKeptPersonalLakeShares.mockClear();
    let committedWhenNotified: boolean | undefined;
    reportAndNotifyKeptPersonalLakeShares.mockImplementationOnce(async () => {
      committedWhenNotified = txState.committed;
      return 1;
    });
    const { req, res } = createMocks({ method: 'DELETE', query: { id: 'org1' } });
    (req as any).user = { id: 'member2', isAdmin: false };
    (req as any).ability = {};

    await mockRefs.deleteHandler!(req, res);

    expect(reportAndNotifyKeptPersonalLakeShares).toHaveBeenCalledTimes(1);
    expect(reportAndNotifyKeptPersonalLakeShares).toHaveBeenCalledWith(
      'member2',
      expect.objectContaining({ id: 'org1', name: 'Acme', userId: 'owner1' }),
      undefined
    );
    expect(committedWhenNotified).toBe(true);
    const body = res._getJSONData();
    expect('personalLakeSharesKept' in body).toBe(false);
  });

  it('never notifies when the service call rejects', async () => {
    reportAndNotifyKeptPersonalLakeShares.mockClear();
    refreshSeatEntitlements.mockClear();
    leave.mockRejectedValueOnce(new Error('boom'));
    const { req, res } = createMocks({ method: 'DELETE', query: { id: 'org1' } });
    (req as any).user = { id: 'member2', isAdmin: false };
    (req as any).ability = {};

    await expect(mockRefs.deleteHandler!(req, res)).rejects.toThrow('boom');

    expect(reportAndNotifyKeptPersonalLakeShares).not.toHaveBeenCalled();
    expect(refreshSeatEntitlements).not.toHaveBeenCalled();
  });

  it("refreshes the leaver's seat entitlements after the commit", async () => {
    refreshSeatEntitlements.mockClear();
    const { req, res } = createMocks({ method: 'DELETE', query: { id: 'org1' } });
    Object.assign(req, { user: { id: 'member2', isAdmin: false }, ability: {} });

    await mockRefs.deleteHandler!(req, res);

    expect(refreshSeatEntitlements).toHaveBeenCalledTimes(1);
    expect(refreshSeatEntitlements).toHaveBeenCalledWith('member2');
    await expect(refreshSeatEntitlements.mock.results[0].value).resolves.toEqual({ committed: true });
  });

  it('rescopes live subscriptions for the leaver after the commit, and not on a failed leave', async () => {
    rescope.mockClear();
    const { req, res } = createMocks({ method: 'DELETE', query: { id: 'org1' } });
    Object.assign(req, { user: { id: 'member2', isAdmin: false }, ability: {} });
    await mockRefs.deleteHandler!(req, res);
    expect(rescope).toHaveBeenCalledExactlyOnceWith(['member2'], undefined);
    await expect(rescope.mock.results[0].value).resolves.toEqual({ committed: true });

    rescope.mockClear();
    leave.mockRejectedValueOnce(new Error('boom'));
    await expect(mockRefs.deleteHandler!(req, res)).rejects.toThrow('boom');
    expect(rescope).not.toHaveBeenCalled();
  });

  it("logs the leaver's listed pages after the commit", async () => {
    recordHandover.mockClear().mockImplementation(async () => ({ committed: txState.committed }));
    const { req, res } = createMocks({ method: 'DELETE', query: { id: 'org1' } });
    Object.assign(req, { user: { id: 'member2', isAdmin: false }, ability: {} });
    await mockRefs.deleteHandler!(req, res);
    expect(trackHandover).toHaveBeenLastCalledWith('org1', 'member2', undefined);
    await expect(recordHandover.mock.results[0].value).resolves.toEqual({ committed: true });
  });
});

describe('GET /api/organizations/[id]/members - roster visibility by role', () => {
  const fetchRoster = async (user: { id: string; isAdmin?: boolean }) => {
    const { req, res } = createMocks({ method: 'GET', query: { id: 'org1' } });
    Object.assign(req, { user });
    await mockRefs.getHandler!(req, res);
    expect(res._getStatusCode()).toBe(200);
    return res._getJSONData() as Array<Record<string, unknown>>;
  };

  it.each([
    ['owner', { id: 'owner1' }],
    ['manager', { id: 'manager1' }],
    ['staff (site admin)', { id: 'staff1', isAdmin: true }],
  ])('gives the %s every member with their email', async (_role, user) => {
    const roster = await fetchRoster(user);
    expect(roster.map(member => member.email)).toEqual(['olive@acme.test', 'max@acme.test', 'mia@acme.test']);
  });

  it("names each member's custom role to everyone, without its permissions", async () => {
    const roster = await fetchRoster({ id: 'manager1' });
    // The manager is also on the role's list, and reads as a manager.
    expect(roster.map(member => member.customRole)).toEqual([null, null, { id: 'r1', name: 'Auditor' }]);
    const plain = await fetchRoster({ id: 'member2' });
    expect(plain[2].customRole).toEqual({ id: 'r1', name: 'Auditor' });
    expect(JSON.stringify(plain)).not.toContain('viewAudit');
  });

  it('gives a plain member names only, with no email anywhere in the response', async () => {
    const roster = await fetchRoster({ id: 'member2' });
    expect(roster.map(member => member.name)).toEqual(['Olive Owner', 'Max Manager', 'Mia Member']);
    for (const member of roster) expect('email' in member).toBe(false);
    expect(JSON.stringify(roster)).not.toContain('@acme.test');
    // The "Deactivated" chip still renders for members.
    expect(roster[2].isBanned).toBe(true);
  });
});

describe('GET /api/organizations/[id]/members - staff read recording', () => {
  beforeEach(() => recordOrganizationRead.mockClear());

  const requestRoster = (user: { id: string; isAdmin?: boolean }) => {
    const { req, res } = createMocks({ method: 'GET', query: { id: 'org1' } });
    Object.assign(req, { user });
    return { req, res };
  };

  it('records the roster read against the organization before responding', async () => {
    const { req, res } = requestRoster({ id: 'staff1', isAdmin: true });
    await mockRefs.getHandler!(req, res);
    expect(recordOrganizationRead).toHaveBeenCalledWith(req, [expect.objectContaining({ id: 'org1' })], {
      view: 'roster',
    });
    expect(res._getStatusCode()).toBe(200);
  });

  it('serves nothing when the read cannot be recorded', async () => {
    recordOrganizationRead.mockRejectedValueOnce(new Error('audit down'));
    const { req, res } = requestRoster({ id: 'staff1', isAdmin: true });
    await expect(mockRefs.getHandler!(req, res)).rejects.toThrow('audit down');
    expect(res._isEndCalled()).toBe(false);
  });

  it('records nothing when the roster read is refused for another organization', async () => {
    getRoster.mockRejectedValueOnce(new Error('Organization with ID org1 not found'));
    const { req, res } = requestRoster({ id: 'outsider' });
    await expect(mockRefs.getHandler!(req, res)).rejects.toThrow('not found');
    expect(recordOrganizationRead).not.toHaveBeenCalled();
    expect(res._isEndCalled()).toBe(false);
  });
});

describe('POST /api/organizations/[id]/members (direct add) - orgs:manage gate', () => {
  beforeEach(() => addMember.mockClear());

  const post = (user: Record<string, unknown>) => {
    const { req, res } = createMocks({ method: 'POST', query: { id: 'org1' }, body: { userId: 'newbie' } });
    Object.assign(req, { user, logger: { info: vi.fn() }, ability: {} });
    return { req, res };
  };

  it('refuses a delegate holding only users:moderate and adds nobody', async () => {
    const { req, res } = post({ id: 'd1', isAdmin: false, adminPermissions: ['users:moderate'] });
    await expect(mockRefs.postHandler!(req, res)).rejects.toMatchObject({ statusCode: 403 });
    expect(addMember).not.toHaveBeenCalled();
  });

  it('refuses a plain org manager and adds nobody', async () => {
    const { req, res } = post({ id: 'manager1', isAdmin: false });
    await expect(mockRefs.postHandler!(req, res)).rejects.toMatchObject({ statusCode: 403 });
    expect(addMember).not.toHaveBeenCalled();
  });

  it('lets an orgs:manage delegate add the member, acting as the caller', async () => {
    const user = { id: 'd1', isAdmin: false, adminPermissions: ['orgs:manage'] };
    const { req, res } = post(user);
    await mockRefs.postHandler!(req, res);
    expect(addMember).toHaveBeenCalledTimes(1);
    expect(addMember).toHaveBeenCalledWith(
      user,
      expect.objectContaining({ organizationId: 'org1', userId: 'newbie' }),
      expect.anything()
    );
  });
});
