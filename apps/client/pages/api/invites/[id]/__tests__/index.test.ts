import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';

/**
 * DELETE /api/invites/[id] delegates to sharingService.cancelInviteById (share-scoped
 * auth lives in the service). Asserts delegation + the id guard.
 */

const mockRefs = vi.hoisted(() => ({
  deleteHandler: null as null | ((req: any, res: any) => unknown),
  getHandler: null as null | ((req: any, res: any) => unknown),
}));

vi.mock('@server/middlewares/baseApi', () => {
  const chain: any = {
    use: () => chain,
    get: (fn: any) => {
      mockRefs.getHandler = fn;
      return chain;
    },
    post: () => chain,
    delete: (fn: any) => {
      mockRefs.deleteHandler = fn;
      return chain;
    },
  };
  return { baseApi: () => chain };
});

const cancelInviteById = vi.hoisted(() => vi.fn());
const authorizeByInviteType = vi.hoisted(() => vi.fn());
const resolveRedeemableInvite = vi.hoisted(() => vi.fn());
const resolveAddressedInvite = vi.hoisted(() => vi.fn());
const flags = vi.hoisted(() => ({ spaces: true }));
vi.mock('@bike4mind/server-utils/middlewares/featureFlag', () => ({
  isFeatureEnabled: vi.fn(async (name: string) => (name === 'EnableSpaces' ? flags.spaces : false)),
}));
vi.mock('@bike4mind/services', () => ({
  sharingService: { cancelInviteById, authorizeByInviteType, resolveRedeemableInvite, resolveAddressedInvite },
}));
const recordSpaceAudit = vi.hoisted(() => vi.fn(async () => undefined));
const markRevoked = vi.hoisted(() => vi.fn());
const findInviteById = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/database', () => ({
  spaceAuditRepository: { record: recordSpaceAudit },
  withTransaction: async (fn: () => unknown) => fn(),
  spaceRepository: {},
  adminSettingsRepository: {},
  Invite: { findById: vi.fn() },
  inviteRepository: { markRevoked, findById: findInviteById },
  fabFileRepository: {},
  sessionRepository: {},
  projectRepository: {},
  organizationRepository: {},
  Group: {},
}));
vi.mock('@bike4mind/services/sharingService', () => ({
  cancelInviteById,
  authorizeByInviteType,
  resolveRedeemableInvite,
  resolveAddressedInvite,
}));
vi.mock('@bike4mind/database/models/content/FabFileModel', () => ({
  FabFile: {},
  fabFileRepository: {},
}));
vi.mock('@bike4mind/database/models/social/GroupModel', () => ({ Group: {} }));
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', () => ({
  Organization: {},
  organizationRepository: {},
}));
vi.mock('@bike4mind/database/models/auth/SessionModel', () => ({ Session: {}, sessionRepository: {} }));
vi.mock('@bike4mind/database/models/auth/UserModel', () => ({ User: {} }));
vi.mock('@bike4mind/database/models/content/ProjectModel', () => ({ projectRepository: {} }));
vi.mock('@bike4mind/database/models/infra/admin/SpaceModel', () => ({ spaceRepository: {} }));
vi.mock('@bike4mind/database/models/social/InviteModel', () => ({ inviteRepository: {} }));
const getInviteDetails = vi.hoisted(() => vi.fn());
const getSpaceInvitePreview = vi.hoisted(() => vi.fn());
const inviterNameOf = vi.hoisted(() => vi.fn());
// Keep the real filterInviteRecipientsToSelf; stub only the DB-touching getInviteDetails.
vi.mock('@server/managers/inviteManager', async importOriginal => {
  const actual = await importOriginal<typeof import('@server/managers/inviteManager')>();
  return { ...actual, getInviteDetails, getSpaceInvitePreview, inviterNameOf };
});

import '@pages/api/invites/[id]/index';

// GET no longer resolves the invite itself - it hands the raw key to resolveRedeemableInvite,
// which decides whether a token or a legacy id addresses anything. Both shapes appear below.
const VALID_INVITE_ID = '507f1f77bcf86cd799439011';
const INVITE_TOKEN = 'wVvJ0hEr1sKq7nQ9YpB2fL4dXz8TcMuGaSiN3ROZjkw';

