import { EventEmitter } from 'node:events';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';

/**
 * GET /api/[type]/[id] previously returned any invite's document name, owner username,
 * permissions and message to ANY authenticated caller holding the id -- the same defect
 * as GET /api/invites/[id], on the generic route. It must gate on the same population
 * accept/refuse redeem for: a named recipient, or a caller with share authority on the
 * underlying document. A caller who fails the gate gets a 404, not a 403 (a 403 would
 * confirm the id exists).
 */

const VALID_ID = '507f1f77bcf86cd799439011';

const mockRefs = vi.hoisted(() => ({ getHandler: null as null | ((req: any, res: any) => unknown) }));

vi.mock('@server/middlewares/baseApi', () => {
  // Callable like the real next-connect router, so the route's default export can dispatch to it.
  const chain: any = (req: any, res: any) => mockRefs.getHandler!(req, res);
  Object.assign(chain, {
    use: () => chain,
    get: (fn: any) => {
      mockRefs.getHandler = fn;
      return chain;
    },
    post: () => chain,
    delete: () => chain,
  });
  return { baseApi: () => chain };
});

const resolveRedeemableInvite = vi.hoisted(() => vi.fn());

const authorizeByInviteType = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/services/sharingService', () => ({ authorizeByInviteType, resolveRedeemableInvite }));
vi.mock('@bike4mind/database/models/infra/admin/SpaceModel', () => ({ spaceRepository: {} }));
vi.mock('@bike4mind/database/models/social/InviteModel', () => ({ inviteRepository: {} }));
vi.mock('@bike4mind/database/models/content/FabFileModel', () => ({ FabFile: {}, fabFileRepository: {} }));
vi.mock('@bike4mind/database/models/auth/SessionModel', () => ({ Session: {}, sessionRepository: {} }));
vi.mock('@bike4mind/database/models/content/ProjectModel', () => ({ projectRepository: {} }));
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', () => ({
  Organization: {},
  organizationRepository: {},
}));
vi.mock('@bike4mind/database/models/social/GroupModel', () => ({ Group: {} }));
vi.mock('@bike4mind/database/models/auth/UserModel', () => ({ User: {} }));

const getInviteDetails = vi.hoisted(() => vi.fn());
// Keep the real canViewInvite; stub only the DB-touching getInviteDetails.
vi.mock('@server/managers/inviteManager', async importOriginal => {
  const actual = await importOriginal<typeof import('@server/managers/inviteManager')>();
  return { ...actual, getInviteDetails };
});

import handler from '@pages/api/[type]/[id]/index';

describe('/api/[type]/[id] - type segment dispatch', () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([
    ['GET', 'foo'],
    ['GET', 'constructor'],
    ['GET', 'Files'],
    ['POST', 'foo'],
  ])('answers %s /api/%s/:id with the shared 404 envelope without touching invites', async (method, type) => {
    const { req, res } = createMocks(
      {
        method: method as 'GET',
        url: `/api/${type}/${VALID_ID}`,
        query: { type, id: VALID_ID },
        headers: { 'x-request-id': 'req-404-test' },
      },
      { eventEmitter: EventEmitter }
    );

    await handler(req as any, res as any);

    expect(res.statusCode).toBe(404);
    expect(res._getJSONData()).toMatchObject({ error: 'No API route matches this path', request_id: 'req-404-test' });
    expect(resolveRedeemableInvite).not.toHaveBeenCalled();
  });

  it.each(['files', 'groups', 'tools', 'Project'])('still looks up the invite for GET /api/%s/:id', async type => {
    resolveRedeemableInvite.mockResolvedValue(null);

    const { req, res } = createMocks({ method: 'GET', query: { type, id: VALID_ID } });
    (req as any).user = { id: 'u1', email: 'me@x.com' };
    await handler(req as any, res as any);

    expect(resolveRedeemableInvite).toHaveBeenCalledWith(VALID_ID, expect.anything());
    expect(res._getStatusCode()).toBe(404);
    expect(res._getJSONData()).toEqual({ message: 'Invite Not Found' });
  });
});

