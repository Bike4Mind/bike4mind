import {
  canPublishAsOrganization,
  hasOrgPermission,
  isFullAdmin,
  organizationMemberRole,
  type OfficialPublishingSubject,
  type OrgRoleSubject,
  type PublishedAs,
  type PublishScopeTier,
} from '@bike4mind/common';

/** The artifact slice an ownership decision needs. */
export interface ControlledPublication {
  ownerId: string;
  tier: PublishScopeTier;
  scopeId: string;
  /** A required key, so a caller whose projection leaves it out fails to compile instead of reading as personal. */
  publishedAs: PublishedAs | null | undefined;
}

/** What the manage rule needs on top of ownership. */
export interface ManagedPublication extends ControlledPublication {
  /** A required key, like `publishedAs`: a caller whose projection leaves it out fails to compile. */
  ownerOnly: boolean | null | undefined;
}

export const isOfficialPost = (artifact: Pick<ControlledPublication, 'publishedAs'>): boolean =>
  artifact.publishedAs === 'organization';

export interface PublicationActor {
  id: string;
  isAdmin?: boolean | null;
}

const OBJECT_ID = /^[a-f\d]{24}$/i;

interface OrgRosterLean {
  userId?: unknown;
  users?: Array<{ userId?: unknown }> | null;
  adminUserIds?: unknown[] | null;
  billingManagerUserIds?: unknown[] | null;
  publisherUserIds?: unknown[] | null;
  officialPublishing?: { enabled?: boolean | null } | null;
  personal?: boolean | null;
  deletedAt?: Date | null;
}

const ROSTER_FIELDS =
  'userId users.userId adminUserIds billingManagerUserIds publisherUserIds officialPublishing personal deletedAt';

type OrgRoster = OrgRoleSubject & OfficialPublishingSubject;

const toOrgRoster = (org: OrgRosterLean): OrgRoster => ({
  userId: String(org.userId ?? ''),
  users: (org.users ?? []).map(member => ({ userId: String(member.userId ?? '') })),
  adminUserIds: (org.adminUserIds ?? []).map(String),
  billingManagerUserIds: (org.billingManagerUserIds ?? []).map(String),
  publisherUserIds: (org.publisherUserIds ?? []).map(String),
  officialPublishing: org.officialPublishing,
  personal: org.personal,
  deletedAt: org.deletedAt,
});

async function loadOrgRoster(orgId: string): Promise<OrgRoster | null> {
  if (!OBJECT_ID.test(orgId)) return null;
  const { Organization } = await import('@bike4mind/database');
  const org = await Organization.findById(orgId).select(ROSTER_FIELDS).lean<OrgRosterLean | null>();
  return org ? toOrgRoster(org) : null;
}

/** May this user publish as the organization right now? Platform admins get no arm (canPublishAsOrganization). */
export async function mayPublishAsOrganization(organizationId: string, userId: string): Promise<boolean> {
  const org = await loadOrgRoster(organizationId);
  return !!org && canPublishAsOrganization(org, userId);
}

/** Whether the user is a member (owner, admin, billing manager or member) of the organization. */
export async function isOrganizationMember(orgId: string, userId: string): Promise<boolean> {
  const org = await loadOrgRoster(orgId);
  return !!org && organizationMemberRole(org, userId) !== null;
}

/**
 * The owner holds a publication while it is theirs to hold: always for user and project tiers, and
 * for the organization tier only while they are still a member of that org. A departure does not
 * rewrite `ownerId` (see organizationService.purgeOrgMembershipArtifacts), so this is the check that
 * ends an ex-member's control of the pages they published into the org.
 *
 * An official post belongs to the org, so its author holds it only while they may publish as the org.
 */
export async function ownerHoldsPublication(artifact: ControlledPublication, userId: string): Promise<boolean> {
  if (artifact.ownerId !== userId) return false;
  if (artifact.tier !== 'organization') return true;
  const org = await loadOrgRoster(artifact.scopeId);
  if (!org) return false;
  return isOfficialPost(artifact)
    ? canPublishAsOrganization(org, userId)
    : organizationMemberRole(org, userId) !== null;
}

