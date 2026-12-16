import { describe, it, expect, vi, beforeEach } from 'vitest';

// inviteManager imports these at module load; stub them so the helpers load
// without pulling the real DB graph.
const { userFind, userFindById, findLiveById } = vi.hoisted(() => ({
  userFind: vi.fn(),
  userFindById: vi.fn(),
  findLiveById: vi.fn(),
}));
vi.mock('@bike4mind/database/models/content/FabFileModel', () => ({ FabFile: {}, fabFileRepository: {} }));
vi.mock('@bike4mind/database/models/social/GroupModel', () => ({ Group: {} }));
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', () => ({
  Organization: {},
  organizationRepository: {},
}));
vi.mock('@bike4mind/database/models/auth/SessionModel', () => ({ Session: {}, sessionRepository: {} }));
vi.mock('@bike4mind/database/models/auth/UserModel', () => ({ User: { find: userFind, findById: userFindById } }));
vi.mock('@bike4mind/database/models/content/ProjectModel', () => ({ projectRepository: {} }));
vi.mock('@bike4mind/database/models/infra/admin/SpaceModel', () => ({ spaceRepository: { findLiveById } }));
vi.mock('@bike4mind/database/models/social/InviteModel', () => ({ inviteRepository: {} }));

const { authorizeByInviteType } = vi.hoisted(() => ({ authorizeByInviteType: vi.fn() }));
vi.mock('@bike4mind/services/sharingService', () => ({ authorizeByInviteType }));

const { isFeatureEnabled } = vi.hoisted(() => ({ isFeatureEnabled: vi.fn() }));
vi.mock('@bike4mind/server-utils/middlewares/featureFlag', () => ({ isFeatureEnabled }));

import {
  canViewInvite,
  filterInviteRecipientsToSelf,
  getSpaceInvitePreview,
  omitInviteToken,
  toSharerInviteViews,
} from './inviteManager';

const baseInvite = () => ({
  id: 'inv1',
  type: 'FabFile',
  recipients: { pending: ['A@x.com', 'b@x.com'], accepted: ['c@x.com'], refused: ['d@x.com'] },
});

describe('filterInviteRecipientsToSelf', () => {
  it('keeps only the caller entry (case-insensitive) and strips co-recipients', () => {
    const out = filterInviteRecipientsToSelf(baseInvite(), 'a@x.com') as any;
    expect(out.recipients).toEqual({ pending: ['A@x.com'], accepted: [], refused: [] });
    const json = JSON.stringify(out);
    expect(json).not.toContain('b@x.com');
    expect(json).not.toContain('c@x.com');
    expect(json).not.toContain('d@x.com');
  });

  it('normalizes a Mongoose-style doc via toJSON before filtering', () => {
    const doc = { toJSON: () => baseInvite() };
    const out = filterInviteRecipientsToSelf(doc, 'c@x.com') as any;
    expect(out.recipients.accepted).toEqual(['c@x.com']);
    expect(out.recipients.pending).toEqual([]);
  });

  it('returns empty recipient arrays when the caller has no email', () => {
    const out = filterInviteRecipientsToSelf(baseInvite(), null) as any;
    expect(out.recipients).toEqual({ pending: [], accepted: [], refused: [] });
  });

  it('drops typedRecipients, which lists every address the inviter typed', () => {
    const out = filterInviteRecipientsToSelf(
      { ...baseInvite(), typedRecipients: ['a@x.com', 'b@x.com'] },
      'a@x.com'
    ) as any;
    expect(out).not.toHaveProperty('typedRecipients');
    expect(JSON.stringify(out)).not.toContain('b@x.com');
  });

  it('leaves an invite without recipients untouched', () => {
    const out = filterInviteRecipientsToSelf({ id: 'i2', type: 'Session' }, 'a@x.com') as any;
    expect('recipients' in out).toBe(false);
    expect(out.id).toBe('i2');
  });

  // This serializer is the last thing between an invite row and an invitee-facing body, and the
  // token is a redeemable secret: anyone who legitimately reaches one of those routes addressed the
  // request with it already, so echoing it back only widens where it can leak from.
  const TOKEN = 'wVvJ0hEr1sKq7nQ9YpB2fL4dXz8TcMuGaSiN3ROZjkw';

  it('strips the bearer token, and the key survives nothing else about the invite', () => {
    const out = filterInviteRecipientsToSelf({ ...baseInvite(), token: TOKEN }, 'a@x.com') as any;
    expect('token' in out).toBe(false);
    expect(JSON.stringify(out)).not.toContain(TOKEN);
    expect(out.id).toBe('inv1');
  });

  it('strips it through the toJSON path too, which is how a Mongoose doc arrives', () => {
    const out = filterInviteRecipientsToSelf({ toJSON: () => ({ ...baseInvite(), token: TOKEN }) }, 'a@x.com') as any;
    expect(JSON.stringify(out)).not.toContain(TOKEN);
  });

  it('strips it on an invite with no recipients, which skips the filtering branch entirely', () => {
    const out = filterInviteRecipientsToSelf({ id: 'i2', type: 'Session', token: TOKEN }, 'a@x.com') as any;
    expect('token' in out).toBe(false);
  });

  // The input must not be mutated: callers pass a document they go on to use, and `toJSON`/spread
  // are what keep the deletion local to the response body.
  it("does not delete the token from the caller's own object", () => {
    const invite = { ...baseInvite(), token: TOKEN };
    filterInviteRecipientsToSelf(invite, 'a@x.com');
    expect(invite.token).toBe(TOKEN);
  });
});