describe('DELETE /api/invites/[id]', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    flags.spaces = true;
  });

  it('answers 404 for a Space invite with EnableSpaces off, without cancelling it', async () => {
    flags.spaces = false;
    resolveAddressedInvite.mockResolvedValue({ id: '507f1f77bcf86cd799439021', type: 'Space' });
    const { req, res } = createMocks({ method: 'DELETE', query: { id: '507f1f77bcf86cd799439021' } });
    Object.assign(req, { user: { id: 'u1' } });
    await expect(mockRefs.deleteHandler!(req, res)).rejects.toMatchObject({
      statusCode: 404,
      message: 'Invite not found',
    });
    expect(cancelInviteById).not.toHaveBeenCalled();
  });

  it('cancels a Space invite as before with EnableSpaces on', async () => {
    cancelInviteById.mockResolvedValue({ id: '507f1f77bcf86cd799439021', remaining: 0 });
    const { req, res } = createMocks({ method: 'DELETE', query: { id: '507f1f77bcf86cd799439021' } });
    Object.assign(req, { user: { id: 'u1' } });
    await mockRefs.deleteHandler!(req, res);

    expect(resolveAddressedInvite).not.toHaveBeenCalled();
    expect(cancelInviteById).toHaveBeenCalledOnce();
  });

  it('audits the revocation of a Space invite against its Space', async () => {
    cancelInviteById.mockResolvedValue({
      id: '507f1f77bcf86cd799439021',
      type: 'Space',
      documentId: 'space-1',
      isLinkOnly: true,
      remaining: 0,
    });
    const { req, res } = createMocks({ method: 'DELETE', query: { id: '507f1f77bcf86cd799439021' } });
    Object.assign(req, { user: { id: 'u1' } });
    await mockRefs.deleteHandler!(req, res);

    expect(recordSpaceAudit).toHaveBeenCalledWith({
      spaceId: 'space-1',
      actorUserId: 'u1',
      action: 'invite_link.revoked',
      targetLinkId: '507f1f77bcf86cd799439021',
    });
  });

  it('audits the cancellation of a named Space invite as member.invite_cancelled', async () => {
    cancelInviteById.mockResolvedValue({
      id: '507f1f77bcf86cd799439021',
      type: 'Space',
      documentId: 'space-1',
      isLinkOnly: false,
      recipients: { pending: [], accepted: [], refused: [] },
      remaining: 0,
    });
    const { req, res } = createMocks({ method: 'DELETE', query: { id: '507f1f77bcf86cd799439021' } });
    Object.assign(req, { user: { id: 'u1' } });
    await mockRefs.deleteHandler!(req, res);

    expect(recordSpaceAudit).toHaveBeenCalledWith({
      spaceId: 'space-1',
      actorUserId: 'u1',
      action: 'member.invite_cancelled',
      targetLinkId: '507f1f77bcf86cd799439021',
    });
  });

  it('writes no Space audit row for a non-Space invite', async () => {
    cancelInviteById.mockResolvedValue({ id: '507f1f77bcf86cd799439021', type: 'Project', documentId: 'p1' });
    const { req, res } = createMocks({ method: 'DELETE', query: { id: '507f1f77bcf86cd799439021' } });
    Object.assign(req, { user: { id: 'u1' } });
    await mockRefs.deleteHandler!(req, res);
    expect(recordSpaceAudit).not.toHaveBeenCalled();
  });

  it('delegates to cancelInviteById with the invite id and returns the result', async () => {
    cancelInviteById.mockResolvedValue({ id: '507f1f77bcf86cd799439021', remaining: 0 });
    const { req, res } = createMocks({ method: 'DELETE', query: { id: '507f1f77bcf86cd799439021' } });
    (req as any).user = { id: 'u1' };
    await mockRefs.deleteHandler!(req, res);

    expect(cancelInviteById).toHaveBeenCalledWith(
      req.user,
      { id: '507f1f77bcf86cd799439021' },
      expect.objectContaining({ db: expect.any(Object) })
    );
    expect(res._getJSONData()).toEqual({ id: '507f1f77bcf86cd799439021', remaining: 0 });
  });

  it('stamps revokedAt on a link-only Session invite so its link reads as revoked', async () => {
    const closed = { id: '507f1f77bcf86cd799439021', type: 'Session', isLinkOnly: true, remaining: 0 };
    findInviteById.mockResolvedValueOnce({ ...closed, remaining: 5 });
    cancelInviteById.mockResolvedValue(closed);
    markRevoked.mockResolvedValue({ ...closed, revokedAt: '2026-01-01T00:00:00.000Z' });
    const { req, res } = createMocks({ method: 'DELETE', query: { id: closed.id } });
    Object.assign(req, { user: { id: 'u1' } });
    await mockRefs.deleteHandler!(req, res);

    expect(markRevoked).toHaveBeenCalledWith(closed.id);
    expect(res._getJSONData()).toMatchObject({ revokedAt: '2026-01-01T00:00:00.000Z' });
  });

  it('stamps revokedAt on a Space invite link, matching the Space invite-links revoke', async () => {
    const closed = {
      id: '507f1f77bcf86cd799439021',
      type: 'Space',
      documentId: 'space-1',
      isLinkOnly: true,
      remaining: 0,
    };
    findInviteById.mockResolvedValueOnce({ ...closed, remaining: 5 });
    cancelInviteById.mockResolvedValue(closed);
    markRevoked.mockResolvedValue({ ...closed, revokedAt: '2026-01-01T00:00:00.000Z' });
    const { req, res } = createMocks({ method: 'DELETE', query: { id: closed.id } });
    Object.assign(req, { user: { id: 'u1' } });
    await mockRefs.deleteHandler!(req, res);

    expect(markRevoked).toHaveBeenCalledWith(closed.id);
    expect(recordSpaceAudit).toHaveBeenCalledWith(expect.objectContaining({ action: 'invite_link.revoked' }));
  });

  it('leaves revokedAt alone on a pre-flag named Session invite that the cancel left with no pending', async () => {
    // No isLinkOnly flag: isLinkOnlyInvite infers from recipients, and closeInvite has just emptied pending.
    const id = '507f1f77bcf86cd799439021';
    findInviteById.mockResolvedValueOnce({
      id,
      type: 'Session',
      remaining: 1,
      recipients: { pending: ['b@example.com'], accepted: [], refused: [] },
    });
    cancelInviteById.mockResolvedValue({
      id,
      type: 'Session',
      remaining: 0,
      recipients: { pending: [], accepted: [], refused: [] },
    });
    const { req, res } = createMocks({ method: 'DELETE', query: { id } });
    Object.assign(req, { user: { id: 'u1' } });
    await mockRefs.deleteHandler!(req, res);

    expect(markRevoked).not.toHaveBeenCalled();
  });

  it('leaves revokedAt alone on a named Session invite', async () => {
    findInviteById.mockResolvedValueOnce({
      id: '507f1f77bcf86cd799439021',
      type: 'Session',
      isLinkOnly: false,
      remaining: 1,
    });
    cancelInviteById.mockResolvedValue({
      id: '507f1f77bcf86cd799439021',
      type: 'Session',
      isLinkOnly: false,
      remaining: 0,
    });
    const { req, res } = createMocks({ method: 'DELETE', query: { id: '507f1f77bcf86cd799439021' } });
    Object.assign(req, { user: { id: 'u1' } });
    await mockRefs.deleteHandler!(req, res);

    expect(markRevoked).not.toHaveBeenCalled();
  });

  it('returns 400 when id is missing', async () => {
    const { req, res } = createMocks({ method: 'DELETE', query: {} });
    (req as any).user = { id: 'u1' };
    await mockRefs.deleteHandler!(req, res);
    expect(res._getStatusCode()).toBe(400);
    expect(cancelInviteById).not.toHaveBeenCalled();
  });
});

