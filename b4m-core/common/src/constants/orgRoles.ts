import { hasAdminPermission, type AdminIdentity } from '../adminPermissions';

/**
 * Organization ("Team") roles and the permissions each one grants - the single answer to "may this
 * person administer this part of the team?". Server gates (`verifyOrgPermission`,
 * packages/server-utils/src/utils/orgAccess.ts), the organization services and the client's tab and
 * control gates (apps/client/app/routes/organizations/orgTabAccess.ts) all ask `hasOrgPermission`;
 * outside this file the lists are read directly only by the Mongo queries that cannot call it
 * (OrganizationModel.ts, and the CASL team rules in packages/server-utils/src/auth/ability.ts).
 *
 * Storage, one list per assignable role:
 * - Owner: `org.userId`, the billing owner. Changed only by the ownership transfer.
 * - Co-owner: `coOwnerUserIds`.
 * - Manager: `adminUserIds`.
 * - Billing manager: `billingManagerUserIds`.
 * - Custom roles: `customRoles[].memberUserIds`; the permissions are the ones stored on the role.
 * - Member: anyone else with a `users[]` row.
 * A role-list entry counts only while the user still holds a `users[]` row, so a removal that misses
 * a list leaves no authority behind. Resolution takes the first match in the order above, so a user
 * on several lists reads as the first.
 */

/** Every org-administration capability. Add one only together with the routes it gates. */
export const ORG_PERMISSIONS = [
  /**
   * Invite and remove members, manage groups, and see the roster's activity.
   * Direct add via organizations/[id]/members POST or addUser.ts intentionally requires a full
   * admin or an `orgs:manage` delegate, even for owners and managers; they use accepted invitations instead.
   * The internal organizationService.addMember gate remains manageMembers.
   */
  'manageMembers',
  /**
   * Change who holds a role, invite with the Admin role, and choose publishers. Changing a Co-owner stays
   * with the owner (canAssignOrgRole, organization.ts).
   */
  'manageRoles',
  /** Subscribe, change seats, open the billing portal, attach the Stripe customer. */
  'manageBilling',
  /** The team's credit spend, ledger and per-session usage. */
  'viewUsage',
  /** Team-wide policy: the custom MCP connector policy, member credit budgets, data retention and team branding. */
  'managePolicies',
  /** Team-wide integration wiring and its secrets: Slack, the team GitHub connection, webhooks. */
  'manageIntegrations',
  /** Team API keys, including revoking the team-billed keys members hold. */
  'manageKeys',
  /**
   * Team-scoped content: data lake sources, team skills, work items, storage and feedback analysis.
   * Work-item POST with organizationId and PATCH supplying organizationId intentionally require
   * manageContent (owner/manager or platform admin), not ordinary membership. Work items remain
   * caller-owned: reads, PATCH without organizationId and DELETE use the caller's userId scope.
   * See apps/client/pages/api/work-items/{index.ts,[id]/index.ts}.
   */
  'manageContent',
  /** The team's audit trail and its CSV export. */
  'viewAudit',
  /** Request and download a copy of the team's data. */
  'exportData',
] as const;

export type OrgPermission = (typeof ORG_PERMISSIONS)[number];

export const ORG_ROLES = ['owner', 'coOwner', 'manager', 'billingManager', 'member'] as const;

export type BuiltInOrgRole = (typeof ORG_ROLES)[number];

/** `'custom'` stands for whichever of the team's own roles the person holds; orgCustomRoleOf names it. */
export type OrganizationMemberRole = BuiltInOrgRole | 'custom';

/** The roles a team can hand out, most authority first; Owner moves only through the ownership transfer. */
export const ASSIGNABLE_ORG_ROLES = [
  'coOwner',
  'manager',
  'billingManager',
  'member',
] as const satisfies readonly BuiltInOrgRole[];

export type AssignableOrgRole = (typeof ASSIGNABLE_ORG_ROLES)[number];

/**
 * The built-in role table. Co-owner holds every permission; what stays with the owner alone (transfer,
 * deleting the team, changing a Co-owner) is not a permission, see isOrgOwnerOrPlatformAdmin. Usage
 * and ledger reads (`viewUsage`) are open to managers too; spending (`manageBilling`) is not.
 */