describe('omitInviteToken', () => {
  const TOKEN = 'wVvJ0hEr1sKq7nQ9YpB2fL4dXz8TcMuGaSiN3ROZjkw';

  // The sharer-facing counterpart: unlike filterInviteRecipientsToSelf it keeps the full recipient
  // set, which is the whole reason the two are separate functions.
  it('drops the token and keeps everything else, recipients included', () => {
    const out = omitInviteToken({ ...baseInvite(), token: TOKEN }) as any;
    expect('token' in out).toBe(false);
    expect(out.recipients).toEqual(baseInvite().recipients);
  });

  it('normalizes a Mongoose-style doc via toJSON, and leaves the caller object alone', () => {
    const source = { ...baseInvite(), token: TOKEN };
    const out = omitInviteToken({ toJSON: () => ({ ...source }) }) as any;
    expect('token' in out).toBe(false);
    expect(source.token).toBe(TOKEN);
  });
});

describe('canViewInvite', () => {
  const user = { id: 'u1', email: 'viewer@x.com', groups: [] } as any;
  const linkInvite = (over: Record<string, unknown> = {}) =>
    ({
      id: 'inv-link',
      type: 'FabFile',
      documentId: 'doc1',
      recipients: { pending: [], accepted: [], refused: [] },
      remaining: 3,
      ...over,
    }) as any;

  const past = () => new Date(Date.now() - 60_000).toISOString();
  const future = () => new Date(Date.now() + 60_000).toISOString();
  const namedInvite = (
    expiresAt: string,
    recipients = { pending: ['viewer@x.com'], accepted: [] as string[], refused: [] as string[] }
  ) => linkInvite({ recipients, expiresAt });

  beforeEach(() => {
    authorizeByInviteType.mockReset();
    // A caller who holds no permission on the document: the share arm always denies,
    // so every `true` below has to come from the link arm and nowhere else.
    authorizeByInviteType.mockRejectedValue(new Error('not authorized'));
  });

  describe('Space invites', () => {
    const spaceInvite = () => namedInvite(future(), { pending: ['other@x.com'], accepted: [], refused: [] });
    const asSpace = (invite: object) => ({ ...invite, type: 'Space' }) as Parameters<typeof canViewInvite>[1];

    beforeEach(() => isFeatureEnabled.mockResolvedValue(true));

    it('refuses a plain member who is not a recipient, asking for manager standing', async () => {
      await expect(canViewInvite(user, asSpace(spaceInvite()))).resolves.toBe('denied');
      expect(authorizeByInviteType).toHaveBeenCalledWith(user, 'Space', 'doc1', expect.anything(), {
        requireManageGroups: true,
      });
    });

    it('allows a Space manager who is not a recipient', async () => {
      authorizeByInviteType.mockResolvedValue(undefined);
      await expect(canViewInvite(user, asSpace(spaceInvite()))).resolves.toBe('allowed');
    });

    it('still lets the named recipient view it', async () => {
      await expect(canViewInvite(user, asSpace(namedInvite(future())))).resolves.toBe('allowed');
    });

    it('refuses everyone when EnableSpaces is off', async () => {
      isFeatureEnabled.mockResolvedValue(false);
      await expect(canViewInvite(user, asSpace(namedInvite(future())))).resolves.toBe('denied');
      await expect(canViewInvite(user, asSpace(linkInvite()))).resolves.toBe('denied');
    });
  });

  it('lets a stranger view a redeemable link invite without consulting the share arm', async () => {
    await expect(canViewInvite(user, linkInvite())).resolves.toBe('allowed');
    expect(authorizeByInviteType).not.toHaveBeenCalled();
  });

  it('tolerates a link invite with no recipients object at all', async () => {
    await expect(canViewInvite(user, linkInvite({ recipients: undefined }))).resolves.toBe('allowed');
  });

  it('reports a revoked organization share link as revoked, not as exhausted', async () => {
    const revoked = linkInvite({ type: 'Organization', isLinkOnly: true, remaining: 0, revokedAt: past() });
    await expect(canViewInvite(user, revoked)).resolves.toBe('revoked');
  });

  it('keeps allowedDomains and revokedAt on both invite views', async () => {
    const revokedAt = past();
    const invite = linkInvite({ type: 'Organization', isLinkOnly: true, allowedDomains: ['example.com'], revokedAt });
    expect(filterInviteRecipientsToSelf(invite, 'viewer@x.com')).toMatchObject({
      allowedDomains: ['example.com'],
      revokedAt,
    });
    const [view] = await toSharerInviteViews([invite], { id: 'admin', email: 'a@x.com', isAdmin: true });
    expect(view).toMatchObject({ allowedDomains: ['example.com'], revokedAt });
  });

  it('reports an exhausted link invite as exhausted', async () => {
    await expect(canViewInvite(user, linkInvite({ remaining: 0, isLinkOnly: true }))).resolves.toBe('exhausted');
  });

  it('denies a used-up invite that only reads as link-only because its flag predates isLinkOnly', async () => {
    await expect(canViewInvite(user, linkInvite({ remaining: 0 }))).resolves.toBe('denied');
  });

  it('reports an expired link invite with redemptions left as expired', async () => {
    await expect(canViewInvite(user, linkInvite({ expiresAt: past() }))).resolves.toBe('expired');
  });

  it('allows a link invite whose expiry is still in the future', async () => {
    await expect(canViewInvite(user, linkInvite({ expiresAt: future() }))).resolves.toBe('allowed');
  });

  it('reports an expired named invite as expired to its own recipient', async () => {
    await expect(canViewInvite(user, namedInvite(past()))).resolves.toBe('expired');
  });

  it('reports an expired invite as expired to a recipient who already accepted', async () => {
    const accepted = namedInvite(past(), { pending: [], accepted: ['viewer@x.com'], refused: [] });
    await expect(canViewInvite(user, accepted)).resolves.toBe('expired');
  });

  it('allows a named invite to its recipient while the expiry is in the future', async () => {
    await expect(canViewInvite(user, namedInvite(future()))).resolves.toBe('allowed');
  });

  it('still shows an expired named invite to a caller with share authority', async () => {
    authorizeByInviteType.mockResolvedValue(undefined);
    await expect(canViewInvite(user, namedInvite(past()))).resolves.toBe('allowed');
  });

  it('denies an expired named invite to a non-recipient without share authority', async () => {
    const named = namedInvite(past(), { pending: ['someone@x.com'], accepted: [], refused: [] });
    await expect(canViewInvite(user, named)).resolves.toBe('denied');
  });

  it('does not extend the link arm to a named invite the caller is not on', async () => {
    const named = linkInvite({ recipients: { pending: ['someone@x.com'], accepted: [], refused: [] } });
    await expect(canViewInvite(user, named)).resolves.toBe('denied');
    expect(authorizeByInviteType).toHaveBeenCalled();
  });

  // Project and Organization invites carry raw user ids. Before createInvite resolved those by
  // _id, their `pending` was always empty, so a link-only arm keyed on `pending.length` handed the
  // invite's contents (project/org id, name, inviter username, permissions) to any authenticated
  // caller holding the id.
  it('does not treat a named Project invite as a link invite', async () => {
    const named = linkInvite({ type: 'Project', isLinkOnly: false });
    await expect(canViewInvite(user, named)).resolves.toBe('denied');
    expect(authorizeByInviteType).toHaveBeenCalled();
  });

  it('does not treat a named Organization invite as a link invite', async () => {
    const named = linkInvite({ type: 'Organization', isLinkOnly: false });
    await expect(canViewInvite(user, named)).resolves.toBe('denied');
  });

  it('fails closed on a legacy Project invite that predates the flag', async () => {
    // No isLinkOnly at all and an empty pending: indistinguishable from a link invite by shape,
    // so the type is what decides. Only FabFile/Session recipients always resolved to emails.
    const legacy = linkInvite({ type: 'Project' });
    await expect(canViewInvite(user, legacy)).resolves.toBe('denied');
  });

  it('still treats a legacy FabFile invite with no recipients as a link invite', async () => {
    await expect(canViewInvite(user, linkInvite({ type: 'FabFile' }))).resolves.toBe('allowed');
  });

  it('honours an explicit isLinkOnly over the inferred fallback', async () => {
    await expect(canViewInvite(user, linkInvite({ type: 'Project', isLinkOnly: true }))).resolves.toBe('allowed');
  });

  it('still admits a named recipient by email, case-insensitively', async () => {
    const named = linkInvite({ recipients: { pending: ['VIEWER@x.com'], accepted: [], refused: [] } });
    await expect(canViewInvite(user, named)).resolves.toBe('allowed');
    expect(authorizeByInviteType).not.toHaveBeenCalled();
  });
});

