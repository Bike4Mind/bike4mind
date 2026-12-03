import {
  IFabFileDocument,
  IFabFileRepository,
  IGroupDocument,
  IInvite,
  IInviteRepository,
  InviteType,
  IOrganizationDocument,
  IOrganizationRepository,
  IProjectDocument,
  IProjectRepository,
  ISessionDocument,
  ISessionRepository,
  ISpaceDocument,
  ISpaceAuditRepository,
  ISpaceRepository,
  IUserDocument,
  IUserRepository,
  Permission,
  ShareableAccessShape,
  grantablePermissions,
  generateInviteToken,
  isOrgMember,
  isOrgOwnerOrPlatformAdmin,
  isSpaceManager,
  isSpaceMember,
  ORG_INVITE_ROLES,
  roleForPermissions,
  MAX_ORG_LINK_AVAILABLE,
  MAX_INVITE_ALLOWED_DOMAINS,
  INVITE_HOSTNAME_PATTERN as HOSTNAME_PATTERN,
  BadRequestError,
  ForbiddenError,
  NotFoundError,
  secureParameters,
  assertSessionNotTemporary,
} from '@bike4mind/common';
import { pendingOrgInviteRecipients, pendingSpaceInviteRecipients } from './orgSeatReservations';
import { z } from 'zod';
import { assertCanManageOrgGroups } from '../organizationService/groupMembership';
import { assertContentInvitePolicy } from './organizationPolicy';

const defaultExpiration = () => new Date(new Date().getFullYear() + 100, new Date().getMonth(), new Date().getDate());
export const DEFAULT_AVAILABLE = 1;
export {
  MAX_ORG_LINK_AVAILABLE,
  MAX_INVITE_ALLOWED_DOMAINS,
  INVITE_HOSTNAME_PATTERN as HOSTNAME_PATTERN,
} from '@bike4mind/common';

const createInviteSchema = z.object({
  id: z.string(),
  type: z.enum(InviteType),
  permissions: z.array(z.enum(Permission)),
  recipients: z.string().array().optional(),
  description: z.string().optional(),
  expiresAt: z.date().prefault(defaultExpiration()),
  // No prefault here: the default depends on recipients.length (below), which this schema
  // cannot see. The organization invite-links route sets it to cap a share link's joins.
  available: z.number().int().min(1).optional(),
  // An Organization or Space share link: names nobody, joins whoever holds its token (see accept.ts).
  link: z.boolean().optional(),
  allowedDomains: z
    .array(z.string().trim().toLowerCase().max(253).regex(HOSTNAME_PATTERN, 'Invalid domain'))
    .max(MAX_INVITE_ALLOWED_DOMAINS)
    .optional(),
});

interface CreateInviteAdapters {
  db: {
    // TODO: Use Invite model create type def
    invites: IInviteRepository;
    users: Pick<IUserRepository, 'findAllByEmailsOrUsernames' | 'findById' | 'findByIds'>;
    fabFiles: Pick<IFabFileRepository, 'shareable'>;
    sessions: Pick<ISessionRepository, 'shareable'>;
    projects: Pick<IProjectRepository, 'shareable'>;
    // TODO: Use Organization model create type def
    organizations: IOrganizationRepository;
    spaces: Pick<ISpaceRepository, 'findLiveById'>;
    spaceAudit: Pick<ISpaceAuditRepository, 'record'>;
    // TODO: Use Group model create type def
    groups: {
      findById: (id: string) => Promise<IGroupDocument | null>;
    };
  };
}