/**
 * Query clause limiting an owner-scoped PublishedArtifact lookup to the pages the owner still holds:
 * the query-side form of ownerHoldsPublication. Pair it with `ownerId`. A soft-deleted org is absent
 * from the find (softDeletePlugin), so its pages drop out too.
 */
export async function heldPublicationsFilter(userId: string): Promise<Record<string, unknown>> {
  const { Organization } = await import('@bike4mind/database');
  const orgs = await Organization.find({ $or: [{ userId }, { 'users.userId': userId }] })
    .select(`_id ${ROSTER_FIELDS}`)
    .lean<Array<OrgRosterLean & { _id: unknown }>>();
  const publishable = orgs.filter(org => canPublishAsOrganization(toOrgRoster(org), userId));
  return {
    $or: [
      { tier: { $ne: 'organization' } },
      { publishedAs: { $ne: 'organization' }, scopeId: { $in: orgs.map(org => String(org._id)) } },
      { publishedAs: 'organization', scopeId: { $in: publishable.map(org => String(org._id)) } },
    ],
  };
}

/**
 * The owner's own live pages: not deleted, still held, and not official posts, which are the organization's.
 * Shared by the by-source lookups (listPublishedPages), the artifact library's live state (artifactListReaders)
 * and unpublishArtifactPages, so they agree on what "live" means and Unpublish takes down all of it.
 */
export async function ownerLivePublicationsFilter(userId: string): Promise<Record<string, unknown>> {
  return {
    ownerId: userId,
    deletedAt: null,
    publishedAs: { $ne: 'organization' },
    ...(await heldPublicationsFilter(userId)),
  };
}

/**
 * May this actor manage (edit, revise, restore, delete, share, republish) the publication? A platform
 * admin, the owner while they hold it, or, on the organization tier, anyone the org grants
 * `manageContent`, so the org can reclaim a page whose owner has left. An official post is managed only by
 * those who may publish as the org: neither authorship nor `manageContent` is enough. An owner-only page is
 * managed only by the owner who holds it.
 *
 * Full admin only, on purpose: no delegated admin permission covers managing someone's published
 * pages, so this keeps the owner-or-admin rule the publish routes had (adminRawIsAdminGate.test.ts).
 */
export async function mayManagePublication(artifact: ManagedPublication, user: PublicationActor): Promise<boolean> {
  if (artifact.ownerOnly) return ownerHoldsPublication(artifact, String(user.id));
  return holdsManageRight(artifact, user);
}

/** The manage rule before the owner-only marker is applied. */
async function holdsManageRight(artifact: ControlledPublication, user: PublicationActor): Promise<boolean> {
  if (isFullAdmin(user)) return true;
  const userId = String(user.id);
  if (artifact.tier !== 'organization') return artifact.ownerId === userId;
  const org = await loadOrgRoster(artifact.scopeId);
  if (!org) return false;
  if (isOfficialPost(artifact)) return canPublishAsOrganization(org, userId);
  if (artifact.ownerId === userId && organizationMemberRole(org, userId) !== null) return true;
  return hasOrgPermission({ id: userId }, org, 'manageContent');
}

/**
 * May this actor take the publication down? The manage rule (owner-only pages included, so moderation can
 * still remove them), plus, for an official post, anyone the org grants
 * `manageContent`: the org's owner and managers can always pull a post made in its name, even with official
 * publishing switched off.
 */
export async function mayUnpublishPublication(
  artifact: ControlledPublication,
  user: PublicationActor
): Promise<boolean> {
  if (await holdsManageRight(artifact, user)) return true;
  if (!isOfficialPost(artifact)) return false;
  const org = await loadOrgRoster(artifact.scopeId);
  return !!org && hasOrgPermission({ id: String(user.id) }, org, 'manageContent');
}