describe('toSharerInviteViews inviter names', () => {
  const INVITER_ID = '64b7f0a1c2d3e4f5a6b7c8d9';
  const findResult = (users: unknown[]) => {
    const query = { collation: () => query, lean: () => Promise.resolve(users) };
    return query;
  };

  beforeEach(() => {
    userFind.mockReset();
    userFind.mockImplementation(() => findResult([{ _id: INVITER_ID, name: 'Ada Owner' }]));
  });

  it('names the inviter on an Organization invite', async () => {
    const [view] = await toSharerInviteViews(
      [{ id: 'inv1', type: 'Organization', inviterId: INVITER_ID, remaining: 1 }],
      { id: 'admin', email: 'a@x.com', isAdmin: true }
    );
    expect(view.inviterName).toBe('Ada Owner');
    expect(userFind).toHaveBeenCalledWith({ _id: { $in: [INVITER_ID] } }, expect.anything());
  });

  it('leaves other invite types without an inviter name and skips the lookup', async () => {
    const [view] = await toSharerInviteViews([{ id: 'inv1', type: 'Project', inviterId: INVITER_ID, remaining: 1 }], {
      id: 'admin',
      email: 'a@x.com',
      isAdmin: true,
    });
    expect(view).not.toHaveProperty('inviterName');
    expect(userFind).not.toHaveBeenCalled();
  });

  it('skips the lookup for an invite minted before inviterId existed', async () => {
    const [view] = await toSharerInviteViews([{ id: 'inv1', type: 'Organization', remaining: 1 }], {
      id: 'admin',
      email: 'a@x.com',
      isAdmin: true,
    });
    expect(view).not.toHaveProperty('inviterName');
    expect(userFind).not.toHaveBeenCalled();
  });
});