describe('GET /api/invites/[id] - recipient email strip', () => {
  beforeEach(() => vi.clearAllMocks());

  it("keeps only the caller's own recipient entry, dropping co-invitees", async () => {
    resolveRedeemableInvite.mockResolvedValue({
      id: 'inv-1',
      type: 'FabFile',
      documentId: 'doc-1',
      recipients: { pending: ['me@x.com'], accepted: [], refused: [] },
    });
    getInviteDetails.mockResolvedValue({
      id: '507f1f77bcf86cd799439021',
      type: 'FabFile',
      name: 'Doc',
      username: 'inviter',
      recipients: { pending: ['me@x.com', 'other@x.com'], accepted: ['third@x.com'], refused: [] },
    });
    const { req, res } = createMocks({ method: 'GET', query: { id: VALID_INVITE_ID } });
    (req as any).user = { id: 'u1', email: 'me@x.com' };
    await mockRefs.getHandler!(req, res);

    const body = res._getJSONData();
    expect(body.type).toBe('FabFile');
    expect(res.getHeader('Cache-Control')).toBe('private, no-store');
    expect(body.recipients.pending).toEqual(['me@x.com']);
    expect(JSON.stringify(body)).not.toContain('other@x.com');
    expect(JSON.stringify(body)).not.toContain('third@x.com');
  });

  it("carries the minter's display name for the invite card", async () => {
    resolveRedeemableInvite.mockResolvedValue({ id: 'inv-1', type: 'Session', documentId: 'doc-1', inviterId: 'm1' });
    getInviteDetails.mockResolvedValue({ id: 'inv-1', type: 'Session', name: 'Plan', username: 'anna-x' });
    inviterNameOf.mockResolvedValue('Anna Owner');
    const { req, res } = createMocks({ method: 'GET', query: { id: VALID_INVITE_ID } });
    Object.assign(req, { user: { id: 'u1', email: 'me@x.com' } });
    await mockRefs.getHandler!(req, res);

    expect(inviterNameOf).toHaveBeenCalledWith(expect.objectContaining({ inviterId: 'm1' }));
    expect(res._getJSONData().inviterName).toBe('Anna Owner');
  });
});

