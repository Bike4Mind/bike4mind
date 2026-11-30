import { describe, it, expect, vi, beforeEach } from 'vitest';
import { InviteType, IUserDocument, Permission } from '@bike4mind/common';
import { BadRequestError, ForbiddenError, NotFoundError, UnprocessableEntityError } from '@bike4mind/utils';
import { createInvite } from './create';

/**
 * Authority tests for the InviteType.Group arm. Minting a group invite grants group membership,
 * so it requires the same org authority as the members route (assertCanManageOrgGroups).
 */
describe('sharingService - createInvite (group arm authority)', () => {
  const OWNER_ID = 'owner-1';
  const ADMIN_MEMBER_ID = 'org-admin-1';
  const PLAIN_MEMBER_ID = 'member-1';
  const OUTSIDER_ID = 'outsider-1';
  const GROUP_ID = 'group-1';
  const ORG_ID = 'org-1';
  const GROUP_NAME = 'Confidential Group';

  const group = { id: GROUP_ID, name: GROUP_NAME, organizationId: ORG_ID };

  const organization = {
    id: ORG_ID,
    name: 'Org',
    userId: OWNER_ID,
    adminUserIds: [ADMIN_MEMBER_ID],
    users: [
      { userId: ADMIN_MEMBER_ID, permissions: ['read'] },
      { userId: PLAIN_MEMBER_ID, permissions: ['read'] },
    ],
  };

  const asUser = (id: string, isAdmin = false) => ({ id, username: 'u', isAdmin }) as IUserDocument;

  let db: any;

  beforeEach(() => {
    db = {
      invites: { create: vi.fn(async (build: unknown) => ({ id: 'invite-1', ...(build as object) })) },
      // The recipient every case below names resolves, so these stay tests of minting AUTHORITY
      // rather than of recipient resolution.
      users: {
        findAllByEmailsOrUsernames: vi.fn(async () => [{ email: 'x@y.com', username: 'x' }]),
        findByIds: vi.fn(async () => []),
      },
      fabFiles: { shareable: { findShareAccessById: vi.fn() } },
      sessions: { shareable: { findShareAccessById: vi.fn() } },
      projects: { shareable: { findShareAccessById: vi.fn() } },
      organizations: { findById: vi.fn(async () => organization) },
      groups: { findById: vi.fn(async () => group) },
    };
  });

  // Names a recipient: a Group invite is not shareable by link, so a recipientless one is refused
  // at mint. These cases are about who may MINT one, not about who it names.
  const create = (user: IUserDocument, id = GROUP_ID) =>
    createInvite(user, { id, type: InviteType.Group, permissions: [Permission.read], recipients: ['x@y.com'] } as any, {
      db,
    });

  it('allows the billing owner to create a group invite', async () => {
    const invite = await create(asUser(OWNER_ID));

    expect(invite.name).toBe(GROUP_NAME);
    expect(db.invites.create).toHaveBeenCalled();
  });

  it('allows an appointed org admin who is still a member', async () => {
    const invite = await create(asUser(ADMIN_MEMBER_ID));

    expect(invite.name).toBe(GROUP_NAME);
  });

  it('allows a platform admin', async () => {
    const invite = await create(asUser('platform-1', true));

    expect(invite.name).toBe(GROUP_NAME);
  });

  it('rejects a group invite created by a plain org member', async () => {
    await expect(create(asUser(PLAIN_MEMBER_ID))).rejects.toThrow(ForbiddenError);
    expect(db.invites.create).not.toHaveBeenCalled();
  });

  it('rejects a caller outside the organization indistinguishably from a missing group', async () => {
    // BadRequestError, not ForbiddenError: a 403 here would confirm to an outsider that this group
    // id exists. Same error and message as the missing-group case below.
    await expect(create(asUser(OUTSIDER_ID))).rejects.toSatisfy(
      (e: Error) => e instanceof BadRequestError && !e.message.includes(GROUP_NAME)
    );
    expect(db.invites.create).not.toHaveBeenCalled();
  });

  it('gives an org member 403 but an outsider the generic error, for the same group', async () => {
    // The pair is the point: authority failures inside the org stay legible, while existence stays
    // hidden from outside it. Asserting either alone would not pin the distinction.
    await expect(create(asUser(PLAIN_MEMBER_ID))).rejects.toThrow(ForbiddenError);
    await expect(create(asUser(OUTSIDER_ID))).rejects.toThrow(BadRequestError);
  });

  it('rejects an appointed org admin who is no longer a member', async () => {
    db.organizations.findById = vi.fn(async () => ({
      ...organization,
      users: [{ userId: PLAIN_MEMBER_ID, permissions: [] }],
    }));

    // A removed admin is no longer in the org, so they get the outsider error rather than a 403 -
    // a stale adminUserIds entry must not reveal that the group still exists.
    await expect(create(asUser(ADMIN_MEMBER_ID))).rejects.toThrow(BadRequestError);
    expect(db.invites.create).not.toHaveBeenCalled();
  });

  it('fails closed for a group with no organizationId (pre-org-groups data)', async () => {
    db.groups.findById = vi.fn(async () => ({ id: GROUP_ID, name: GROUP_NAME }));

    await expect(create(asUser(OWNER_ID))).rejects.toThrow(BadRequestError);
    expect(db.organizations.findById).not.toHaveBeenCalled();
  });

  it('fails closed when the group is missing', async () => {
    db.groups.findById = vi.fn(async () => null);

    await expect(create(asUser(OWNER_ID))).rejects.toThrow(BadRequestError);
  });

  it('fails closed when the owning organization is missing', async () => {
    db.organizations.findById = vi.fn(async () => null);

    await expect(create(asUser(OWNER_ID))).rejects.toThrow(BadRequestError);
  });

  // Named somebody, resolved nobody: the same dead row the Project/Organization arm refuses one
  // branch up, which the bare Group arm was not covering. Fails closed either way, but the sharer
  // was told it had worked.
  it('refuses a Group invite whose recipients all fail to resolve', async () => {
    db.users.findAllByEmailsOrUsernames = vi.fn(async () => []);

    await expect(
      createInvite(
        asUser(OWNER_ID),
        { id: GROUP_ID, type: InviteType.Group, permissions: [Permission.read], recipients: ['ghost@x.com'] } as any,
        { db }
      )
    ).rejects.toSatisfy((e: Error) => e instanceof BadRequestError && /could not find a user/i.test(e.message));
    expect(db.invites.create).not.toHaveBeenCalled();
  });

  // Group is the type the two named refusals used to miss. It is not shareable by link either, so a
  // recipientless one persisted isLinkOnly false with an empty pending and was then refused at both
  // the view and the accept gate - a row minted successfully that nobody could ever redeem.
  it('refuses a recipientless Group invite, which no gate downstream would let anyone redeem', async () => {
    await expect(
      createInvite(
        asUser(OWNER_ID),
        { id: GROUP_ID, type: InviteType.Group, permissions: [Permission.read], recipients: [] } as any,
        { db }
      )
    ).rejects.toSatisfy((e: Error) => e instanceof BadRequestError && /recipients are required/i.test(e.message));
    expect(db.invites.create).not.toHaveBeenCalled();
  });
});