export const createInvite = async (
  user: IUserDocument,
  // Accept the schema INPUT type: secureParameters re-parses and applies .prefault() internally,
  // so the caller need not supply expiresAt (the output type would require it as Date).
  parameters: z.input<typeof createInviteSchema>,
  { db }: CreateInviteAdapters
) => {
  const { id, type, available, recipients, link, allowedDomains, ...rest } = secureParameters(
    parameters,
    createInviteSchema
  );
  const isOrgLink = link === true && type === InviteType.Organization;
  const isLinkInvite = link === true && (type === InviteType.Organization || type === InviteType.Space);
  if (link && !isLinkInvite) throw new BadRequestError('Share links are only for organizations and spaces');
  if (allowedDomains?.length && !isLinkInvite) {
    throw new BadRequestError('Allowed domains apply only to share links');
  }
  if (isLinkInvite && recipients?.length) throw new BadRequestError('A share link cannot name recipients');

  // When no expiration date is given, default to 100 years from now.

  // May throw if a field is missing:

  let doc:
    | IFabFileDocument
    | ISessionDocument
    | IOrganizationDocument
    | IGroupDocument
    | IProjectDocument
    | ISpaceDocument
    | null = null;
  let name: string | undefined = '';
  let organizationForInvite: IOrganizationDocument | null = null;
  let pendingOrganizationRecipients: string[] = [];

  switch (type) {
    case InviteType.FabFile:
      doc = await db.fabFiles.shareable.findShareAccessById(user, id);
      name = (doc as IFabFileDocument)?.fileName;
      break;
    case InviteType.Session:
      doc = await db.sessions.shareable.findShareAccessById(user, id);
      assertSessionNotTemporary(doc as ISessionDocument | null, 'share');
      name = doc?.name;
      break;
    case InviteType.Organization: {
      const organizationInvite = await inviteToOrg(user, { id, recipients: isOrgLink ? [] : recipients }, db);
      organizationForInvite = organizationInvite.organization;
      doc = organizationForInvite;
      pendingOrganizationRecipients = organizationInvite.pendingRecipients;
      name = doc?.name;
      // The invite's permissions become the member's users[] row on accept, so only a known role
      // may be minted, and the manager-making admin role stays with the owner tier.
      const role = roleForPermissions(rest.permissions);
      if (!role) throw new BadRequestError('Invalid role for organization invite');
      if (role === 'admin' && !isOrgOwnerOrPlatformAdmin(user, organizationForInvite)) {
        throw new ForbiddenError('Only the organization owner can invite an admin');
      }
      rest.permissions = [...ORG_INVITE_ROLES[role]];
      break;
    }
    case InviteType.Group: {
      if (!rest.permissions) throw new BadRequestError('Invalid invite group request');
      const group = await db.groups.findById(id);
      if (!group) throw new BadRequestError('Document not found');
      // A group with no organizationId (pre-org-groups data) fails closed, matching the
      // authorizeByInviteType arm.
      const organization = group.organizationId ? await db.organizations.findById(group.organizationId) : null;
      if (!organization) throw new BadRequestError('Document not found');
      // Minting a group invite is a grant of group membership, so it takes the same authority as
      // the members route (organizationService/groupMembership.ts assertCanManageOrgGroups), and
      // is asserted before `name` is read so the group's name never reaches a caller without it.
      // Callers with no role in the organization collapse to the same generic error as a missing
      // group: a 403 must not confirm that a group id exists to someone who cannot already see it.
      // Mirrors authorizeAndValidate, which returns 'Group not found' for a wrong-org group for
      // exactly this reason. A member who merely lacks group-management authority still gets 403.
      // See sharingService/accept.ts for the redemption path.
      if (!isOrgMember(user, organization)) throw new BadRequestError('Document not found');
      assertCanManageOrgGroups(user, organization);
      doc = group;
      name = group.name;
      break;
    }
    case InviteType.Project:
      if (!rest.permissions.length) throw new BadRequestError('Invalid invite group request');
      // Scoped to the caller's share access (owner, users[].share, or groups[].share), matching
      // the FabFile arm above. A caller with no share access gets the same generic "Document not
      // found" as a nonexistent project, since findShareAccessById returns null for both.
      doc = await db.projects.shareable.findShareAccessById(user, id);
      if (!doc) throw new NotFoundError('Project not found');
      name = doc.name;
      break;
    case InviteType.Space: {
      const space = await inviteToSpace(user, { id }, db);
      doc = space;
      name = space.name;
      // A Space invite only ever grants plain membership; the caller's permissions are ignored.
      rest.permissions = [...ORG_INVITE_ROLES.viewer];
      break;
    }
    default:
      break;
  }
  if (!doc) throw new BadRequestError('Document not found');
  if (!name) throw new NotFoundError('no name');

  // An invite must never carry a permission its minter does not hold, or a sharee with `share`
  // could mint themselves `update`/`delete` and redeem the link. Scoped to the three shareable
  // types: Organization and Group invites are membership grants gated by their own authority
  // checks above, and their `users[]` means seats, not permission entries. The owner holds
  // everything, so this is a no-op on the common path.
  if (type === InviteType.FabFile || type === InviteType.Session || type === InviteType.Project) {
    const held = grantablePermissions(doc as ShareableAccessShape, user.id, user.groups ?? []);
    const overreach = rest.permissions.filter(permission => !held.has(permission));
    if (overreach.length) {
      throw new BadRequestError(`Cannot grant permissions you do not hold: ${overreach.join(', ')}`);
    }
  }

  const recipientsArray = (recipients ?? []).map(r => r.trim());
  const users = await db.users.findAllByEmailsOrUsernames(recipientsArray, recipientsArray);
  const isLinkOnlyInvite = recipients?.length === 0;
  // Persisted so the view and accept gates can tell "names nobody by design" from "named somebody
  // who did not resolve". `recipients` omitted entirely names nobody just as `[]` does, which is
  // why this is not simply isLinkOnlyInvite (that one sizes `available` and is left as it was).
  // Type-aware so it agrees with `isLinkOnlyInvite`'s legacy inference in @bike4mind/common: only
  // FabFile and Session are shareable by link, plus an Organization invite minted with `link: true`.
  // A recipientless invite of any other kind is a mistake, not a share link, and is refused below -
  // this keeps the flag fail-closed regardless.
  const namesNobody =
    recipientsArray.length === 0 && (type === InviteType.FabFile || type === InviteType.Session || isLinkInvite);

  // Every other type always names people, so a recipientless invite there is a mistake, and one
  // that persists: it stores isLinkOnly false with an empty `pending`, which both the view gate and
  // the accept gate then refuse, leaving a row nobody can ever redeem. Refused at mint instead.
  // Expressed against `namesNobody` rather than a second type list so the flag and the refusal
  // cannot drift apart. InviteType.Tool has no arm in the switch above and dies on 'Document not
  // found' long before this.
  if (recipientsArray.length === 0 && !namesNobody) {
    throw new BadRequestError('Recipients are required for this invite type');
  }

  // By-Users sharing (FabFile/Session) sends real emails/usernames and must not silently
  // create a share nobody can see. Organization/Project invites send raw user ids through
  // this same recipients array (Organization resolves them separately via inviteToOrg above);
  // Group invites send emails/usernames but take their authority from assertCanManageOrgGroups,
  // with the join itself happening on accept - see accept.ts. None of that is this check's
  // concern, so it stays scoped to FabFile/Session only.
  let pending: string[];
  let namedUsers: Array<Pick<IUserDocument, 'id' | 'email'>> = [];
  if ((type === InviteType.FabFile || type === InviteType.Session) && recipientsArray.length > 0) {
    // Per-recipient, not a shared matched-set: (1) a username match with no email is not
    // actually shareable (accept.ts's recipients.pending/accepted are keyed on email, and
    // acceptInvite rejects an emailless accepter outright), so it must count as unresolved
    // rather than silently vanishing from `pending`; (2) findAllByEmailsOrUsernames is now
    // case-insensitive, and this schema's uniqueness is case-SENSITIVE (username_1, email_1),
    // so two real accounts differing only by case can both match one input string - that must
    // fail loudly, not silently grant access to whichever one happened to match.
    const resolvable = users.filter((u): u is IUserDocument & { email: string } => Boolean(u.email));
    const resolved = recipientsArray.map(recipient => {
      const lower = recipient.toLowerCase();
      // A string containing '@' is an email address and resolves against the email field only.
      // Usernames are self-set and unvalidated, so matching them against an email-shaped input
      // lets someone claim another person's address and receive shares meant for them.
      const matches = resolvable.filter(u =>
        recipient.includes('@') ? u.email.toLowerCase() === lower : u.username.toLowerCase() === lower
      );
      if (matches.length === 0) throw new BadRequestError(`Could not find a user for: ${recipient}`);
      if (matches.length > 1) throw new BadRequestError(`More than one user matches: ${recipient}`);
      return matches[0].email;
    });
    // Dedupe: two recipient strings (an email and that same person's username) can resolve to
    // the same one user, and pending.length below counts unique resolved users, not raw entries.
    pending = Array.from(new Set(resolved));
  } else if (isLinkInvite) {
    pending = [];
  } else if (type === InviteType.Project || type === InviteType.Organization || type === InviteType.Space) {
    // Project and Organization invites carry raw user ids (the add-members modals send
    // `recipients: [userId]`), which findAllByEmailsOrUsernames cannot resolve - it queries email
    // and username only, never _id. Left unresolved, `pending` stayed empty and every gate keyed
    // on it fell open: the invite read as "names nobody", so any authenticated holder of the id
    // could view it and accept it. Emails/usernames are accepted here too so a caller that sends
    // those instead of ids keeps working.
    const byId = await db.users.findByIds(recipientsArray);
    // Same rule as the FabFile/Session arm: an email-shaped recipient resolves against the email
    // field only, so a self-set username that looks like an address cannot claim the invite.
    const matchedByEmailOrName = users.filter(u =>
      recipientsArray.some(recipient =>
        recipient.includes('@')
          ? u.email?.toLowerCase() === recipient.trim().toLowerCase()
          : u.username?.toLowerCase() === recipient.toLowerCase()
      )
    );
    namedUsers = [...matchedByEmailOrName, ...byId];
    const resolvedEmails = namedUsers.map(u => u.email).filter((email): email is string => Boolean(email));
    // A Project or Organization invite may name someone with no account yet by exact address: they register with
    // that email and find the invite waiting. Stored lowercased; an SSO signup keeps the provider's
    // casing, which is why accept.ts and refuseWholeInvite.ts match pending case-insensitively.
    // Built the same whether or not the address belongs to an account, so the response reveals
    // nothing new (toSharerInviteViews lowercases typed addresses for the same reason).
    const resolvedLower = new Set(resolvedEmails.map(email => email.toLowerCase()));
    const unregistered = recipientsArray
      .map(recipient => recipient.trim().toLowerCase())
      .filter(recipient => z.email().safeParse(recipient).success && !resolvedLower.has(recipient));
    pending = Array.from(new Set([...resolvedEmails, ...unregistered]));
    // An invite naming only unresolvable recipients can never be viewed or accepted by anyone now
    // that those gates key on `pending`, so fail loudly at mint time instead of persisting a row
    // that silently does nothing.
    if (pending.length === 0) throw new BadRequestError('Could not find a user for any recipient');
  } else {
    pending = users.map(user => user.email).filter((email): email is string => Boolean(email));
    // Same refusal as the arm above, for the same reason - a Group invite naming only unresolvable
    // recipients persists isLinkOnly false against an empty `pending`, which both gates then refuse,
    // so the sharer is told it worked and nobody can ever redeem it. Conditioned on having named
    // somebody: this arm also carries recipientless FabFile/Session share links, where an empty
    // `pending` is the point.
    if (recipientsArray.length > 0 && pending.length === 0) {
      throw new BadRequestError('Could not find a user for any recipient');
    }
  }

  if (
    (type === InviteType.Session || type === InviteType.Project || type === InviteType.FabFile) &&
    (doc as { organizationId?: string }).organizationId
  ) {
    const resolvedUsers = await db.users.findAllByEmailsOrUsernames(pending, []);
    await assertContentInvitePolicy(
      doc as { organizationId?: string },
      pending.map(email => ({
        id: resolvedUsers.find(user => user.email?.toLowerCase() === email.toLowerCase())?.id ?? '',
        email,
        // The invite is addressed to this email; accept re-checks the redeeming account's verification.
        emailVerified: true,
      })),
      db.organizations,
      namesNobody
    );
  }

  if (type === InviteType.Space && !isLinkInvite) {
    const space = doc as ISpaceDocument;
    const memberIds = new Set([space.ownerUserId, ...space.members.map(member => member.userId)]);
    if (namedUsers.some(named => memberIds.has(named.id))) {
      throw new BadRequestError('A recipient is already a member of this Space');
    }
    pending = Array.from(new Set(pending.map(email => email.trim().toLowerCase())));
    const alreadyInvited = new Set(pendingSpaceInviteRecipients(await db.invites.findAllByDocumentId(space.id)));
    if (pending.some(email => alreadyInvited.has(email))) {
      throw new BadRequestError('A recipient already has a pending invitation to this Space');
    }
  }

  let seatsLeft = 0;
  if (organizationForInvite) {
    pending = Array.from(new Set(pending.map(email => email.trim().toLowerCase())));
    const alreadyInvited = new Set(pendingOrganizationRecipients.map(email => email.trim().toLowerCase()));
    if (pending.some(email => alreadyInvited.has(email))) {
      throw new BadRequestError('A recipient already has a pending organization invitation');
    }
    // The owner holds a seat outside users[].
    const totalUsers = organizationForInvite.users.length + 1;
    if (totalUsers + pendingOrganizationRecipients.length + pending.length > organizationForInvite.seats) {
      throw new BadRequestError('Organization is full');
    }
    // A link holds no seat at mint: each join is seat-checked on accept, with named invites reserved.
    if (isOrgLink) {
      seatsLeft = organizationForInvite.seats - totalUsers - pendingOrganizationRecipients.length;
      if (seatsLeft <= 0) throw new BadRequestError('Organization is full');
    }
  }

  // Only an address the inviter typed may be shown back to them; anything resolved from an id or a
  // username is withheld by the sharer-facing invite views. Recorded against `pending` so a typed
  // address that matched nobody is not listed.
  const typedEmails = new Set(recipientsArray.filter(r => r.includes('@')).map(r => r.trim().toLowerCase()));
  const typedRecipients = pending.map(email => email.toLowerCase()).filter(email => typedEmails.has(email));

  // The organization invite-links route sets `available` for a share link. Defaulting it to a flat 1 regardless of
  // recipient count meant a multi-recipient By-Users share minted one invite whose single
  // accept slot only the first recipient could ever claim, while the sharer was told all of
  // them succeeded - so the default has to track how many people this invite is actually for.
  // pending.length (not recipientsArray.length): two recipient strings that resolve to the
  // same person, or an org/project id that resolves to nobody, must not inflate the count.
  const resolvedAvailable = isOrgLink
    ? Math.min(available ?? seatsLeft, MAX_ORG_LINK_AVAILABLE)
    : isLinkInvite
      ? Math.min(available ?? MAX_ORG_LINK_AVAILABLE, MAX_ORG_LINK_AVAILABLE)
      : (available ?? (isLinkOnlyInvite ? 1000 : Math.max(pending.length, DEFAULT_AVAILABLE)));

  const build: Omit<IInvite, 'id'> = {
    // We suggest that it's a FabFile so that permissions is a valid/required field
    type: type as InviteType,
    // The loaded document's id, not the caller's spelling: invite readers match documentId exactly.
    documentId: doc.id,
    remaining: resolvedAvailable,
    ...rest,
    recipients: {
      pending,
      accepted: [],
      refused: [],
    },
    accepted: 0,
    isLinkOnly: namesNobody,
    // The bearer secret the share link carries. Minted for EVERY invite, not just link-only ones:
    // an email invite's id is just as guessable, and issuing one uniformly is what lets
    // resolveRedeemableInvite treat "has a token" as "minted after the cutover" and refuse the
    // legacy id door for it.
    token: generateInviteToken(),
    name,
    // username of the user who is sharing instead of owner of the file
    username: user.username,
    // Who minted the invite. accept.ts re-checks this user's current access on every shareable arm
    // (refusing or capping the grant) and caps a notebook's propagated file grants to what they hold.
    inviterId: user.id,
    typedRecipients,
    ...(isLinkInvite && allowedDomains?.length ? { allowedDomains: Array.from(new Set(allowedDomains)) } : {}),
  };

  const invite = await db.invites.create(build);

  if (type === InviteType.Space) {
    await db.spaceAudit.record({
      spaceId: doc.id,
      actorUserId: user.id,
      action: isLinkInvite ? 'invite_link.created' : 'member.invited',
      targetLinkId: invite.id,
      metadata: isLinkInvite ? { available: resolvedAvailable } : { recipientCount: pending.length },
    });
  }

  return invite;
};