/**
 * The GET handler previously returned any invite's document name, owner username,
 * permissions and message to ANY authenticated caller holding the id. It must now gate
 * on the same population accept/refuse redeem for: a named recipient, or a caller with
 * share authority on the underlying document.
 */
describe('GET /api/invites/[id] - authorization gate', () => {
  beforeEach(() => vi.clearAllMocks());

  // 404, not 400: an unresolvable key gets the same answer as a valid-but-unauthorized one, so the
  // status does not tell a caller which invites exist.
  it('returns 404 for a key the resolver does not admit', async () => {
    resolveRedeemableInvite.mockResolvedValue(null);
    const { req, res } = createMocks({ method: 'GET', query: { id: 'not-an-object-id' } });
    (req as any).user = { id: 'u1', email: 'a@x.com' };
    await mockRefs.getHandler!(req, res);

    expect(res._getStatusCode()).toBe(404);
    expect(res.getHeader('Cache-Control')).toBe('private, no-store');
    expect(getInviteDetails).not.toHaveBeenCalled();
  });

  it('returns 410 with no invite details for a named recipient of an expired invite', async () => {
    resolveRedeemableInvite.mockResolvedValue({
      id: 'inv-1',
      type: 'FabFile',
      documentId: 'doc-1',
      recipients: { pending: ['me@x.com'], accepted: [], refused: [] },
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    });
    authorizeByInviteType.mockRejectedValue(new Error('Unauthorized'));

    const { req, res } = createMocks({ method: 'GET', query: { id: VALID_INVITE_ID } });
    (req as any).user = { id: 'u1', email: 'me@x.com' };
    await mockRefs.getHandler!(req, res);

    expect(res._getStatusCode()).toBe(410);
    expect(res._getJSONData()).toEqual({ message: 'Invite has expired' });
    expect(res.getHeader('Cache-Control')).toBe('private, no-store');
    expect(getInviteDetails).not.toHaveBeenCalled();
  });

  // The route must not pre-judge the key's shape: a share link now carries a token, and narrowing
  // to ObjectIds here would 404 every new invite before the resolver ever saw it.
  it('passes a token through to the resolver untouched', async () => {
    resolveRedeemableInvite.mockResolvedValue({
      id: 'inv-1',
      type: 'FabFile',
      documentId: 'doc-1',
      isLinkOnly: true,
      remaining: 1,
      recipients: { pending: [], accepted: [], refused: [] },
    });
    getInviteDetails.mockResolvedValue({ id: 'inv-1', type: 'FabFile' });

    const { req, res } = createMocks({ method: 'GET', query: { id: INVITE_TOKEN } });
    (req as any).user = { id: 'u1', email: 'a@x.com' };
    await mockRefs.getHandler!(req, res);

    expect(resolveRedeemableInvite).toHaveBeenCalledWith(
      INVITE_TOKEN,
      expect.objectContaining({ db: expect.any(Object) })
    );
    expect(res._getStatusCode()).toBe(200);
    expect(res.getHeader('Cache-Control')).toBe('private, no-store');
  });

  it('returns 404 (not 403) for a caller who is neither a recipient nor share-authorized', async () => {
    resolveRedeemableInvite.mockResolvedValue({
      id: 'inv-1',
      type: 'FabFile',
      documentId: 'doc-1',
      recipients: { pending: ['other@x.com'], accepted: [], refused: [] },
    });
    authorizeByInviteType.mockRejectedValue(new Error('Unauthorized'));

    const { req, res } = createMocks({ method: 'GET', query: { id: VALID_INVITE_ID } });
    (req as any).user = { id: 'u1', email: 'stranger@x.com' };
    await mockRefs.getHandler!(req, res);

    expect(res._getStatusCode()).toBe(404);
    expect(res.getHeader('Cache-Control')).toBe('private, no-store');
    expect(getInviteDetails).not.toHaveBeenCalled();
  });

  it('returns 404 (not 410) to a stranger requesting an expired named invite', async () => {
    resolveRedeemableInvite.mockResolvedValue({
      id: 'inv-1',
      type: 'FabFile',
      documentId: 'doc-1',
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
      recipients: { pending: ['other@x.com'], accepted: [], refused: [] },
    });
    authorizeByInviteType.mockRejectedValue(new Error('Unauthorized'));

    const { req, res } = createMocks({ method: 'GET', query: { id: VALID_INVITE_ID } });
    (req as any).user = { id: 'u1', email: 'stranger@x.com' };
    await mockRefs.getHandler!(req, res);

    expect(res._getStatusCode()).toBe(404);
    expect(res.getHeader('Cache-Control')).toBe('private, no-store');
    expect(getInviteDetails).not.toHaveBeenCalled();
  });

  it('allows a caller with share authority on the underlying document even when not a named recipient', async () => {
    resolveRedeemableInvite.mockResolvedValue({
      id: 'inv-1',
      type: 'FabFile',
      documentId: 'doc-1',
      recipients: { pending: ['other@x.com'], accepted: [], refused: [] },
    });
    authorizeByInviteType.mockResolvedValue(undefined);
    getInviteDetails.mockResolvedValue({
      id: 'inv-1',
      type: 'FabFile',
      recipients: { pending: ['other@x.com'], accepted: [], refused: [] },
    });

    const { req, res } = createMocks({ method: 'GET', query: { id: VALID_INVITE_ID } });
    (req as any).user = { id: 'owner-1', email: 'owner@x.com' };
    await mockRefs.getHandler!(req, res);

    expect(res._getStatusCode()).toBe(200);
    expect(res.getHeader('Cache-Control')).toBe('private, no-store');
    expect(getInviteDetails).toHaveBeenCalled();
  });

  it('keeps the no-store header when the resolver throws', async () => {
    resolveRedeemableInvite.mockRejectedValue(new Error('db down'));

    const { req, res } = createMocks({ method: 'GET', query: { id: VALID_INVITE_ID } });
    (req as any).user = { id: 'u1', email: 'me@x.com' };
    await expect(mockRefs.getHandler!(req, res)).rejects.toThrow('db down');

    expect(res.getHeader('Cache-Control')).toBe('private, no-store');
  });
});