/**
 * Authority tests for the InviteType.Project arm. Scoped to the caller's share access
 * (shareable.findShareAccessById), matching the FabFile arm - previously an unscoped findById,
 * so any authenticated caller who knew a project id could mint an invite for it.
 */
describe('sharingService - createInvite (project arm authority)', () => {
  const PROJECT_ID = 'project-1';
  const PROJECT_NAME = 'Confidential Project';

  const asUser = (id: string) => ({ id, username: 'u', isAdmin: false }) as IUserDocument;

  let db: any;
  let findShareAccessById: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    findShareAccessById = vi.fn();
    db = {
      invites: { create: vi.fn(async (build: unknown) => ({ id: 'invite-2', ...(build as object) })) },
      users: {
        findAllByEmailsOrUsernames: vi.fn(async () => []),
        findByIds: vi.fn(async () => [{ id: 'member-1', email: 'member@x.com', username: 'member' }]),
      },
      projects: { shareable: { findShareAccessById } },
    };
  });

  // A Project invite always names someone - there is no link-share form of one - so the fixture
  // carries a recipient the id resolver can find.
  const create = (user: IUserDocument, id = PROJECT_ID) =>
    createInvite(
      user,
      { id, type: InviteType.Project, permissions: [Permission.read], recipients: ['member-1'] } as any,
      { db }
    );

  it('creates an invite when the caller has share access, scoped to that caller and id', async () => {
    findShareAccessById.mockResolvedValue({ id: PROJECT_ID, name: PROJECT_NAME, userId: 'owner-2' });
    const user = asUser('owner-2');

    const invite = await create(user);

    expect(invite.name).toBe(PROJECT_NAME);
    expect(findShareAccessById).toHaveBeenCalledWith(user, PROJECT_ID);
  });

  it("stores the loaded document's id, not the caller's spelling of it", async () => {
    findShareAccessById.mockResolvedValue({ id: PROJECT_ID, name: PROJECT_NAME, userId: 'owner-2' });

    await create(asUser('owner-2'), PROJECT_ID.toUpperCase());

    expect(db.invites.create).toHaveBeenCalledWith(expect.objectContaining({ documentId: PROJECT_ID }));
  });

  it('rejects when the scoped lookup finds nothing', async () => {
    // Deliberately NOT named "indistinguishably from a missing project": with a single mock,
    // "no access" and "does not exist" are the same input, so nothing here distinguishes them.
    // That property is real (findShareAccessById returns null for both) but only the e2e test can
    // demonstrate it - see projectInviteAuth.e2e.test.ts.
    findShareAccessById.mockResolvedValue(null);

    await expect(create(asUser('outsider-1'))).rejects.toThrow(NotFoundError);
    expect(db.invites.create).not.toHaveBeenCalled();
  });
});

/**
 * Authority tests for the InviteType.Session arm. A notebook shared by link grants its recipients
 * [read, share], so the lookup is scoped to share access (not ownership), matching the FabFile and
 * Project arms; the permission cap still bounds what a sharee can hand on.
 */
