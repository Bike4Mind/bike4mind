import { describe, it, expect, vi, beforeEach } from 'vitest';
vi.mock('@server/auth/assertOutboundActionAllowed', () => ({
  outboundActionGate: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  assertOutboundActionAllowed: async () => undefined,
}));
import { createMocks } from 'node-mocks-http';
import { ZodError } from 'zod';
vi.mock('@bike4mind/server-utils/utils/organizationAudit', () => ({
  recordOrganizationAuditEvent: vi.fn(),
}));

/**
 * GET /api/[type]/[id]/invites delegates listing to sharingService.listInvitesForDocument
 * (share-scoped auth lives in the service). These assert the delegation + arg shape,
 * the raw-array response, and the type/id guards.
 */

const TOKEN = 'wVvJ0hEr1sKq7nQ9YpB2fL4dXz8TcMuGaSiN3ROZjkw';

const mockRefs = vi.hoisted(() => ({
  getHandler: null as null | ((req: any, res: any) => unknown),
  postHandler: null as null | ((req: any, res: any) => unknown),
  deleteHandler: null as null | ((req: any, res: any) => unknown),
  postMiddleware: [] as unknown[],
  accounts: [] as Array<{ email: string }>,
}));

vi.mock('@server/middlewares/baseApi', () => {
  const chain: any = {
    use: () => chain,
    get: (fn: any) => {
      mockRefs.getHandler = fn;
      return chain;
    },
    post: (...fns: any[]) => {
      mockRefs.postMiddleware = fns.slice(0, -1);
      mockRefs.postHandler = fns[fns.length - 1];
      return chain;
    },
    delete: (fn: any) => {
      mockRefs.deleteHandler = fn;
      return chain;
    },
  };
  return { baseApi: () => chain };
});

const listInvitesForDocument = vi.hoisted(() => vi.fn());
const cancelInvite = vi.hoisted(() => vi.fn());
const createInvite = vi.hoisted(() => vi.fn());
const groupFindById = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/services', () => ({
  sharingService: { listInvitesForDocument, createInvite, cancelInvite },
}));

const tryAddWithinLimitFixedWindow = vi.hoisted(() => vi.fn());
const decrementCounter = vi.hoisted(() => vi.fn());
const rateLimit = vi.hoisted(() => vi.fn((options: unknown) => ({ rateLimitOptions: options })));
vi.mock('@bike4mind/server-utils/middlewares/rateLimit', () => ({ rateLimit }));

const sendInviteNotificationEmails = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock('@server/utils/mailer/inviteNotificationEmail', () => ({
  getInviteTypeName: () => 'file',
  sendInviteNotificationEmails,
}));

vi.mock('@bike4mind/database', () => ({
  spaceAuditRepository: { record: vi.fn(async () => undefined) },
  spaceRepository: {},
  cacheRepository: { tryAddWithinLimitFixedWindow, decrementCounter },
  User: { find: () => ({ collation: () => ({ lean: () => Promise.resolve(mockRefs.accounts) }) }) },
  FabFile: { findById: () => Promise.resolve({ fileName: 'report.pdf' }) },
  Group: { findById: groupFindById },
  Session: {},
  Project: {},
  Organization: {},
  withTransaction: (fn: any) => fn(),
  fabFileRepository: {},
  sessionRepository: {},
  userRepository: {},
  organizationRepository: {},
  projectRepository: {},
  inviteRepository: {},
}));

vi.mock('@bike4mind/services/sharingService', () => ({ listInvitesForDocument, createInvite, cancelInvite }));
vi.mock('@bike4mind/database/models/content/FabFileModel', () => ({
  FabFile: { findById: () => Promise.resolve({ fileName: 'report.pdf' }) },
  fabFileRepository: {},
}));
vi.mock('@bike4mind/database/models/social/GroupModel', () => ({ Group: { findById: groupFindById } }));
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', () => ({
  Organization: {},
  organizationRepository: {},
}));
vi.mock('@bike4mind/database/models/auth/SessionModel', () => ({ Session: {}, sessionRepository: {} }));
vi.mock('@bike4mind/database/models/auth/UserModel', () => ({
  User: { find: () => ({ collation: () => ({ lean: () => Promise.resolve(mockRefs.accounts) }) }) },
}));
vi.mock('@bike4mind/database/models/content/ProjectModel', () => ({ projectRepository: {} }));
vi.mock('@bike4mind/database/models/infra/admin/SpaceModel', () => ({ spaceRepository: {} }));
vi.mock('@bike4mind/database/models/social/InviteModel', () => ({ inviteRepository: {} }));

