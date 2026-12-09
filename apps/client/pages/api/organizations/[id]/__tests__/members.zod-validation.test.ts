import { describe, it, expect, vi, beforeEach } from 'vitest';
vi.mock('@server/auth/assertOutboundActionAllowed', () => ({
  outboundActionGate: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  assertOutboundActionAllowed: async () => undefined,
}));
import { createMocks } from 'node-mocks-http';
import { OrganizationEvents } from '@bike4mind/common';

const mockRefs = vi.hoisted(() => ({
  postHandler: null as null | ((req: any, res: any) => unknown),
}));

vi.mock('@server/middlewares/baseApi', () => {
  const chain: any = {
    use: () => chain,
    get: () => chain,
    post: (...fns: any[]) => {
      const fn = fns[fns.length - 1];
      mockRefs.postHandler = fn;
      return chain;
    },
    delete: () => chain,
  };
  return { baseApi: () => chain };
});

const addMember = vi.hoisted(() =>
  vi.fn(async () => ({
    user: { id: 'new-u', email: 'new@example.com', level: 'member' },
  }))
);
vi.mock('@bike4mind/services/organizationService/addMember', () => ({ addMember }));
vi.mock('@bike4mind/services/organizationService/getUsers', () => ({ getRoster: vi.fn() }));
vi.mock('@bike4mind/db-core', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/db-core')>()),
  withTransaction: (fn: any) => fn(),
}));
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/database/models/infra/admin/OrganizationModel')>()),
  organizationRepository: {},
}));
vi.mock('@bike4mind/database/models/auth/UserModel', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/database/models/auth/UserModel')>()),
  userRepository: {},
}));
// The lake repos the route passes to the service throw when the handler runs.
vi.mock('@bike4mind/database/models/ai/DataLakeModel', () => ({ dataLakeRepository: {} }));
vi.mock('@bike4mind/database/models/ai/DataLakeAccessGrantModel', () => ({ dataLakeAccessGrantRepository: {} }));
vi.mock('@bike4mind/database/models/ai/LakeConfigChangeEventModel', () => ({ lakeConfigChangeEventRepository: {} }));
vi.mock('@bike4mind/database/models/infra/ops/AdminSettingsModel', () => ({ adminSettingsRepository: {} }));
vi.mock('@bike4mind/database/models/social/GroupModel', () => ({ groupRepository: {} }));
vi.mock('@bike4mind/common', async importOriginal => {
  const actual = await importOriginal<typeof import('@bike4mind/common')>();
  return {
    ...actual,
    toSafeUser: (u: any) => u,
    toSafeUsers: (u: any) => u,
    safeUserResponseSchema: { parse: (x: any) => x },
    safeUsersResponseSchema: { parse: (x: any) => x },
  };
});
vi.mock('@server/utils/respond', () => ({ respond: (_res: any, _schema: any, data: any) => data }));
const logEvent = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('@bike4mind/server-utils/utils/analyticsLog', () => ({ logEvent }));
const { ForbiddenError } = vi.hoisted(() => ({ ForbiddenError: class ForbiddenError extends Error {} }));
vi.mock('@bike4mind/server-utils/utils/errors', () => ({
  BadRequestError: class extends Error {},
  ForbiddenError,
}));

import '@pages/api/organizations/[id]/members/index';

function makeReq(body: unknown, { isAdmin = true }: { isAdmin?: boolean } = {}) {
  const { req, res } = createMocks({ method: 'POST', query: { id: 'org-123' } });
  (req as any).user = { id: 'u1', isAdmin };
  (req as any).ability = null;
  (req as any).body = body;
  (req as any).logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { req, res };
}

describe('POST /api/organizations/[id]/members -- Zod validation', () => {
  beforeEach(() => {
    addMember.mockClear();
    logEvent.mockClear();
  });

  it('records the resolved member ID and trusted actor while retaining the analytics subject', async () => {
    const { req, res } = makeReq({ email: 'new@example.com' });
    Object.assign(req, { user: { id: 'u1', isAdmin: true, impersonatedBy: 'real-admin' } });
    if (!mockRefs.postHandler) throw new Error('POST handler missing');
    await mockRefs.postHandler(req, res);
    expect(logEvent).toHaveBeenCalledExactlyOnceWith(
      {
        userId: 'u1',
        type: OrganizationEvents.ADD_ORG_MEMBER,
        metadata: { organizationId: 'org-123', userId: 'new-u', memberEmail: 'new@example.com', memberLevel: 'member' },
      },
      { ability: null, organizationAuditActorUserId: 'real-admin' }
    );
  });

  it('accepts a real client payload with email (invite by email)', async () => {
    const { req, res } = makeReq({ email: 'new@example.com' });
    await mockRefs.postHandler!(req, res);
    expect(addMember).toHaveBeenCalledOnce();
    const body = addMember.mock.calls[0][1] as any;
    expect(body.email).toBe('new@example.com');
  });

  it('accepts a payload with userId (invite by id)', async () => {
    const { req, res } = makeReq({ userId: 'uid-abc' });
    await mockRefs.postHandler!(req, res);
    expect(addMember).toHaveBeenCalledOnce();
  });

  it('accepts force flag alongside email', async () => {
    const { req, res } = makeReq({ email: 'new@example.com', force: true });
    await mockRefs.postHandler!(req, res);
    expect(addMember).toHaveBeenCalledOnce();
  });

  it('strips unknown keys -- organizationId in body cannot override the path param', async () => {
    const { req, res } = makeReq({ email: 'new@example.com', organizationId: 'attacker-org' });
    await mockRefs.postHandler!(req, res);
    // body schema only allows userId, email, force -- organizationId stripped
    const calledBody = addMember.mock.calls[0][1] as any;
    // service is called with organizationId from req.query, not from body
    expect(calledBody.organizationId).toBe('org-123');
  });

  it.each([
    ['by email', { email: 'someone@example.com' }],
    ['by user id', { userId: 'uid-abc' }],
  ])('refuses a direct add %s from a non-admin before any lookup', async (_label, body) => {
    const { req, res } = makeReq(body, { isAdmin: false });
    await expect(mockRefs.postHandler!(req, res)).rejects.toThrow(ForbiddenError);
    expect(addMember).not.toHaveBeenCalled();
  });
});