describe('sharingService - createInvite (session arm authority)', () => {
  const SESSION_ID = 'session-1';
  const OWNER = 'owner-s';
  const SHAREE = 'sharee-s';

  const asUser = (id: string) => ({ id, username: 'u', isAdmin: false, groups: [] }) as unknown as IUserDocument;

  const notebook = {
    id: SESSION_ID,
    name: 'Shared Notebook',
    userId: OWNER,
    users: [{ userId: SHAREE, permissions: [Permission.read, Permission.share] }],
    groups: [],
  };

  let db: any;
  let findShareAccessById: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    findShareAccessById = vi.fn();
    db = {
      invites: { create: vi.fn(async (build: unknown) => ({ id: 'invite-s', ...(build as object) })) },
      users: { findAllByEmailsOrUsernames: vi.fn(async () => []), findByIds: vi.fn(async () => []) },
      sessions: { shareable: { findShareAccessById } },
    };
  });

  const mintLink = (user: IUserDocument, permissions: Permission[] = [Permission.read]) =>
    createInvite(user, { id: SESSION_ID, type: InviteType.Session, permissions } as any, { db });

  it('lets a non-owner sharee holding [read, share] mint a link that passes share on', async () => {
    findShareAccessById.mockResolvedValue(notebook);
    const user = asUser(SHAREE);

    // ShareModal sends [read, share] for a link, so that is the shape that has to clear the cap.
    const invite = await mintLink(user, [Permission.read, Permission.share]);

    expect(invite.name).toBe('Shared Notebook');
    expect((invite as any).permissions).toEqual([Permission.read, Permission.share]);
    // accept.ts re-checks this minter's current access on redemption, keyed on inviterId.
    expect((invite as any).inviterId).toBe(SHAREE);
    expect(findShareAccessById).toHaveBeenCalledWith(user, SESSION_ID);
  });

  it('lets a user holding share through a group mint a link', async () => {
    findShareAccessById.mockResolvedValue({
      ...notebook,
      users: [],
      groups: [{ groupId: 'group-1', permissions: [Permission.read, Permission.share] }],
    });
    const user = { ...asUser('group-member'), groups: ['group-1'] } as unknown as IUserDocument;

    const invite = await mintLink(user, [Permission.read, Permission.share]);

    expect((invite as any).permissions).toEqual([Permission.read, Permission.share]);
    expect((invite as any).inviterId).toBe('group-member');
  });

  type MintedInvite = {
    recipients: { pending: string[] };
    typedRecipients?: string[];
    isLinkOnly?: boolean;
    remaining?: number;
  };
  const minted = (invite: unknown) => invite as MintedInvite;

  describe('named recipient with no account', () => {
    const invitePeople = (recipients: string[]) =>
      createInvite(
        asUser(OWNER),
        { id: SESSION_ID, type: InviteType.Session, permissions: [Permission.read], recipients } as never,
        { db }
      );

    beforeEach(() => findShareAccessById.mockResolvedValue(notebook));

    it('keeps a typed address, normalized, as a pending recipient', async () => {
      const invite = await invitePeople([' New.Person@Example.com ']);

      expect(minted(invite).recipients.pending).toEqual(['new.person@example.com']);
      expect(minted(invite).typedRecipients).toEqual(['new.person@example.com']);
      expect(minted(invite).isLinkOnly).toBe(false);
      expect(minted(invite).remaining).toBe(1);
    });

    it('stores the account email when the typed address belongs to an account', async () => {
      db.users.findAllByEmailsOrUsernames = vi.fn(async () => [{ email: 'Friend@Example.com', username: 'friend' }]);

      const invite = await invitePeople(['friend@example.com', 'new@example.com']);

      expect(minted(invite).recipients.pending).toEqual(['Friend@Example.com', 'new@example.com']);
    });

    it('does not let a self-set username that looks like the address claim the invite', async () => {
      db.users.findAllByEmailsOrUsernames = vi.fn(async () => [{ email: 'impostor@x.com', username: 'victim@x.com' }]);

      const invite = await invitePeople(['victim@x.com']);

      expect(minted(invite).recipients.pending).toEqual(['victim@x.com']);
    });

    it.each(['unknown-user', 'not-an-email@'])('still refuses %s', async recipient => {
      await expect(invitePeople([recipient])).rejects.toThrow(`Could not find a user for: ${recipient}`);
      expect(db.invites.create).not.toHaveBeenCalled();
    });
  });

  it('refuses a caller the share-access lookup does not match, e.g. a read-only sharee', async () => {
    // findShareAccessById matches owner, users[].share and groups[].share only, so a read-only
    // sharee comes back null; the mock stands in for that query result.
    findShareAccessById.mockResolvedValue(null);

    await expect(mintLink(asUser('reader-s'))).rejects.toThrow('Document not found');
    expect(db.invites.create).not.toHaveBeenCalled();
  });

  it('refuses a sharee granting update, which they do not hold', async () => {
    findShareAccessById.mockResolvedValue(notebook);

    await expect(mintLink(asUser(SHAREE), [Permission.read, Permission.update])).rejects.toSatisfy(
      (e: Error) => e instanceof BadRequestError && e.message.includes('update')
    );
    expect(db.invites.create).not.toHaveBeenCalled();
  });
});

/**
 * A recipient that findAllByEmailsOrUsernames does not resolve previously fell through
 * silently: the invite was still created with an empty pending list and the route returned
 * 200, so the recipient's inbox stayed empty with no visible failure anywhere (#1151). Scoped
 * to FabFile/Session, since Organization/Project send raw user ids through this same
 * recipients array via a different resolution path and must keep tolerating a 0-match result.
 */
