import {
  hasOrgPermission,
  isFullAdmin,
  organizationMemberRole,
  type OrgRoleSubject,
  type PublishScopeTier,
} from '@bike4mind/common';

/** The artifact slice an ownership decision needs. */
export interface ControlledPublication {
  ownerId: string;
  tier: PublishScopeTier;
  scopeId: string;
}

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
}

async function loadOrgRoster(orgId: string): Promise<OrgRoleSubject | null> {
  if (!OBJECT_ID.test(orgId)) return null;
  const { Organization } = await import('@bike4mind/database');
  const org = await Organization.findById(orgId)
    .select('userId users.userId adminUserIds billingManagerUserIds')
    .lean<OrgRosterLean | null>();
  if (!org) return null;
  return {
    userId: String(org.userId ?? ''),
    users: (org.users ?? []).map(member => ({ userId: String(member.userId ?? '') })),
    adminUserIds: (org.adminUserIds ?? []).map(String),
    billingManagerUserIds: (org.billingManagerUserIds ?? []).map(String),
  };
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
 */
export async function ownerHoldsPublication(artifact: ControlledPublication, userId: string): Promise<boolean> {
  if (artifact.ownerId !== userId) return false;
  if (artifact.tier !== 'organization') return true;
  return isOrganizationMember(artifact.scopeId, userId);
}

/**
 * Query clause limiting an owner-scoped PublishedArtifact lookup to the pages the owner still holds:
 * the query-side form of ownerHoldsPublication. Pair it with `ownerId`. A soft-deleted org is absent
 * from the find (softDeletePlugin), so its pages drop out too.
 */
export async function heldPublicationsFilter(userId: string): Promise<Record<string, unknown>> {
  const { Organization } = await import('@bike4mind/database');
  const orgs = await Organization.find({ $or: [{ userId }, { 'users.userId': userId }] })
    .select('_id')
    .lean<Array<{ _id: unknown }>>();
  return { $or: [{ tier: { $ne: 'organization' } }, { scopeId: { $in: orgs.map(org => String(org._id)) } }] };
}

/**
 * The owner's live pages: not deleted and still held. Shared by the Live Artifacts list
 * (listPublishedPages, owner-scoped) and the artifact library's live state (artifactListReaders),
 * so the two agree on what "live" means.
 */
export async function ownerLivePublicationsFilter(userId: string): Promise<Record<string, unknown>> {
  return { ownerId: userId, deletedAt: null, ...(await heldPublicationsFilter(userId)) };
}

/**
 * May this actor manage (edit, revise, restore, delete, share, republish) the publication? A platform
 * admin, the owner while they hold it, or, on the organization tier, anyone the org grants
 * `manageContent`, so the org can reclaim a page whose owner has left.
 *
 * Full admin only, on purpose: no delegated admin permission covers managing someone's published
 * pages, so this keeps the owner-or-admin rule the publish routes had (adminRawIsAdminGate.test.ts).
 */
export async function mayManagePublication(artifact: ControlledPublication, user: PublicationActor): Promise<boolean> {
  if (isFullAdmin(user)) return true;
  const userId = String(user.id);
  if (artifact.tier !== 'organization') return artifact.ownerId === userId;
  const org = await loadOrgRoster(artifact.scopeId);
  if (!org) return false;
  if (artifact.ownerId === userId && organizationMemberRole(org, userId) !== null) return true;
  return hasOrgPermission({ id: userId }, org, 'manageContent');
}
