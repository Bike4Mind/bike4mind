import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';

/**
 * POST /api/invites/[id]/accept returns the accepted invite to the invitee;
 * co-recipients' emails must be filtered out of the response.
 */

// `any` below is deliberate test-mock plumbing: typing the full next-connect /
// node-mocks-http chain adds no coverage value (matches the repo's handler-test convention).
const mockRefs = vi.hoisted(() => ({
  postHandler: null as null | ((req: any, res: any) => unknown),
}));

vi.mock('@bike4mind/server-utils/analytics/featureUsed', () => ({ recordRequestFeatureUsed: vi.fn() }));
vi.mock('@server/middlewares/baseApi', () => {
  const chain: any = {
    use: () => chain,
    post: (fn: any) => {
      mockRefs.postHandler = fn;
      return chain;
    },
  };
  return { baseApi: () => chain };
});

const acceptInvite = vi.hoisted(() =>
  vi.fn().mockResolvedValue({
    invite: {
      id: 'inv1',
      type: 'Session', // not Project/FabFile, so the extra branches are skipped
      documentId: 'doc1',
      recipients: { pending: [], accepted: ['me@x.com', 'other@x.com'], refused: [] },
    },
    outcome: 'accepted',
  })
);
const tagMocks = vi.hoisted(() => ({
  fabFileFindById: vi.fn(),
  findAllByUserId: vi.fn(),
  findOrCreateByNameAndUserId: vi.fn(),
}));
const payOrgInviteBonus = vi.hoisted(() => vi.fn().mockResolvedValue(0));
vi.mock('@server/credits/orgInviteBonus', () => ({ payOrgInviteBonus }));
vi.mock('@bike4mind/services', () => ({ sharingService: { acceptInvite, resolveAddressedInvite } }));
const resolveAddressedInvite = vi.hoisted(() => vi.fn().mockResolvedValue(null));
vi.mock('@bike4mind/services/sharingService', () => ({ acceptInvite, resolveAddressedInvite }));
vi.mock('@bike4mind/database/models/content/FabFileModel', () => ({
  FabFile: {},
  fabFileRepository: { findById: tagMocks.fabFileFindById },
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
vi.mock('@bike4mind/server-utils/middlewares/featureFlag', () => ({ isFeatureEnabled: vi.fn(async () => false) }));
vi.mock('@bike4mind/utils', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/utils')>()),
  getSettingsMap: vi.fn(async () => ({})),
  getSettingsValue: () => 1000,
}));
vi.mock('@bike4mind/database', () => ({
  spaceAuditRepository: { record: vi.fn(async () => undefined) },
  spaceRepository: {},
  adminSettingsRepository: {},
  // accept.ts adapters + inviteManager's module-load imports
  inviteRepository: {},
  Organization: {},
  organizationRepository: {},
  sessionRepository: {},
  projectRepository: {},
  fabFileRepository: { findById: tagMocks.fabFileFindById },
  userRepository: {},
  Project: { findById: vi.fn() },
  fileTagRepository: {
    findAllByUserId: tagMocks.findAllByUserId,
    findOrCreateByNameAndUserId: tagMocks.findOrCreateByNameAndUserId,
  },
  withTransaction: (fn: any) => fn(),
  FabFile: {},
  Group: {},
  Session: {},
  User: {},
}));
vi.mock('@bike4mind/server-utils/websocket/utils', () => ({ sendToClient: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@bike4mind/server-utils/utils/analyticsLog', () => ({ logEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock('sst', () => ({ Resource: { websocket: { managementEndpoint: 'wss://x' } } }));
const reserveInviteAccept = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock('@server/utils/inviteAcceptLimits', () => ({ reserveInviteAccept }));

import '@pages/api/invites/[id]/accept';

describe('POST /api/invites/[id]/accept - recipient filtering', () => {
  beforeEach(() => {
    acceptInvite.mockClear();
    reserveInviteAccept.mockClear();
  });

  it('strips co-recipients from the returned invite', async () => {
    const { req, res } = createMocks({ method: 'POST', query: { id: 'inv1' } });
    (req as any).user = { id: 'u1', email: 'me@x.com' };
    (req as any).ability = {};
    await mockRefs.postHandler!(req, res);

    const body = res._getJSONData();
    expect(body.recipients.accepted).toEqual(['me@x.com']);
    expect(JSON.stringify(body)).not.toContain('other@x.com');
    expect(body.acceptOutcome).toBe('accepted');
  });

  it('answers 404 for a Space invite with EnableSpaces off, without charging or accepting', async () => {
    resolveAddressedInvite.mockResolvedValueOnce({ id: 'inv1', type: 'Space' });
    const { req, res } = createMocks({ method: 'POST', query: { id: 'inv1' } });
    Object.assign(req, { user: { id: 'u1', email: 'me@x.com' }, ability: {} });

    await expect(mockRefs.postHandler!(req, res)).rejects.toMatchObject({
      statusCode: 404,
      message: 'Invite not found',
    });
    expect(reserveInviteAccept).not.toHaveBeenCalled();
    expect(acceptInvite).not.toHaveBeenCalled();
  });

  it('reports an existing member accepting a named org invite as already-member', async () => {
    acceptInvite.mockResolvedValueOnce({
      invite: {
        id: 'inv1',
        type: 'Organization',
        documentId: 'org1',
        recipients: { pending: [], accepted: ['me@x.com'], refused: [] },
      },
      outcome: 'already-member',
    });
    const { req, res } = createMocks({ method: 'POST', query: { id: 'inv1' } });
    Object.assign(req, { user: { id: 'u1', email: 'me@x.com' }, ability: {}, logger: { error: vi.fn() } });
    await mockRefs.postHandler!(req, res);

    const body = res._getJSONData();
    expect(body).toMatchObject({
      id: 'inv1',
      type: 'Organization',
      documentId: 'org1',
      acceptOutcome: 'already-member',
    });
  });
});

/**
 * Accepting a FabFile invite copies the shared file's tag names onto the recipient. The upsert it
 * uses matches a name exactly, so the folding here is the only thing stopping a file that stores
 * both `Invoices` and `invoices` from minting the recipient two tags for one name.
 */
describe('POST /api/invites/[id]/accept - file tag transfer', () => {
  const acceptFileInvite = () => {
    acceptInvite.mockResolvedValueOnce({
      invite: {
        id: 'inv1',
        type: 'FabFile',
        documentId: 'file1',
        recipients: { pending: [], accepted: ['me@x.com'], refused: [] },
      },
      outcome: 'accepted',
    });
    const { req, res } = createMocks({ method: 'POST', query: { id: 'inv1' } });
    (req as any).user = { id: 'u1', email: 'me@x.com' };
    (req as any).ability = {};
    return mockRefs.postHandler!(req, res);
  };

  beforeEach(() => {
    acceptInvite.mockClear();
    tagMocks.fabFileFindById.mockReset();
    tagMocks.findAllByUserId.mockReset().mockResolvedValue([]);
    tagMocks.findOrCreateByNameAndUserId.mockReset().mockResolvedValue(null);
  });

  it('copies one tag per folded name when the file stores two casings of it', async () => {
    tagMocks.fabFileFindById.mockResolvedValue({
      id: 'file1',
      userId: 'owner',
      tags: [
        { name: 'Invoices', strength: 0 },
        { name: 'invoices', strength: 0 },
      ],
    });

    await acceptFileInvite();

    expect(tagMocks.findOrCreateByNameAndUserId).toHaveBeenCalledTimes(1);
    // The first spelling seen wins, since either one folds to the same held tag.
    expect(tagMocks.findOrCreateByNameAndUserId).toHaveBeenCalledWith('Invoices', 'u1', expect.any(Object));
  });

  it('copies genuinely distinct tags separately', async () => {
    tagMocks.fabFileFindById.mockResolvedValue({
      id: 'file1',
      userId: 'owner',
      tags: [
        { name: 'invoices', strength: 0 },
        { name: 'invoices-2024', strength: 0 },
      ],
    });

    await acceptFileInvite();

    expect(tagMocks.findOrCreateByNameAndUserId).toHaveBeenCalledTimes(2);
  });

  it('carries the owner tag presentation across when the owner holds the tag', async () => {
    tagMocks.fabFileFindById.mockResolvedValue({
      id: 'file1',
      userId: 'owner',
      tags: [{ name: 'invoices', strength: 0 }],
    });
    tagMocks.findAllByUserId.mockResolvedValue([{ id: 't1', name: 'Invoices', icon: '*', color: '#123456' }]);

    await acceptFileInvite();

    expect(tagMocks.findOrCreateByNameAndUserId).toHaveBeenCalledWith(
      'invoices',
      'u1',
      expect.objectContaining({ icon: '*', color: '#123456' })
    );
  });

  it('transfers nothing for a file with no tags', async () => {
    tagMocks.fabFileFindById.mockResolvedValue({ id: 'file1', userId: 'owner', tags: [] });

    await acceptFileInvite();

    expect(tagMocks.findOrCreateByNameAndUserId).not.toHaveBeenCalled();
  });
});

/**
 * Accepting an Organization invite pays the invite bonus. A credits failure must leave the
 * membership intact, and no other invite type may trigger the payout.
 */
describe('POST /api/invites/[id]/accept - organization invite bonus', () => {
  const accept = (type: string, apiKeyInfo?: object) => {
    acceptInvite.mockResolvedValueOnce({
      invite: {
        id: 'inv1',
        type,
        documentId: 'doc1',
        recipients: { pending: [], accepted: ['me@x.com'], refused: [] },
      },
      outcome: 'accepted',
    });
    const { req, res } = createMocks({ method: 'POST', query: { id: 'inv1' } });
    (req as any).user = { id: 'u1', email: 'me@x.com' };
    (req as any).ability = {};
    (req as any).logger = { error: vi.fn() };
    if (apiKeyInfo) (req as any).apiKeyInfo = apiKeyInfo;
    return { req, res, done: mockRefs.postHandler!(req, res) };
  };

  beforeEach(() => {
    payOrgInviteBonus.mockClear();
  });

  it('pays the invite bonus for an Organization invite', async () => {
    await accept('Organization').done;
    expect(payOrgInviteBonus).toHaveBeenCalledWith('u1', 'inv1');
  });

  it('does not pay the bonus when an API key accepts the invite', async () => {
    const { res, done } = accept('Organization', { keyId: 'key1' });
    await done;
    expect(res._getStatusCode()).toBe(200);
    expect(payOrgInviteBonus).not.toHaveBeenCalled();
  });

  it('does not pay the bonus for a Session invite', async () => {
    await accept('Session').done;
    expect(payOrgInviteBonus).not.toHaveBeenCalled();
  });

  it('does not pay a bonus when invite acceptance fails', async () => {
    const acceptanceError = new Error('invite acceptance failed');
    acceptInvite.mockRejectedValueOnce(acceptanceError);
    const { req, res } = createMocks({ method: 'POST', query: { id: 'inv1' } });
    Object.assign(req, { user: { id: 'u1', email: 'me@x.com' }, ability: {}, logger: { error: vi.fn() } });

    await expect(mockRefs.postHandler!(req, res)).rejects.toBe(acceptanceError);

    expect(payOrgInviteBonus).not.toHaveBeenCalled();
    expect(res._isEndCalled()).toBe(false);
  });

  it('still accepts the invite and logs when the bonus fails', async () => {
    payOrgInviteBonus.mockRejectedValueOnce(new Error('ledger down'));
    const { req, res, done } = accept('Organization');
    await done;
    expect(res._getStatusCode()).toBe(200);
    expect((req as any).logger.error).toHaveBeenCalledWith(
      'Organization invite bonus remains unpaid',
      expect.any(Error)
    );
  });
});

describe('POST /api/invites/[id]/accept - accept rate limit', () => {
  beforeEach(() => {
    acceptInvite.mockClear();
    reserveInviteAccept.mockClear();
  });

  const post = () => {
    const { req, res } = createMocks({ method: 'POST', query: { id: 'inv1' } });
    Object.assign(req, { user: { id: 'u1', email: 'me@x.com' }, ability: {} });
    return mockRefs.postHandler!(req, res);
  };

  it('charges the caller before resolving the invite', async () => {
    await post();
    expect(reserveInviteAccept).toHaveBeenCalledWith('u1');
    expect(reserveInviteAccept.mock.invocationCallOrder[0]).toBeLessThan(acceptInvite.mock.invocationCallOrder[0]);
  });

  it('refuses with 429 and never reaches the accept service once the window is spent', async () => {
    const { TooManyRequestsError } = await import('@bike4mind/utils');
    reserveInviteAccept.mockRejectedValueOnce(new TooManyRequestsError('Too many invite accepts. Try again later.'));
    await expect(post()).rejects.toMatchObject({ statusCode: 429 });
    expect(acceptInvite).not.toHaveBeenCalled();
  });
});