describe('sharingService - createInvite (recipient resolution)', () => {
  const FILE_ID = 'file-1';
  const FILE_NAME = 'doc.pdf';
  const PROJECT_ID = 'project-9';
  const PROJECT_NAME = 'Some Project';

  const asUser = (id: string) => ({ id, username: 'u', isAdmin: false }) as IUserDocument;

  let db: any;

  beforeEach(() => {
    db = {
      invites: { create: vi.fn(async (build: unknown) => ({ id: 'invite-3', ...(build as object) })) },
      users: { findAllByEmailsOrUsernames: vi.fn(async () => []), findByIds: vi.fn(async () => []) },
      fabFiles: {
        shareable: {
          findShareAccessById: vi.fn(async () => ({ id: FILE_ID, fileName: FILE_NAME, userId: 'owner-3' })),
        },
      },
      projects: {
        shareable: {
          findShareAccessById: vi.fn(async () => ({ id: PROJECT_ID, name: PROJECT_NAME, userId: 'owner-4' })),
        },
      },
    };
  });

  const createFabFile = (recipients: string[]) =>
    createInvite(
      asUser('owner-3'),
      { id: FILE_ID, type: InviteType.FabFile, permissions: [Permission.read], recipients } as any,
      { db }
    );

  const createProject = (recipients: string[]) =>
    createInvite(
      asUser('owner-4'),
      { id: PROJECT_ID, type: InviteType.Project, permissions: [Permission.read], recipients } as any,
      { db }
    );

  it('throws for an unresolved recipient on a FabFile (By Users) invite instead of silently creating a 0-recipient share', async () => {
    db.users.findAllByEmailsOrUsernames = vi.fn(async () => [{ email: 'a@x.com', username: 'a' }]);

    await expect(createFabFile(['a@x.com', 'nobody@x.com'])).rejects.toSatisfy(
      (e: Error) => e instanceof BadRequestError && e.message.includes('nobody@x.com')
    );
    expect(db.invites.create).not.toHaveBeenCalled();
  });

  it('resolves a recipient against a matched user record with different casing', async () => {
    db.users.findAllByEmailsOrUsernames = vi.fn(async () => [{ email: 'Friend@Example.com', username: 'friend' }]);

    const invite = await createFabFile(['friend@example.com']);

    expect(db.invites.create).toHaveBeenCalled();
    expect((invite as any).recipients.pending).toEqual(['Friend@Example.com']);
  });

  it('resolves an id-shaped Project recipient by _id into pending', async () => {
    // The add-members modals send `recipients: [userId]`, which findAllByEmailsOrUsernames cannot
    // resolve (it queries email and username only). Leaving pending empty made the invite read as
    // "names nobody", which is what let any authenticated holder of the id view and accept it.
    db.users.findAllByEmailsOrUsernames = vi.fn(async () => []);
    db.users.findByIds = vi.fn(async () => [{ id: 'user-id-123', email: 'member@x.com', username: 'member' }]);

    const invite = await createProject(['user-id-123']);

    expect(db.users.findByIds).toHaveBeenCalledWith(['user-id-123']);
    expect((invite as any).recipients.pending).toEqual(['member@x.com']);
    expect((invite as any).isLinkOnly).toBe(false);
  });

  describe('typedRecipients', () => {
    it('records an address the inviter typed, matched case-insensitively', async () => {
      db.users.findAllByEmailsOrUsernames = vi.fn(async () => [{ email: 'Friend@Example.com', username: 'friend' }]);

      const invite = await createFabFile(['friend@example.com']);

      expect((invite as any).typedRecipients).toEqual(['friend@example.com']);
    });

    it('does not record an address resolved from a username', async () => {
      db.users.findAllByEmailsOrUsernames = vi.fn(async () => [{ email: 'friend@example.com', username: 'friend' }]);

      const invite = await createFabFile(['friend']);

      expect((invite as any).recipients.pending).toEqual(['friend@example.com']);
      expect((invite as any).typedRecipients).toEqual([]);
    });

    it('does not record an address resolved from a user id', async () => {
      db.users.findByIds = vi.fn(async () => [{ id: 'user-id-123', email: 'member@x.com', username: 'member' }]);

      const invite = await createProject(['user-id-123']);

      expect((invite as any).recipients.pending).toEqual(['member@x.com']);
      expect((invite as any).typedRecipients).toEqual([]);
    });

    it('records only the typed entry when a project invite mixes an id and an address', async () => {
      db.users.findAllByEmailsOrUsernames = vi.fn(async () => [{ email: 'typed@x.com', username: 'typed' }]);
      db.users.findByIds = vi.fn(async () => [{ id: 'user-id-123', email: 'member@x.com', username: 'member' }]);

      const invite = await createProject(['typed@x.com', 'user-id-123']);

      expect((invite as any).typedRecipients).toEqual(['typed@x.com']);
    });
  });

  describe('project invite to an address with no account', () => {
    it('keeps the typed address, normalized, as a pending recipient', async () => {
      const invite = await createProject([' New.Person@Example.com ']);

      expect((invite as any).recipients.pending).toEqual(['new.person@example.com']);
      expect((invite as any).typedRecipients).toEqual(['new.person@example.com']);
      expect((invite as any).remaining).toBe(1);
    });

    it('stores the account email once when the typed address does belong to an account', async () => {
      db.users.findAllByEmailsOrUsernames = vi.fn(async () => [{ email: 'Friend@Example.com', username: 'friend' }]);

      const invite = await createProject(['friend@example.com']);

      expect((invite as any).recipients.pending).toEqual(['Friend@Example.com']);
    });

    it('does not let a self-set username that looks like the address claim the invite', async () => {
      db.users.findAllByEmailsOrUsernames = vi.fn(async () => [{ email: 'impostor@x.com', username: 'victim@x.com' }]);

      const invite = await createProject(['victim@x.com']);

      expect((invite as any).recipients.pending).toEqual(['victim@x.com']);
    });

    it('still refuses a recipient that is neither a known id nor a valid address', async () => {
      await expect(createProject(['not-an-email@'])).rejects.toBeInstanceOf(BadRequestError);
      expect(db.invites.create).not.toHaveBeenCalled();
    });
  });

  it('throws rather than minting a Project invite whose recipients all fail to resolve', async () => {
    db.users.findAllByEmailsOrUsernames = vi.fn(async () => []);
    db.users.findByIds = vi.fn(async () => []);

    await expect(createProject(['user-id-123'])).rejects.toBeInstanceOf(BadRequestError);
    expect(db.invites.create).not.toHaveBeenCalled();
  });

  // isLinkOnly has to agree with isLinkOnlyInvite's legacy inference in @bike4mind/common, which
  // only ever treats FabFile and Session as link-shareable. A Project invite flagged link-only
  // would be redeemable by any holder of the id, and acceptProject then pushes a grant onto every
  // file and session the project holds.
  // The message, not just the class: the unresolvable-recipient refusal a few lines away in
  // create.ts is also a BadRequestError, so asserting the class alone would pass on either.
  it('refuses a recipientless Project invite rather than minting a link-only one', async () => {
    await expect(
      createInvite(
        asUser('owner-4'),
        { id: PROJECT_ID, type: InviteType.Project, permissions: [Permission.read], recipients: [] } as any,
        { db }
      )
    ).rejects.toSatisfy((e: Error) => e instanceof BadRequestError && /recipients are required/i.test(e.message));
    expect(db.invites.create).not.toHaveBeenCalled();
  });

  it('refuses a Project invite with no recipients key at all', async () => {
    await expect(
      createInvite(
        asUser('owner-4'),
        { id: PROJECT_ID, type: InviteType.Project, permissions: [Permission.read] } as any,
        { db }
      )
    ).rejects.toSatisfy((e: Error) => e instanceof BadRequestError && /recipients are required/i.test(e.message));
    expect(db.invites.create).not.toHaveBeenCalled();
  });

  it('marks a recipientless share link as link-only and a named invite as not', async () => {
    db.users.findAllByEmailsOrUsernames = vi.fn(async () => [{ email: 'a@x.com', username: 'a' }]);

    expect(((await createFabFile([])) as any).isLinkOnly).toBe(true);
    expect(((await createFabFile(['a@x.com'])) as any).isLinkOnly).toBe(false);
  });

  it('throws for a recipient matched only by username with no email, instead of silently dropping them', async () => {
    // accept.ts keys recipients.pending/accepted on email and rejects an emailless accepter
    // outright, so a username-only match is not actually shareable - it must fail loudly here,
    // not vanish from pending while the sharer is told the share succeeded.
    db.users.findAllByEmailsOrUsernames = vi.fn(async () => [{ email: null, username: 'noemail' }]);

    await expect(createFabFile(['noemail'])).rejects.toSatisfy(
      (e: Error) => e instanceof BadRequestError && e.message.includes('noemail')
    );
    expect(db.invites.create).not.toHaveBeenCalled();
  });

  it('throws when one recipient string matches more than one distinct user (case-insensitive collision)', async () => {
    // Uniqueness on the User schema is case-sensitive, so "Bob" and "bob" can be two real,
    // distinct accounts. The now-case-insensitive lookup can return both for one input - that
    // must fail as ambiguous, not silently grant access to whichever one happened to match.
    db.users.findAllByEmailsOrUsernames = vi.fn(async () => [
      { email: 'bob@x.com', username: 'Bob' },
      { email: 'BOB@x.com', username: 'bob' },
    ]);

    await expect(createFabFile(['bob'])).rejects.toSatisfy(
      (e: Error) => e instanceof BadRequestError && e.message.includes('bob')
    );
    expect(db.invites.create).not.toHaveBeenCalled();
  });

  it('sets remaining to the number of distinct resolved recipients, not a flat 1, for a multi-recipient share', async () => {
    // Previously every By-Users invite defaulted to remaining:1 regardless of recipient count,
    // so only the first of several recipients could ever accept while the sharer was told all
    // of them succeeded (#1151 acceptance criteria 1).
    db.users.findAllByEmailsOrUsernames = vi.fn(async () => [
      { email: 'a@x.com', username: 'a' },
      { email: 'b@x.com', username: 'b' },
    ]);

    const invite = await createFabFile(['a@x.com', 'b@x.com']);

    expect((invite as any).remaining).toBe(2);
    expect((invite as any).recipients.pending).toEqual(['a@x.com', 'b@x.com']);
  });

  it('dedupes when two recipient strings resolve to the same person, and remaining matches the unique count', async () => {
    db.users.findAllByEmailsOrUsernames = vi.fn(async () => [{ email: 'a@x.com', username: 'a' }]);

    const invite = await createFabFile(['a@x.com', 'a']);

    expect((invite as any).remaining).toBe(1);
    expect((invite as any).recipients.pending).toEqual(['a@x.com']);
  });
});