describe('GET /api/[type]/[id] - authorization gate', () => {
  beforeEach(() => vi.clearAllMocks());

  it('returns 404 (not 403) for a caller who is neither a recipient nor share-authorized', async () => {
    resolveRedeemableInvite.mockResolvedValue({
      id: 'inv-1',
      type: 'FabFile',
      documentId: 'doc-1',
      recipients: { pending: ['other@x.com'], accepted: [], refused: [] },
    });
    authorizeByInviteType.mockRejectedValue(new Error('Unauthorized'));

    const { req, res } = createMocks({ method: 'GET', query: { type: 'files', id: VALID_ID } });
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

    const { req, res } = createMocks({ method: 'GET', query: { type: 'files', id: VALID_ID } });
    (req as any).user = { id: 'u1', email: 'stranger@x.com' };
    await mockRefs.getHandler!(req, res);

    expect(res._getStatusCode()).toBe(404);
    expect(res.getHeader('Cache-Control')).toBe('private, no-store');
    expect(getInviteDetails).not.toHaveBeenCalled();
  });

  it('allows a named pending recipient', async () => {
    resolveRedeemableInvite.mockResolvedValue({
      id: 'inv-1',
      type: 'FabFile',
      documentId: 'doc-1',
      recipients: { pending: ['me@x.com'], accepted: [], refused: [] },
    });
    getInviteDetails.mockResolvedValue({ id: 'inv-1', name: 'Doc' });

    const { req, res } = createMocks({ method: 'GET', query: { type: 'files', id: VALID_ID } });
    (req as any).user = { id: 'u1', email: 'me@x.com' };
    await mockRefs.getHandler!(req, res);

    expect(res._getStatusCode()).toBe(200);
    expect(res.getHeader('Cache-Control')).toBe('private, no-store');
    expect(authorizeByInviteType).not.toHaveBeenCalled();
    expect(getInviteDetails).toHaveBeenCalled();
  });

  it('allows a caller with share authority on the underlying document even when not a named recipient', async () => {
    resolveRedeemableInvite.mockResolvedValue({
      id: 'inv-1',
      type: 'FabFile',
      documentId: 'doc-1',
      recipients: { pending: ['other@x.com'], accepted: [], refused: [] },
    });
    authorizeByInviteType.mockResolvedValue(undefined);
    getInviteDetails.mockResolvedValue({ id: 'inv-1', name: 'Doc' });

    const { req, res } = createMocks({ method: 'GET', query: { type: 'files', id: VALID_ID } });
    (req as any).user = { id: 'owner-1', email: 'owner@x.com' };
    await mockRefs.getHandler!(req, res);

    expect(res._getStatusCode()).toBe(200);
    expect(res.getHeader('Cache-Control')).toBe('private, no-store');
    expect(getInviteDetails).toHaveBeenCalled();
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

    const { req, res } = createMocks({ method: 'GET', query: { type: 'files', id: VALID_ID } });
    (req as any).user = { id: 'u1', email: 'me@x.com' };
    await mockRefs.getHandler!(req, res);

    expect(res._getStatusCode()).toBe(410);
    expect(res._getJSONData()).toEqual({ message: 'Invite has expired' });
    expect(res.getHeader('Cache-Control')).toBe('private, no-store');
    expect(getInviteDetails).not.toHaveBeenCalled();
  });

  it('returns 404 when the invite does not exist', async () => {
    resolveRedeemableInvite.mockResolvedValue(null);

    const { req, res } = createMocks({ method: 'GET', query: { type: 'files', id: VALID_ID } });
    (req as any).user = { id: 'u1', email: 'stranger@x.com' };
    await mockRefs.getHandler!(req, res);

    expect(res._getStatusCode()).toBe(404);
    expect(res.getHeader('Cache-Control')).toBe('private, no-store');
  });

  // This route used to read the model directly, which left the whole bearer-token narrowing behind
  // on a URL shape that answers for any `[type]`. It resolves through the same door as the sibling
  // now, so a tokenized link invite addressed by its _id is refused here too.
  it('resolves through the redeemable door rather than reading the invite by id', async () => {
    resolveRedeemableInvite.mockResolvedValue(null);

    const { req, res } = createMocks({ method: 'GET', query: { type: 'files', id: VALID_ID } });
    (req as any).user = { id: 'u1', email: 'me@x.com' };
    await mockRefs.getHandler!(req, res);

    expect(resolveRedeemableInvite).toHaveBeenCalledWith(VALID_ID, expect.anything());
    expect(res._getStatusCode()).toBe(404);
    expect(res.getHeader('Cache-Control')).toBe('private, no-store');
  });

  // The guard that used to sit in front of the lookup rejected anything that was not ObjectId-shaped,
  // which is every bearer token the share link now carries.
  it('accepts a bearer-token key instead of 400-ing on its shape', async () => {
    resolveRedeemableInvite.mockResolvedValue({
      id: 'inv-1',
      type: 'FabFile',
      documentId: 'doc-1',
      recipients: { pending: ['me@x.com'], accepted: [], refused: [] },
    });
    getInviteDetails.mockResolvedValue({ id: 'inv-1', name: 'Doc' });

    const token = 'wVvJ0hEr1sKq7nQ9YpB2fL4dXz8TcMuGaSiN3ROZjkw';
    const { req, res } = createMocks({ method: 'GET', query: { type: 'files', id: token } });
    (req as any).user = { id: 'u1', email: 'me@x.com' };
    await mockRefs.getHandler!(req, res);

    expect(res._getStatusCode()).toBe(200);
    expect(res.getHeader('Cache-Control')).toBe('private, no-store');
    expect(resolveRedeemableInvite).toHaveBeenCalledWith(token, expect.anything());
  });

  // Passing the gate means the caller is ONE named recipient, not that they may read the rest of
  // the list. Same filter the sibling invitee-facing routes apply.
  it('strips the other recipients addresses from a named recipient response', async () => {
    resolveRedeemableInvite.mockResolvedValue({
      id: 'inv-1',
      type: 'FabFile',
      documentId: 'doc-1',
      recipients: { pending: ['me@x.com', 'other@x.com'], accepted: [], refused: [] },
    });
    getInviteDetails.mockResolvedValue({
      id: 'inv-1',
      name: 'Doc',
      recipients: { pending: ['me@x.com', 'other@x.com'], accepted: ['gone@x.com'], refused: ['no@x.com'] },
    });

    const { req, res } = createMocks({ method: 'GET', query: { type: 'files', id: VALID_ID } });
    (req as any).user = { id: 'u1', email: 'me@x.com' };
    await mockRefs.getHandler!(req, res);

    expect(res._getStatusCode()).toBe(200);
    expect(res.getHeader('Cache-Control')).toBe('private, no-store');
    expect(res._getJSONData().recipients).toEqual({ pending: ['me@x.com'], accepted: [], refused: [] });
    expect(JSON.stringify(res._getJSONData())).not.toContain('other@x.com');
  });

  it('strips every recipient for a share-authorized caller who is not one of them', async () => {
    resolveRedeemableInvite.mockResolvedValue({
      id: 'inv-1',
      type: 'FabFile',
      documentId: 'doc-1',
      recipients: { pending: ['other@x.com'], accepted: [], refused: [] },
    });
    authorizeByInviteType.mockResolvedValue(undefined);
    getInviteDetails.mockResolvedValue({
      id: 'inv-1',
      name: 'Doc',
      recipients: { pending: ['other@x.com'], accepted: [], refused: [] },
    });

    const { req, res } = createMocks({ method: 'GET', query: { type: 'files', id: VALID_ID } });
    (req as any).user = { id: 'owner-1', email: 'owner@x.com' };
    await mockRefs.getHandler!(req, res);

    expect(res._getStatusCode()).toBe(200);
    expect(res.getHeader('Cache-Control')).toBe('private, no-store');
    expect(JSON.stringify(res._getJSONData())).not.toContain('other@x.com');
  });

  it('keeps the no-store header when the resolver throws', async () => {
    resolveRedeemableInvite.mockRejectedValue(new Error('db down'));

    const { req, res } = createMocks({ method: 'GET', query: { type: 'files', id: VALID_ID } });
    (req as any).user = { id: 'u1', email: 'me@x.com' };
    await expect(mockRefs.getHandler!(req, res)).rejects.toThrow('db down');

    expect(res.getHeader('Cache-Control')).toBe('private, no-store');
  });
});