describe('getSpaceInvitePreview', () => {
  const space = {
    name: 'Guild',
    description: 'Plans',
    ownerUserId: 'owner1',
    members: [{ userId: 'm1' }, { userId: 'm2' }],
  };

  beforeEach(() => {
    findLiveById.mockReset().mockResolvedValue(space);
    userFindById.mockReset().mockResolvedValue({ name: 'Olive', username: 'olive', email: 'olive@x.com' });
  });

  it('counts the owner with the members and names the owner without any email', async () => {
    const out = await getSpaceInvitePreview('s1', 'stranger');

    expect(out).toEqual({
      name: 'Guild',
      description: 'Plans',
      ownerName: 'Olive',
      memberCount: 3,
      viewerIsMember: false,
    });
    expect(JSON.stringify(out)).not.toContain('@');
  });

  it.each([
    ['the owner', 'owner1'],
    ['a member', 'm2'],
  ])('flags %s as already in the Space', async (_label, viewerId) => {
    expect((await getSpaceInvitePreview('s1', viewerId))?.viewerIsMember).toBe(true);
  });

  it('falls back to the username when the owner has no display name', async () => {
    userFindById.mockResolvedValue({ name: '', username: 'olive', email: 'olive@x.com' });
    expect((await getSpaceInvitePreview('s1', 'x'))?.ownerName).toBe('olive');
  });

  it('returns null for a deleted Space', async () => {
    findLiveById.mockResolvedValue(null);
    expect(await getSpaceInvitePreview('s1', 'x')).toBeNull();
  });
});