/**
 * Authority tests for the InviteType.Organization arm. An org invite is a membership grant, so it
 * is gated on actual membership (billing owner, users[] row, or platform admin), not share access.
 * An outsider gets the same error as a missing org so the org's existence is not disclosed.
 */
describe('sharingService - createInvite (organization arm authority)', () => {
  const OWNER_ID = 'org-owner-1';
  const MEMBER_ID = 'org-member-1';
  const OUTSIDER_ID = 'org-outsider-1';
  const ORG_ID = 'org-auth-1';
  const ORG_NAME = 'Acme Inc';
  const RECIPIENT_ID = 'recipient-1';

  const organization = {
    id: ORG_ID,
    name: ORG_NAME,
    userId: OWNER_ID,
    adminUserIds: [MEMBER_ID],
    users: [{ userId: MEMBER_ID, permissions: ['read'] }],
    seats: 10,
  };

  const asUser = (id: string, isAdmin = false) => ({ id, username: 'u', isAdmin }) as IUserDocument;

  let db: any;

  beforeEach(() => {
    db = {
      invites: {
        create: vi.fn(async (build: unknown) => ({ id: 'invite-org-1', ...(build as object) })),
        findAllByDocumentId: vi.fn(async () => []),
      },
      users: {
        findAllByEmailsOrUsernames: vi.fn(async () => []),
        findByIds: vi.fn(async () => [{ id: RECIPIENT_ID, email: 'r@x.com', username: 'r' }]),
      },
      fabFiles: { shareable: { findShareAccessById: vi.fn() } },
      sessions: { shareable: { findShareAccessById: vi.fn() } },
      projects: { shareable: { findShareAccessById: vi.fn() } },
      organizations: { findById: vi.fn(async () => organization) },
      groups: { findById: vi.fn() },
    };
  });

  const create = (user: IUserDocument) =>
    createInvite(
      user,
      { id: ORG_ID, type: InviteType.Organization, permissions: [Permission.read], recipients: [RECIPIENT_ID] } as any,
      { db }
    );

  it('keeps an exact email recipient without an account so they can register before accepting', async () => {
    db.users.findByIds.mockResolvedValue([]);
    const invite = await createInvite(
      asUser(OWNER_ID),
      { id: ORG_ID, type: InviteType.Organization, permissions: [Permission.read], recipients: [' New@Example.com '] },
      { db }
    );
    expect(invite.recipients?.pending).toEqual(['new@example.com']);
    expect(invite.remaining).toBe(1);
    expect(invite.typedRecipients).toEqual(['new@example.com']);
  });

  it('refuses an unresolved organization username rather than making an unusable invite', async () => {
    db.users.findByIds.mockResolvedValue([]);
    await expect(
      createInvite(
        asUser(OWNER_ID),
        { id: ORG_ID, type: InviteType.Organization, permissions: [Permission.read], recipients: ['unknown-user'] },
        { db }
      )
    ).rejects.toThrow('Could not find a user');
    expect(db.invites.create).not.toHaveBeenCalled();
  });

  it.each([
    ['email', ' New@Example.com '],
    ['id', RECIPIENT_ID],
    ['username', 'new-user'],
  ])('rejects a pending email recipient invited again by %s', async (recipientType, recipient) => {
    const registeredUser = { id: RECIPIENT_ID, email: 'New@Example.com', username: 'new-user' };
    db.users.findByIds.mockResolvedValue(recipientType === 'id' ? [registeredUser] : []);
    db.users.findAllByEmailsOrUsernames.mockResolvedValue(recipientType === 'username' ? [registeredUser] : []);
    db.invites.findAllByDocumentId.mockResolvedValue([
      {
        type: InviteType.Organization,
        remaining: 1,
        expiresAt: new Date(Date.now() + 60000),
        recipients: { pending: ['NEW@example.com'] },
      },
    ]);

    await expect(
      createInvite(
        asUser(OWNER_ID),
        { id: ORG_ID, type: InviteType.Organization, permissions: [Permission.read], recipients: [recipient] },
        { db }
      )
    ).rejects.toThrow(new BadRequestError('A recipient already has a pending organization invitation'));

    expect(db.invites.create).not.toHaveBeenCalled();
    expect(db.invites.findAllByDocumentId).toHaveBeenCalledExactlyOnceWith(ORG_ID);
  });

  it('stores one normalized pending recipient when email and account aliases name the same person', async () => {
    const registeredUser = { id: RECIPIENT_ID, email: 'New@Example.com', username: 'new-user' };
    db.users.findByIds.mockResolvedValue([registeredUser]);
    db.users.findAllByEmailsOrUsernames.mockResolvedValue([registeredUser]);
    db.organizations.findById.mockResolvedValue({ ...organization, seats: 3 });

    const invite = await createInvite(
      asUser(OWNER_ID),
      {
        id: ORG_ID,
        type: InviteType.Organization,
        permissions: [Permission.read],
        recipients: [RECIPIENT_ID, 'new-user', ' NEW@example.com '],
      },
      { db }
    );

    expect(invite.recipients?.pending).toEqual(['new@example.com']);
    expect(invite.remaining).toBe(1);
  });

  it.each(['expired', 'exhausted', 'other-type'] as const)(
    'does not reserve an organization seat for an %s invitation',
    async state => {
      db.organizations.findById.mockResolvedValue({ ...organization, seats: 3 });
      db.invites.findAllByDocumentId.mockResolvedValue([
        {
          type: state === 'other-type' ? InviteType.Project : InviteType.Organization,
          remaining: state === 'exhausted' ? 0 : 1,
          expiresAt: state === 'expired' ? new Date(0) : new Date(Date.now() + 60000),
          recipients: { pending: ['R@x.com'] },
        },
      ]);
      await expect(create(asUser(OWNER_ID))).resolves.toMatchObject({ id: 'invite-org-1' });
    }
  );

  it.each([undefined, new Date('2099-01-01')])(
    'reserves a seat for an active invitation with expiry %s',
    async expiresAt => {
      db.organizations.findById.mockResolvedValue({ ...organization, seats: 3 });
      db.invites.findAllByDocumentId.mockResolvedValue([
        {
          type: InviteType.Organization,
          remaining: 1,
          expiresAt,
          recipients: { pending: ['earlier@example.com'] },
        },
      ]);
      await expect(create(asUser(OWNER_ID))).rejects.toThrow('Organization is full');
      expect(db.invites.create).not.toHaveBeenCalled();
    }
  );

  it('allows the billing owner to create an org invite', async () => {
    const invite = await create(asUser(OWNER_ID));

    expect(invite.name).toBe(ORG_NAME);
    expect(db.invites.create).toHaveBeenCalled();
  });

  it('allows an appointed org admin (in adminUserIds + users[])', async () => {
    const invite = await create(asUser(MEMBER_ID));

    expect(invite.name).toBe(ORG_NAME);
    expect(db.invites.create).toHaveBeenCalled();
  });

  it('rejects a plain member not in adminUserIds (disclosure guard passes, authority gate throws)', async () => {
    const plainMemberOrg = {
      ...organization,
      adminUserIds: [],
      users: [{ userId: MEMBER_ID, permissions: ['read'] as string[] }],
    };
    db.organizations.findById = vi.fn(async () => plainMemberOrg);

    const { ForbiddenError } = await import('@bike4mind/utils');
    await expect(create(asUser(MEMBER_ID))).rejects.toThrow(ForbiddenError);
    expect(db.invites.create).not.toHaveBeenCalled();
  });

  it('allows a platform admin even without direct membership', async () => {
    const invite = await create(asUser('platform-1', true));

    expect(invite.name).toBe(ORG_NAME);
    expect(db.invites.create).toHaveBeenCalled();
  });

  it('rejects an outsider indistinguishably from a missing org', async () => {
    await expect(create(asUser(OUTSIDER_ID))).rejects.toSatisfy(
      (e: Error) => e instanceof BadRequestError && e.message === 'Organization not found'
    );
    expect(db.invites.create).not.toHaveBeenCalled();
  });

  it('fails closed when the org does not exist', async () => {
    db.organizations.findById = vi.fn(async () => null);

    await expect(create(asUser(OWNER_ID))).rejects.toThrow(BadRequestError);
    expect(db.invites.create).not.toHaveBeenCalled();
  });

  describe('invite role', () => {
    const createWith = (user: IUserDocument, permissions: Permission[]) =>
      createInvite(
        user,
        { id: ORG_ID, type: InviteType.Organization, permissions, recipients: [RECIPIENT_ID] },
        { db }
      );

    it.each([
      ['viewer', [Permission.read]],
      ['editor', [Permission.update, Permission.read]],
    ])('lets a manager invite a %s and stores the canonical set', async (_role, permissions) => {
      const invite = await createWith(asUser(MEMBER_ID), permissions);

      expect([...invite.permissions].sort()).toEqual([...permissions].sort());
    });

    it('refuses an admin invite from a manager', async () => {
      await expect(
        createWith(asUser(MEMBER_ID), [Permission.read, Permission.update, Permission.share])
      ).rejects.toThrow(ForbiddenError);
      expect(db.invites.create).not.toHaveBeenCalled();
    });

    it.each([
      ['the owner', OWNER_ID, false],
      ['a platform admin', 'platform-1', true],
    ])('lets %s invite an admin', async (_who, id, isAdmin) => {
      const invite = await createWith(asUser(id, isAdmin), [Permission.share, Permission.update, Permission.read]);

      expect(invite.permissions).toEqual([Permission.read, Permission.update, Permission.share]);
    });

    it.each([
      ['empty', []],
      ['share alone', [Permission.share]],
      ['delete', [Permission.read, Permission.delete]],
      ['update without read', [Permission.update]],
    ])('rejects a %s permission set as no known role', async (_label, permissions) => {
      await expect(createWith(asUser(OWNER_ID), permissions as Permission[])).rejects.toThrow(
        new BadRequestError('Invalid role for organization invite')
      );
      expect(db.invites.create).not.toHaveBeenCalled();
    });

    it('collapses duplicate permissions to the role set', async () => {
      const invite = await createWith(asUser(OWNER_ID), [Permission.read, Permission.read]);

      expect(invite.permissions).toEqual([Permission.read]);
      expect(db.invites.create).toHaveBeenCalledWith(expect.objectContaining({ permissions: [Permission.read] }));
    });
  });
});