export const ORG_ROLE_PERMISSIONS: Readonly<Record<BuiltInOrgRole, readonly OrgPermission[]>> = {
  owner: ORG_PERMISSIONS,
  coOwner: ORG_PERMISSIONS,
  manager: ['manageMembers', 'viewUsage', 'managePolicies', 'manageKeys', 'manageContent', 'viewAudit'],
  billingManager: ['manageBilling', 'viewUsage'],
  member: [],
};

/**
 * The custom-role slice a role decision needs. `permissions` is what is stored, so it may name one this
 * version does not know (customRolePermissions drops those). Both lists are absent on the copy sent to a
 * viewer who may not read them (toSafeOrganization).
 */
export type OrgCustomRoleSubject = {
  id: string;
  name: string;
  permissions?: readonly string[] | null;
  memberUserIds?: readonly string[] | null;
};

/** The organization slice a role decision needs. */
export type OrgRoleSubject = {
  userId: string;
  coOwnerUserIds?: readonly string[] | null;
  adminUserIds?: readonly string[] | null;
  billingManagerUserIds?: readonly string[] | null;
  customRoles?: readonly OrgCustomRoleSubject[] | null;
  users?: ReadonlyArray<{ userId: string }> | null;
};

/**
 * The actor slice a permission decision needs - resolved from auth, never from a request body. The admin
 * grants are optional: an actor passed without them simply gets no platform roster authority.
 */
export type OrgPermissionActor = { id: string } & Pick<
  AdminIdentity,
  'isAdmin' | 'adminPermissions' | 'roleAdminPermissions'
>;

/** Where each built-in role that is stored as a list of user ids keeps it, in resolution order. */
export const ORG_ROLE_LIST_FIELDS = {
  coOwner: 'coOwnerUserIds',
  manager: 'adminUserIds',
  billingManager: 'billingManagerUserIds',
} as const satisfies Partial<Record<BuiltInOrgRole, keyof OrgRoleSubject>>;

type BuiltInListedOrgRole = keyof typeof ORG_ROLE_LIST_FIELDS;
type ListedOrgRole = BuiltInListedOrgRole | 'custom';

/** The permissions a custom role grants; a stored id this version does not know grants nothing. */
export const customRolePermissions = (role: Pick<OrgCustomRoleSubject, 'permissions'>): OrgPermission[] =>
  ORG_PERMISSIONS.filter(permission => (role.permissions ?? []).includes(permission));

/** The custom role listing `userId`, whether or not they still hold a `users[]` row (see listedOrgRole). */
const listedCustomRole = <R extends OrgCustomRoleSubject>(
  org: { customRoles?: readonly R[] | null },
  userId: string
): R | null => (org.customRoles ?? []).find(role => (role.memberUserIds ?? []).includes(userId)) ?? null;

/**
 * The role whose list names `userId`, whether or not they still hold a `users[]` row. Confers nothing by
 * itself: it exists for deciding who may touch the entry. Ask organizationMemberRole for authority.
 */
export const listedOrgRole = (org: OrgRoleSubject, userId: string): ListedOrgRole | null =>
  (Object.keys(ORG_ROLE_LIST_FIELDS) as BuiltInListedOrgRole[]).find(role =>
    (org[ORG_ROLE_LIST_FIELDS[role]] ?? []).includes(userId)
  ) ?? (listedCustomRole(org, userId) ? 'custom' : null);

/** What the role listing `userId` grants, current or not. Like listedOrgRole, not an authority check. */
export const listedOrgRolePermissions = (org: OrgRoleSubject, userId: string): readonly OrgPermission[] => {
  const listed = listedOrgRole(org, userId);
  if (listed === null) return [];
  if (listed !== 'custom') return ORG_ROLE_PERMISSIONS[listed];
  return customRolePermissions(listedCustomRole(org, userId) ?? {});
};