vi.mock('@bike4mind/server-utils/utils/adminAudit', () => ({
  recordAdminActionFromRequest: vi.fn().mockResolvedValue(null),
}));
vi.mock('@bike4mind/server-utils/utils/analyticsLog', () => ({ logEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@bike4mind/server-utils/utils/eventBus', () => ({ EmailEvents: { Send: { publish: vi.fn() } } }));

import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import { recordOrganizationAuditEvent } from '@bike4mind/server-utils/utils/organizationAudit';
import '@pages/api/[type]/[id]/invites/index';

const isZodErrorOn = (field: string) => (error: unknown) =>
  error instanceof ZodError && error.issues.some(issue => issue.path[0] === field);

describe('GET /api/[type]/[id]/invites', () => {
  beforeEach(() => vi.clearAllMocks());

  it('delegates to listInvitesForDocument with the mapped invite type and returns the raw array', async () => {
    const invites = [{ id: 'i1', type: 'FabFile' }];
    listInvitesForDocument.mockResolvedValue(invites);
    const { req, res } = createMocks({ method: 'GET', query: { type: 'files', id: '507f1f77bcf86cd799439011' } });
    (req as any).user = { id: 'u1' };
    await mockRefs.getHandler!(req, res);

    expect(listInvitesForDocument).toHaveBeenCalledWith(
      req.user,
      { documentId: '507f1f77bcf86cd799439011', type: 'FabFile' },
      expect.objectContaining({ db: expect.any(Object) })
    );
    expect(res._getJSONData()).toEqual(invites);
  });

  it('returns 400 for an unrecognized type without calling the service', async () => {
    const { req, res } = createMocks({ method: 'GET', query: { type: 'bogus', id: '507f1f77bcf86cd799439011' } });
    (req as any).user = { id: 'u1' };
    await mockRefs.getHandler!(req, res);
    expect(res._getStatusCode()).toBe(400);
    expect(listInvitesForDocument).not.toHaveBeenCalled();
  });

  it('returns 400 when id is missing', async () => {
    const { req, res } = createMocks({ method: 'GET', query: { type: 'files' } });
    (req as any).user = { id: 'u1' };
    await mockRefs.getHandler!(req, res);
    expect(res._getStatusCode()).toBe(400);
    expect(listInvitesForDocument).not.toHaveBeenCalled();
  });

  it('accepts the raw InviteType in the path as well as the alias', async () => {
    listInvitesForDocument.mockResolvedValue([]);
    const { req, res } = createMocks({ method: 'GET', query: { type: 'FabFile', id: '507f1f77bcf86cd799439011' } });
    (req as any).user = { id: 'u1' };
    await mockRefs.getHandler!(req, res);

    expect(res._getStatusCode()).toBe(200);
    expect(listInvitesForDocument).toHaveBeenCalledWith(
      req.user,
      { documentId: '507f1f77bcf86cd799439011', type: 'FabFile' },
      expect.anything()
    );
  });

  // The list is share-authorized, so this is not an authorization hole - it is a redeemable secret
  // with no consumer on this surface, re-readable from any cache of the response.
  it('strips every bearer token from the listed invites', async () => {
    listInvitesForDocument.mockResolvedValue([
      { id: 'i1', type: 'FabFile', token: TOKEN },
      { id: 'i2', type: 'FabFile' },
    ]);
    const { req, res } = createMocks({ method: 'GET', query: { type: 'files', id: '507f1f77bcf86cd799439011' } });
    (req as any).user = { id: 'u1' };
    await mockRefs.getHandler!(req, res);

    expect(JSON.stringify(res._getJSONData())).not.toContain(TOKEN);
    expect(res._getJSONData()).toEqual([
      { id: 'i1', type: 'FabFile' },
      { id: 'i2', type: 'FabFile' },
    ]);
  });
});

/**
 * Both :type vocabularies address the same document on POST: the lowercase alias the client's
 * shareDocument sends, and the InviteType value itself.
 */
describe('POST /api/[type]/[id]/invites', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    createInvite.mockResolvedValue({
      id: 'i1',
      documentId: '507f1f77bcf86cd799439011',
      recipients: { pending: [] },
    });
    mockRefs.accounts = [];
    tryAddWithinLimitFixedWindow.mockResolvedValue({ success: true, expiresAt: new Date(Date.now() + 60_000) });
  });

  it('charges organization email invites and audits the canonical document id', async () => {
    const { req, res } = createMocks({
      method: 'POST',
      query: { type: 'organizations', id: '507F1F77BCF86CD799439011' },
      body: { permissions: ['read'], recipients: ['new@example.com'] },
    });
    Object.assign(req, { user: { id: 'u1' } });
    await mockRefs.postHandler!(req, res);
    expect(recordOrganizationAuditEvent).toHaveBeenCalledWith({
      organizationId: '507f1f77bcf86cd799439011',
      actorUserId: 'u1',
      action: 'invite.created',
      targetId: 'i1',
    });
    expect(tryAddWithinLimitFixedWindow).toHaveBeenCalledWith(
      'rate-limit:u1:project-invite-typed-address',
      1,
      20,
      3600000
    );
  });

  // Bulk share links send one request per item and mail nobody, so a request limit here would fail
  // them partway; the mail is bounded per recipient instead.
  it('applies no per-request limit and charges nothing for a share link', async () => {
    const { req, res } = createMocks({
      method: 'POST',
      query: { type: 'files', id: '507f1f77bcf86cd799439011' },
      body: { permissions: ['read'] },
    });
    (req as any).user = { id: 'u1' };

    await mockRefs.postHandler!(req, res);

    expect(mockRefs.postMiddleware).toEqual([expect.any(Function)]);
    expect(tryAddWithinLimitFixedWindow).not.toHaveBeenCalled();
    expect(createInvite).toHaveBeenCalledOnce();
  });

  // The project route enforces API-key scopes this route does not; only the raw value can reach
  // here, since the static projects route shadows the alias.
  it.each(['Project', 'projects'])('refuses to create a project invite via the %s segment', async pathType => {
    const { req, res } = createMocks({
      method: 'POST',
      query: { type: pathType, id: '507f1f77bcf86cd799439011' },
      body: { permissions: ['read'], recipients: ['a@example.com'] },
    });
    (req as any).user = { id: 'u1' };

    await expect(mockRefs.postHandler!(req, res)).rejects.toThrow(/project invites/);
    expect(createInvite).not.toHaveBeenCalled();
    expect(tryAddWithinLimitFixedWindow).not.toHaveBeenCalled();
  });

  it('refuses more recipients than one request may name', async () => {
    const recipients = Array.from({ length: 26 }, (_, i) => `507f1f77bcf86cd7994390${String(i).padStart(2, '0')}`);
    const { req, res } = createMocks({
      method: 'POST',
      query: { type: 'files', id: '507f1f77bcf86cd799439011' },
      body: { permissions: ['read'], recipients },
    });
    (req as any).user = { id: 'u1' };

    await expect(mockRefs.postHandler!(req, res)).rejects.toSatisfy(isZodErrorOn('recipients'));
    expect(createInvite).not.toHaveBeenCalled();
  });

  it('refuses an over-long message, which would be mailed to every recipient', async () => {
    const { req, res } = createMocks({
      method: 'POST',
      query: { type: 'files', id: '507f1f77bcf86cd799439011' },
      body: { permissions: ['read'], recipients: ['a@example.com'], description: 'x'.repeat(1001) },
    });
    (req as any).user = { id: 'u1' };

    await expect(mockRefs.postHandler!(req, res)).rejects.toSatisfy(isZodErrorOn('description'));
    expect(createInvite).not.toHaveBeenCalled();
  });

  // Only project invites can name an address with no account, so the typed-address budget is
  // the project route's alone; charging it here would fail bulk shares to account holders.
  it('charges the recipients against the shared budget but not the typed-address budget', async () => {
    const { req, res } = createMocks({
      method: 'POST',
      query: { type: 'files', id: '507f1f77bcf86cd799439011' },
      body: { permissions: ['read'], recipients: ['a@example.com', 'b@example.com'] },
    });
    (req as any).user = { id: 'u1' };

    await mockRefs.postHandler!(req, res);

    expect(tryAddWithinLimitFixedWindow).toHaveBeenCalledOnce();
    expect(tryAddWithinLimitFixedWindow).toHaveBeenCalledWith(
      'rate-limit:u1:invite-recipients',
      2,
      200,
      60 * 60 * 1000
    );
    expect(createInvite).toHaveBeenCalledOnce();
  });

  it('refuses the invite once the recipient budget is spent', async () => {
    tryAddWithinLimitFixedWindow.mockResolvedValueOnce({ success: false, expiresAt: new Date(Date.now() + 60_000) });
    const { req, res } = createMocks({
      method: 'POST',
      query: { type: 'files', id: '507f1f77bcf86cd799439011' },
      body: { permissions: ['read'], recipients: ['a@example.com'] },
    });
    (req as any).user = { id: 'u1' };

    await expect(mockRefs.postHandler!(req, res)).rejects.toThrow(/Too many invitations/);
    expect(createInvite).not.toHaveBeenCalled();
  });

  it('gives the budget back when the invite is not created', async () => {
    createInvite.mockRejectedValueOnce(new Error('Could not find a user for: a@example.com'));
    const { req, res } = createMocks({
      method: 'POST',
      query: { type: 'files', id: '507f1f77bcf86cd799439011' },
      body: { permissions: ['read'], recipients: ['a@example.com', 'b@example.com'] },
    });
    (req as any).user = { id: 'u1' };

    await expect(mockRefs.postHandler!(req, res)).rejects.toThrow(/Could not find a user/);
    expect(decrementCounter).toHaveBeenCalledTimes(2);
    expect(decrementCounter).toHaveBeenCalledWith('rate-limit:u1:invite-recipients');
  });

  it('surfaces an organization invite with no known role as a 400 and refunds the budget', async () => {
    const { BadRequestError } = await import('@bike4mind/utils');
    createInvite.mockRejectedValueOnce(new BadRequestError('Invalid role for organization invite'));
    const { req, res } = createMocks({
      method: 'POST',
      query: { type: 'organizations', id: '507f1f77bcf86cd799439011' },
      body: { permissions: ['share'], recipients: ['new@example.com'] },
    });
    Object.assign(req, { user: { id: 'u1' } });

    await expect(mockRefs.postHandler!(req, res)).rejects.toMatchObject({
      statusCode: 400,
      message: 'Invalid role for organization invite',
    });
    expect(createInvite).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ type: 'Organization', permissions: ['share'] }),
      expect.anything()
    );
    expect(decrementCounter).toHaveBeenCalledWith('rate-limit:u1:invite-recipients');
    expect(sendInviteNotificationEmails).not.toHaveBeenCalled();
  });

  // No type this route accepts puts an address with no account in `pending` today; this pins the
  // shared mailer's fallback should the sharing service ever start to.
  it('emails an address with no account the fixed template only, and an account holder the message', async () => {
    createInvite.mockResolvedValue({
      id: 'i1',
      token: TOKEN,
      recipients: { pending: ['member@example.com', 'stranger@example.com'] },
    });
    mockRefs.accounts = [{ email: 'Member@example.com' }];
    const { req, res } = createMocks({
      method: 'POST',
      query: { type: 'files', id: '507f1f77bcf86cd799439011' },
      body: { permissions: ['read'], recipients: ['member@example.com', 'stranger@example.com'], description: 'hi' },
    });
    (req as any).user = { id: 'u1', name: 'Ann', email: 'ann@example.com' };

    await mockRefs.postHandler!(req, res);
    await vi.waitFor(() => expect(sendInviteNotificationEmails).toHaveBeenCalledTimes(2));

    expect(sendInviteNotificationEmails).toHaveBeenCalledWith(
      ['member@example.com'],
      'Ann',
      'ann@example.com',
      'report.pdf',
      'file',
      expect.stringContaining(TOKEN),
      'hi'
    );
    expect(sendInviteNotificationEmails).toHaveBeenCalledWith(
      ['stranger@example.com'],
      'Ann',
      'ann@example.com',
      'report.pdf',
      'file',
      expect.stringContaining(TOKEN)
    );
  });

  // The `link` is the one place the token belongs, and it is what the client reads. Echoing the bare
  // field alongside it puts the same secret in a second, unadvertised place in the body.
  it('returns the token inside the share link and nowhere else', async () => {
    createInvite.mockResolvedValue({ id: 'i1', token: TOKEN, recipients: { pending: [] } });
    const { req, res } = createMocks({
      method: 'POST',
      query: { type: 'files', id: '507f1f77bcf86cd799439011' },
      body: { permissions: ['read'] },
    });
    (req as any).user = { id: 'u1' };

    await mockRefs.postHandler!(req, res);

    const body = res._getJSONData();
    expect(body.link).toContain(TOKEN);
    expect('token' in body).toBe(false);
  });

  it('records org.invite.created against the group organization for a group invite', async () => {
    createInvite.mockResolvedValue({ id: 'i2', token: TOKEN, recipients: { pending: [] } });
    groupFindById.mockResolvedValue({ id: 'g1', organizationId: 'org-9', name: 'Legal' });
    const { req, res } = createMocks({
      method: 'POST',
      query: { type: 'groups', id: '507f1f77bcf86cd799439011' },
      body: { permissions: ['read'] },
    });
    (req as any).user = { id: 'u1' };

    await mockRefs.postHandler!(req, res);

    expect(recordAdminActionFromRequest).toHaveBeenCalledWith(
      req,
      expect.objectContaining({
        action: 'org.invite.created',
        actorScope: 'organization',
        target: expect.objectContaining({ kind: 'organization', id: 'org-9' }),
        details: { groupId: '507f1f77bcf86cd799439011', inviteId: 'i2', recipientCount: 0 },
      })
    );
  });

  it('still returns success and records the entry when the audit-only group lookup rejects', async () => {
    createInvite.mockResolvedValue({ id: 'i3', token: TOKEN, recipients: { pending: [] } });
    groupFindById.mockRejectedValue(new Error('db down'));
    const { req, res } = createMocks({
      method: 'POST',
      query: { type: 'groups', id: '507f1f77bcf86cd799439011' },
      body: { permissions: ['read'] },
    });
    (req as any).user = { id: 'u1' };

    await mockRefs.postHandler!(req, res);

    expect(res._getStatusCode()).toBe(200);
    expect(recordAdminActionFromRequest).toHaveBeenCalledWith(
      req,
      expect.objectContaining({
        action: 'org.invite.created',
        target: expect.objectContaining({ kind: 'system', id: '507f1f77bcf86cd799439011' }),
      })
    );
  });

  it('records no admin audit entry for a non-group invite', async () => {
    createInvite.mockResolvedValue({ id: 'i1', token: TOKEN, recipients: { pending: [] } });
    const { req, res } = createMocks({
      method: 'POST',
      query: { type: 'files', id: '507f1f77bcf86cd799439011' },
      body: { permissions: ['read'] },
    });
    (req as any).user = { id: 'u1' };

    await mockRefs.postHandler!(req, res);

    expect(recordAdminActionFromRequest).not.toHaveBeenCalled();
  });

  it.each([
    ['alias', 'files'],
    ['raw InviteType', 'FabFile'],
  ])('accepts the %s form and creates against FabFile', async (_label: string, pathType: string) => {
    const { req, res } = createMocks({
      method: 'POST',
      query: { type: pathType, id: '507f1f77bcf86cd799439011' },
      body: { permissions: ['read'] },
    });
    (req as any).user = { id: 'u1' };

    await mockRefs.postHandler!(req, res);

    expect(createInvite).toHaveBeenCalledWith(
      req.user,
      expect.objectContaining({ id: '507f1f77bcf86cd799439011', type: 'FabFile' }),
      expect.anything()
    );
  });

  it('does not allow a body id to redirect the invite to a different document', async () => {
    // Security property: body spread used to win over the path param. Verify the path param is authoritative.
    const { req, res } = createMocks({
      method: 'POST',
      query: { type: 'files', id: '507f1f77bcf86cd799439013' },
      body: { permissions: ['read'], id: '507f1f77bcf86cd799439014' },
    });
    (req as any).user = { id: 'u1' };
    await mockRefs.postHandler!(req, res);
    expect(createInvite).toHaveBeenCalledWith(
      req.user,
      expect.objectContaining({ id: '507f1f77bcf86cd799439013', type: 'FabFile' }),
      expect.anything()
    );
    expect(createInvite).not.toHaveBeenCalledWith(
      req.user,
      expect.objectContaining({ id: '507f1f77bcf86cd799439014' }),
      expect.anything()
    );
  });

  it('accepts a future ISO expiresAt and coerces it to Date', async () => {
    const { req, res } = createMocks({
      method: 'POST',
      query: { type: 'files', id: '507f1f77bcf86cd799439011' },
      body: { permissions: ['read'], expiresAt: '2099-12-31T00:00:00.000Z' },
    });
    (req as any).user = { id: 'u1' };
    await mockRefs.postHandler!(req, res);
    expect(createInvite).toHaveBeenCalledWith(
      req.user,
      expect.objectContaining({ expiresAt: expect.any(Date) }),
      expect.anything()
    );
  });

  it('maps null expiresAt to undefined so the service prefault applies', async () => {
    const { req, res } = createMocks({
      method: 'POST',
      query: { type: 'files', id: '507f1f77bcf86cd799439011' },
      body: { permissions: ['read'], expiresAt: null },
    });
    (req as any).user = { id: 'u1' };
    await mockRefs.postHandler!(req, res);
    expect(createInvite).not.toHaveBeenCalledWith(
      req.user,
      expect.objectContaining({ expiresAt: expect.anything() }),
      expect.anything()
    );
  });

  it('rejects a past expiresAt without calling the service', async () => {
    const { req, res } = createMocks({
      method: 'POST',
      query: { type: 'files', id: '507f1f77bcf86cd799439011' },
      body: { permissions: ['read'], expiresAt: '2020-01-01T00:00:00.000Z' },
    });
    (req as any).user = { id: 'u1' };
    await expect(mockRefs.postHandler!(req, res)).rejects.toThrow();
    expect(createInvite).not.toHaveBeenCalled();
  });

  it('rejects a missing permissions field without calling the service', async () => {
    const { req, res } = createMocks({
      method: 'POST',
      query: { type: 'files', id: '507f1f77bcf86cd799439011' },
      body: {},
    });
    (req as any).user = { id: 'u1' };
    await expect(mockRefs.postHandler!(req, res)).rejects.toThrow();
    expect(createInvite).not.toHaveBeenCalled();
  });

  it('rejects an unrecognized type without calling the service', async () => {
    const { req, res } = createMocks({
      method: 'POST',
      query: { type: 'bogus', id: '507f1f77bcf86cd799439011' },
      body: {},
    });
    (req as any).user = { id: 'u1' };

    await expect(mockRefs.postHandler!(req, res)).rejects.toThrow('Invalid type');
    expect(createInvite).not.toHaveBeenCalled();
  });
});