/**
 * A sharee re-sharing a document must not be able to mint permissions they do not themselves
 * hold: with `share` alone they could otherwise issue a link carrying `update`/`delete` and
 * redeem it on their own account.
 */
describe('sharingService - createInvite (permission capping)', () => {
  const FILE_ID = 'file-cap';
  const OWNER = 'owner-cap';
  const SHAREE = 'sharee-cap';

  const asUser = (id: string, groups: string[] = []) =>
    ({ id, username: 'u', isAdmin: false, groups }) as unknown as IUserDocument;

  const file = (overrides: Record<string, unknown>) => ({
    id: FILE_ID,
    fileName: 'doc.pdf',
    userId: OWNER,
    users: [],
    groups: [],
    ...overrides,
  });

  const dbFor = (doc: unknown) => ({
    invites: { create: vi.fn(async (build: unknown) => ({ id: 'invite-cap', ...(build as object) })) },
    users: { findAllByEmailsOrUsernames: vi.fn(async () => []), findByIds: vi.fn(async () => []) },
    fabFiles: { shareable: { findShareAccessById: vi.fn(async () => doc) } },
  });

  const mint = (user: IUserDocument, db: unknown, permissions: Permission[]) =>
    createInvite(user, { id: FILE_ID, type: InviteType.FabFile, permissions } as any, { db } as any);

  it('refuses a permission the sharer does not hold, naming it', async () => {
    const db = dbFor(file({ users: [{ userId: SHAREE, permissions: [Permission.read, Permission.share] }] }));

    await expect(mint(asUser(SHAREE), db, [Permission.update])).rejects.toSatisfy(
      (e: Error) => e instanceof BadRequestError && e.message.includes('update')
    );
    expect(db.invites.create).not.toHaveBeenCalled();
  });

  it('allows the permissions the sharer does hold', async () => {
    const db = dbFor(file({ users: [{ userId: SHAREE, permissions: [Permission.read, Permission.share] }] }));

    const invite = await mint(asUser(SHAREE), db, [Permission.read]);

    expect((invite as any).permissions).toEqual([Permission.read]);
  });

  it('lets the owner mint anything', async () => {
    const db = dbFor(file({}));

    const invite = await mint(asUser(OWNER), db, [Permission.update, Permission.delete]);

    expect((invite as any).permissions).toEqual([Permission.update, Permission.delete]);
  });

  it('counts a grant the sharer holds through a group', async () => {
    const db = dbFor(file({ groups: [{ groupId: 'g1', permissions: [Permission.read, Permission.share] }] }));

    const invite = await mint(asUser(SHAREE, ['g1']), db, [Permission.read]);

    expect((invite as any).permissions).toEqual([Permission.read]);
  });

  it('lets a share-only sharee grant read, which is what a share grant is for', async () => {
    const db = dbFor(file({ users: [{ userId: SHAREE, permissions: [Permission.share] }] }));

    const invite = await mint(asUser(SHAREE), db, [Permission.read]);

    expect((invite as any).permissions).toEqual([Permission.read]);
  });

  it('still refuses update from a share-only sharee', async () => {
    const db = dbFor(file({ users: [{ userId: SHAREE, permissions: [Permission.share] }] }));

    await expect(mint(asUser(SHAREE), db, [Permission.update])).rejects.toThrow(BadRequestError);
  });

  it('does not count a grant on a group the sharer is not in', async () => {
    const db = dbFor(file({ groups: [{ groupId: 'g-other', permissions: [Permission.read, Permission.update] }] }));

    await expect(mint(asUser(SHAREE, ['g1']), db, [Permission.update])).rejects.toThrow(BadRequestError);
  });
});