/** Every user id on a role list, current or not, without the owner or duplicates. */
export const listedOrgRoleHolderIds = (org: Omit<OrgRoleSubject, 'users'>): string[] => [
  ...new Set([
    ...Object.values(ORG_ROLE_LIST_FIELDS).flatMap(field => org[field] ?? []),
    ...(org.customRoles ?? []).flatMap(role => role.memberUserIds ?? []),
  ]),
];

/** The user's role in the org, or null when they are neither its owner nor on its roster. */
export const organizationMemberRole = (org: OrgRoleSubject, userId: string): OrganizationMemberRole | null => {
  if (org.userId === userId) return 'owner';
  if (!(org.users ?? []).some(member => member.userId === userId)) return null;
  return listedOrgRole(org, userId) ?? 'member';
};

/** The custom role `userId` currently holds, or null when they hold a built-in role or are not on the roster. */
export const orgCustomRoleOf = <R extends OrgCustomRoleSubject>(
  org: Omit<OrgRoleSubject, 'customRoles'> & { customRoles?: readonly R[] | null },
  userId: string
): R | null => (organizationMemberRole(org, userId) === 'custom' ? listedCustomRole(org, userId) : null);

/** The people who currently hold a custom role: its entries that still have a `users[]` row. */
export const orgCustomRoleHolderIds = (org: OrgRoleSubject, roleId: string): string[] =>
  ((org.customRoles ?? []).find(role => role.id === roleId)?.memberUserIds ?? []).filter(
    userId => orgCustomRoleOf(org, userId)?.id === roleId
  );

export const orgRoleHasPermission = (role: BuiltInOrgRole, permission: OrgPermission): boolean =>
  ORG_ROLE_PERMISSIONS[role].includes(permission);

/**
 * Does `userId`'s own role grant `permission`? No platform-admin arm: use this only where a platform
 * admin must not act as the team (the audit trail), or where the caller handles admins itself.
 */
export const orgMemberHasPermission = (org: OrgRoleSubject, userId: string, permission: OrgPermission): boolean => {
  const role = organizationMemberRole(org, userId);
  if (role === null) return false;
  if (role === 'custom') return listedOrgRolePermissions(org, userId).includes(permission);
  return orgRoleHasPermission(role, permission);
};

/** The people whose own role grants `permission`, owner first. */
export const orgMemberIdsWithPermission = (org: OrgRoleSubject, permission: OrgPermission): string[] => [
  ...new Set([org.userId, ...listedOrgRoleHolderIds(org)].filter(id => orgMemberHasPermission(org, id, permission))),
];

/**
 * Platform roster authority: a full admin, or a delegated admin holding `orgs:manage`. On every org it stands
 * in for `manageMembers`, and for removing role holders other than a Co-owner (canRevokeOrgMember). It never
 * assigns roles, moves content, or confers billing, keys, integrations, audit or the owner's own acts; the
 * `manageMembers` gates that would otherwise let it ask hasTeamOrgPermission instead.
 */
export const isPlatformRosterAdmin = (actor: OrgPermissionActor): boolean => hasAdminPermission(actor, 'orgs:manage');

/**
 * May this actor exercise `permission` on the org? A platform admin holds every permission; an `orgs:manage`
 * delegate holds `manageMembers` only (isPlatformRosterAdmin).
 */
export const hasOrgPermission = (actor: OrgPermissionActor, org: OrgRoleSubject, permission: OrgPermission): boolean =>
  actor.isAdmin === true ||
  (permission === 'manageMembers' && isPlatformRosterAdmin(actor)) ||
  orgMemberHasPermission(org, actor.id, permission);

/**
 * hasOrgPermission without the `orgs:manage` arm: a full admin or the actor's own team role. For acts a
 * `manageMembers` holder can do that reach past the roster (assigning roles, transferring a member's
 * content, sharing projects into groups, domain claims), so a roster delegate cannot use them to give
 * itself, or another account, more than membership.
 */
export const hasTeamOrgPermission = (
  actor: OrgPermissionActor,
  org: OrgRoleSubject,
  permission: OrgPermission
): boolean => actor.isAdmin === true || orgMemberHasPermission(org, actor.id, permission);
