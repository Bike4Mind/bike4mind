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
vi.mock('@bike4mind/database', () => ({
  spaceRepository: {},
  adminSettingsRepository: {},
  Invite: { findById: vi.fn() },
  inviteRepository: {},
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
// Keep the real filterInviteRecipientsToSelf; stub only the DB-touching getInviteDetails.
vi.mock('@server/managers/inviteManager', async importOriginal => {
  const actual = await importOriginal<typeof import('@server/managers/inviteManager')>();
  return { ...actual, getInviteDetails };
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