/**
 * Usernames are self-set and unvalidated, so an account may hold a username that is another
 * person's email address. An email-shaped recipient must resolve against the email field only,
 * or a share addressed to that person lands in the impostor's account instead.
 */
describe('sharingService - createInvite (email-shaped recipients)', () => {
  const FILE_ID = 'file-resolve';
  const OWNER = 'owner-resolve';

  let db: any;

  beforeEach(() => {
    db = {
      invites: { create: vi.fn(async (build: unknown) => ({ id: 'invite-resolve', ...(build as object) })) },
      users: { findAllByEmailsOrUsernames: vi.fn(async () => []), findByIds: vi.fn(async () => []) },
      fabFiles: {
        shareable: { findShareAccessById: vi.fn(async () => ({ id: FILE_ID, fileName: 'doc.pdf', userId: OWNER })) },
      },
    };
  });

  const share = (recipients: string[]) =>
    createInvite(
      { id: OWNER, username: 'u', isAdmin: false } as IUserDocument,
      { id: FILE_ID, type: InviteType.FabFile, permissions: [Permission.read], recipients } as any,
      { db }
    );

  it('does not resolve an email-shaped recipient against a self-set username', async () => {
    // The impostor's username IS the victim's email address; only the victim's real account
    // should ever satisfy 'victim@x.com'.
    db.users.findAllByEmailsOrUsernames = vi.fn(async () => [{ email: 'impostor@x.com', username: 'victim@x.com' }]);

    await expect(share(['victim@x.com'])).rejects.toSatisfy(
      (e: Error) => e instanceof BadRequestError && e.message.includes('victim@x.com')
    );
    expect(db.invites.create).not.toHaveBeenCalled();
  });

  it('still resolves an email-shaped recipient against the real email holder', async () => {
    db.users.findAllByEmailsOrUsernames = vi.fn(async () => [
      { email: 'impostor@x.com', username: 'victim@x.com' },
      { email: 'victim@x.com', username: 'victim' },
    ]);

    const invite = await share(['victim@x.com']);

    expect((invite as any).recipients.pending).toEqual(['victim@x.com']);
  });

  it('still resolves a plain username', async () => {
    db.users.findAllByEmailsOrUsernames = vi.fn(async () => [{ email: 'a@x.com', username: 'alice' }]);

    const invite = await share(['alice']);

    expect((invite as any).recipients.pending).toEqual(['a@x.com']);
  });
});