const inviteToOrg = async (
  user: IUserDocument,
  params: { id: string; recipients?: string[] },
  db: CreateInviteAdapters['db']
) => {
  if (!params.recipients) throw new BadRequestError('Invalid invite organization request');

  const organization = await db.organizations.findById(params.id);
  if (!organization) throw new BadRequestError('Organization not found');
  // Disclosure guard then authority gate: isOrgMember collapses non-members into the same error
  // as "org not found" so the org's existence is not confirmed to outsiders. assertCanManageOrgGroups
  // then raises the bar -- billing owner, adminUserIds org admin, or platform admin only -- because
  // minting an org invite spends a seat (same authority as group-invite minting).
  if (!isOrgMember(user, organization)) throw new BadRequestError('Organization not found');
  assertCanManageOrgGroups(user, organization);

  const pendingRecipients = pendingOrgInviteRecipients(await db.invites.findAllByDocumentId(organization.id));

  return { organization, pendingRecipients };
};

const inviteToSpace = async (user: IUserDocument, params: { id: string }, db: CreateInviteAdapters['db']) => {
  const space = await db.spaces.findLiveById(params.id);
  // Same answer for a missing and a forbidden Space, so the id cannot be probed.
  if (!space || !isSpaceMember(user.id, space)) throw new NotFoundError('Document not found');
  if (!isSpaceManager(user.id, space)) throw new ForbiddenError('Only a Space admin can invite');
  return space;
};