describe('GET /api/invites/[id] - Space preview', () => {
  const preview = { name: 'Guild', description: null, ownerName: 'Olive', memberCount: 3, viewerIsMember: false };
  const spaceLink = {
    id: 'inv-1',
    type: 'Space',
    documentId: 'space-1',
    isLinkOnly: true,
    remaining: 5,
    recipients: { pending: [], accepted: [], refused: [] },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    flags.spaces = true;
    getInviteDetails.mockImplementation(async (invite: unknown) => invite);
    getSpaceInvitePreview.mockResolvedValue(preview);
  });

  const get = async () => {
    const { req, res } = createMocks({ method: 'GET', query: { id: INVITE_TOKEN } });
    Object.assign(req, { user: { id: 'u1', email: 'a@x.com' } });
    await mockRefs.getHandler!(req, res);
    return res;
  };

  it('adds the Space preview for a redeemable link, without the bearer token or any email', async () => {
    resolveRedeemableInvite.mockResolvedValue({ ...spaceLink, token: INVITE_TOKEN });
    const res = await get();

    expect(res._getStatusCode()).toBe(200);
    expect(getSpaceInvitePreview).toHaveBeenCalledWith('space-1', 'u1');
    const body = res._getJSONData();
    expect(body.spacePreview).toEqual(preview);
    expect(JSON.stringify(body)).not.toContain(INVITE_TOKEN);
    expect(JSON.stringify(body)).not.toContain('@');
  });

  it.each([
    ['revoked', { ...spaceLink, revokedAt: new Date().toISOString(), remaining: 0 }, 410],
    ['expired', { ...spaceLink, expiresAt: new Date(Date.now() - 60_000).toISOString() }, 410],
    ['exhausted', { ...spaceLink, remaining: 0 }, 410],
    ['unknown', null, 404],
  ])('reveals no Space details for a %s link', async (_label, invite, status) => {
    resolveRedeemableInvite.mockResolvedValue(invite);
    const res = await get();

    expect(res._getStatusCode()).toBe(status);
    expect(getSpaceInvitePreview).not.toHaveBeenCalled();
    expect(getInviteDetails).not.toHaveBeenCalled();
    expect(res._getData()).not.toContain('Guild');
  });

  it('marks a used-up link as exhausted so the client can show the used-up screen', async () => {
    resolveRedeemableInvite.mockResolvedValue({ ...spaceLink, remaining: 0 });
    const res = await get();

    expect(res._getStatusCode()).toBe(410);
    expect(res._getJSONData()).toMatchObject({ exhausted: true });
  });

  it('adds the preview for a named invite the caller has not yet answered', async () => {
    resolveRedeemableInvite.mockResolvedValue({
      ...spaceLink,
      isLinkOnly: false,
      recipients: { pending: ['A@x.com'], accepted: [], refused: [] },
    });
    const res = await get();

    expect(res._getJSONData().spacePreview).toEqual(preview);
  });

  it('adds no preview for a recipient who accepted and is no longer a member', async () => {
    resolveRedeemableInvite.mockResolvedValue({
      ...spaceLink,
      isLinkOnly: false,
      recipients: { pending: [], accepted: ['a@x.com'], refused: [] },
    });
    const res = await get();

    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData().spacePreview).toBeNull();
  });

  it('keeps the preview for an accepted recipient who is still a member', async () => {
    getSpaceInvitePreview.mockResolvedValue({ ...preview, viewerIsMember: true });
    resolveRedeemableInvite.mockResolvedValue({
      ...spaceLink,
      isLinkOnly: false,
      recipients: { pending: [], accepted: ['a@x.com'], refused: [] },
    });
    const res = await get();

    expect(res._getJSONData().spacePreview).toMatchObject({ viewerIsMember: true });
  });

  it('reveals no Space details while EnableSpaces is off', async () => {
    flags.spaces = false;
    resolveRedeemableInvite.mockResolvedValue(spaceLink);
    const res = await get();

    expect(res._getStatusCode()).toBe(404);
    expect(getSpaceInvitePreview).not.toHaveBeenCalled();
  });

  it('adds no preview to a non-Space invite', async () => {
    resolveRedeemableInvite.mockResolvedValue({ ...spaceLink, type: 'Organization' });
    const res = await get();

    expect(getSpaceInvitePreview).not.toHaveBeenCalled();
    expect(res._getJSONData()).not.toHaveProperty('spacePreview');
  });
});