/**
 * DELETE cancels every open invite for a document, so which document it targets is the whole
 * question. Two properties are pinned here because both are invisible at the service layer:
 * the request body cannot redirect the call away from the URL's document, and the :type segment
 * accepts the InviteType value itself as well as the lowercase alias.
 */
describe('DELETE /api/[type]/[id]/invites', () => {
  beforeEach(() => vi.clearAllMocks());

  it('takes type and id from the path and ignores conflicting body values', async () => {
    cancelInvite.mockResolvedValue([{ id: 'i1', documentId: '507f1f77bcf86cd799439011', type: 'Project' }]);
    const { req, res } = createMocks({
      method: 'DELETE',
      query: { type: 'Project', id: '507f1f77bcf86cd799439011' },
      body: { type: 'Organization', id: 'victim-doc', email: 'a@b.test' },
    });
    (req as any).user = { id: 'u1' };

    await mockRefs.deleteHandler!(req, res);

    expect(cancelInvite).toHaveBeenCalledWith(
      req.user,
      { type: 'Project', id: '507f1f77bcf86cd799439011', email: 'a@b.test' },
      expect.objectContaining({ db: expect.any(Object) })
    );
  });

  it('passes the raw InviteType from the path, not a URL alias', async () => {
    // Guards against resolving this segment through the alias map alone: 'Organization' is not a
    // key of that map, so every cancel in the product would break.
    cancelInvite.mockResolvedValue([{ id: 'i1', documentId: '507f1f77bcf86cd799439015', type: 'Organization' }]);
    const { req, res } = createMocks({
      method: 'DELETE',
      query: { type: 'Organization', id: '507f1f77bcf86cd799439015' },
      body: { email: 'a@b.test' },
    });
    (req as any).user = { id: 'u1' };

    await mockRefs.deleteHandler!(req, res);

    expect(cancelInvite).toHaveBeenCalledWith(
      req.user,
      { type: 'Organization', id: '507f1f77bcf86cd799439015', email: 'a@b.test' },
      expect.anything()
    );
  });

  it('also accepts the lowercase alias GET/POST use', async () => {
    cancelInvite.mockResolvedValue([{ id: 'i1', documentId: '507f1f77bcf86cd799439015', type: 'Organization' }]);
    const { req, res } = createMocks({
      method: 'DELETE',
      query: { type: 'organizations', id: '507f1f77bcf86cd799439015' },
      body: {},
    });
    (req as any).user = { id: 'u1' };

    await mockRefs.deleteHandler!(req, res);

    expect(cancelInvite).toHaveBeenCalledWith(
      req.user,
      { type: 'Organization', id: '507f1f77bcf86cd799439015', email: undefined },
      expect.anything()
    );
  });

  it.each([
    ['an unrecognized type', { type: 'bogus', id: '507f1f77bcf86cd799439011' }],
    // An inherited Object.prototype key must not resolve through the alias map.
    ['an inherited alias-map key', { type: 'constructor', id: '507f1f77bcf86cd799439011' }],
    ['a missing id', { type: 'Project' }],
    ['a missing type', { id: '507f1f77bcf86cd799439011' }],
  ])('rejects %s without calling the service', async (_label: string, query: Record<string, string>) => {
    const { req, res } = createMocks({ method: 'DELETE', query, body: {} });
    (req as any).user = { id: 'u1' };

    // This handler throws for the central errorHandler to map (400), rather than writing the
    // status itself the way the GET handler above does - hence rejects, not _getStatusCode.
    await expect(mockRefs.deleteHandler!(req, res)).rejects.toThrow('Invalid cancel invite request');
    expect(cancelInvite).not.toHaveBeenCalled();
  });
});

describe('Space invites on the generic [type] route', () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([
    ['GET', () => mockRefs.getHandler],
    ['POST', () => mockRefs.postHandler],
    ['DELETE', () => mockRefs.deleteHandler],
  ])('refuses %s and points at the Space routes', async (method, handlerOf) => {
    const { req, res } = createMocks({
      method: method as 'GET',
      query: { type: 'Space', id: '507f1f77bcf86cd799439011' },
      body: { permissions: ['read'], recipients: ['a@example.com'] },
    });
    Object.assign(req, { user: { id: 'u1' } });

    await expect(handlerOf()!(req, res)).rejects.toThrow(/space invites/);
    expect(listInvitesForDocument).not.toHaveBeenCalled();
    expect(createInvite).not.toHaveBeenCalled();
    expect(cancelInvite).not.toHaveBeenCalled();
  });
});