describe('sharingService - createInvite (organization share link)', () => {
  const OWNER_ID = 'link-owner-1';
  const ORG_ID = 'link-org-1';
  const owner = { id: OWNER_ID, username: 'owner', isAdmin: false } as IUserDocument;
  let organization: Record<string, unknown>;
  const makeDb = () => ({
    invites: {
      create: vi.fn(async (build: unknown) => ({ id: 'link-1', ...(build as object) })),
      findAllByDocumentId: vi.fn(async (): Promise<unknown[]> => []),
    },
    users: { findAllByEmailsOrUsernames: vi.fn(async () => []), findByIds: vi.fn(async () => []) },
    fabFiles: { shareable: { findShareAccessById: vi.fn() } },
    sessions: { shareable: { findShareAccessById: vi.fn() } },
    projects: { shareable: { findShareAccessById: vi.fn() } },
    organizations: { findById: vi.fn(async () => organization) },
    groups: { findById: vi.fn() },
  });
  let db: ReturnType<typeof makeDb>;
  type Adapters = Parameters<typeof createInvite>[2];
  const adapters = () => ({ db: db as unknown as Adapters['db'] });

  beforeEach(() => {
    organization = { id: ORG_ID, name: 'Acme', userId: OWNER_ID, adminUserIds: [], users: [], seats: 5 };
    db = makeDb();
  });

  const mint = (overrides: Record<string, unknown> = {}) =>
    createInvite(
      owner,
      {
        id: ORG_ID,
        type: InviteType.Organization,
        permissions: [Permission.read],
        link: true,
        ...overrides,
      } as Parameters<typeof createInvite>[1],
      adapters()
    );

  it('mints a recipientless link flagged link-only, sized to the seats left after named invites', async () => {
    db.invites.findAllByDocumentId.mockResolvedValue([
      { type: InviteType.Organization, remaining: 1, recipients: { pending: ['p@x.com'] } },
    ]);
    const invite = await mint();
    expect(invite.isLinkOnly).toBe(true);
    expect(invite.recipients?.pending).toEqual([]);
    // seats 5 - owner 1 - pending 1
    expect(invite.remaining).toBe(3);
    expect(invite.allowedDomains).toBeUndefined();
  });

  it('takes an explicit cap and normalizes allowed domains', async () => {
    const invite = await mint({ available: 2, allowedDomains: ['Example.com', 'example.com', ' corp.io '] });
    expect(invite.remaining).toBe(2);
    expect(invite.allowedDomains).toEqual(['example.com', 'corp.io']);
  });

  it('refuses a link when no seat is left', async () => {
    organization.seats = 1;
    await expect(mint()).rejects.toThrow('Organization is full');
    expect(db.invites.create).not.toHaveBeenCalled();
  });

  it.each([
    ['a zero cap', { available: 0 }],
    ['a fractional cap', { available: 1.5 }],
    ['a malformed domain', { allowedDomains: ['not a host'] }],
    ['a bare label', { allowedDomains: ['localhost'] }],
    ['too many domains', { allowedDomains: Array.from({ length: 11 }, (_, i) => `d${i}.com`) }],
  ])('rejects %s at validation', async (_label, overrides) => {
    await expect(mint(overrides)).rejects.toThrow(UnprocessableEntityError);
    expect(db.invites.create).not.toHaveBeenCalled();
  });

  it('rejects a link that names recipients', async () => {
    await expect(mint({ recipients: ['a@x.com'] })).rejects.toThrow(BadRequestError);
    expect(db.invites.create).not.toHaveBeenCalled();
  });

  it('rejects link options on other invite types', async () => {
    await expect(mint({ type: InviteType.Project, id: 'p1' })).rejects.toThrow(BadRequestError);
    await expect(
      createInvite(
        owner,
        {
          id: ORG_ID,
          type: InviteType.Organization,
          permissions: [Permission.read],
          recipients: ['a@x.com'],
          allowedDomains: ['example.com'],
        },
        adapters()
      )
    ).rejects.toThrow('Allowed domains apply only to share links');
  });

  it('still applies the manager gate and role validation to a link', async () => {
    const outsider = { id: 'stranger', username: 's', isAdmin: false } as IUserDocument;
    await expect(
      createInvite(
        outsider,
        { id: ORG_ID, type: InviteType.Organization, permissions: [Permission.read], link: true },
        adapters()
      )
    ).rejects.toThrow(BadRequestError);
    await expect(mint({ permissions: [Permission.delete] })).rejects.toThrow('Invalid role for organization invite');
  });
});
