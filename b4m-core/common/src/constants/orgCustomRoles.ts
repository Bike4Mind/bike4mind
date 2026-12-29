import { z } from 'zod';
import {
  customRolePermissions,
  listedOrgRoleHolderIds,
  ORG_PERMISSIONS,
  ORG_ROLES,
  orgCustomRoleHolderIds,
  organizationMemberRole,
  type BuiltInOrgRole,
  type OrgCustomRoleSubject,
  type OrgPermission,
  type OrgRoleSubject,
} from './orgRoles';

/** A team's own role: data, unlike the built-ins, but picked from the same fixed ORG_PERMISSIONS. */
export type OrgCustomRole = {
  id: string;
  name: string;
  description: string;
  permissions: OrgPermission[];
  /** One role per person: an id here is on no other role's list. Counts only with a `users[]` row. */
  memberUserIds: string[];
};

export const ORG_CUSTOM_ROLE_LIMIT = 20;
export const ORG_CUSTOM_ROLE_NAME_MAX = 60;
export const ORG_CUSTOM_ROLE_DESCRIPTION_MAX = 500;

/** Display names of the built-in roles, which no custom role may take. Keep in sync with `organization.roles` in en.json. */
export const BUILT_IN_ORG_ROLE_NAMES: Readonly<Record<BuiltInOrgRole, string>> = {
  owner: 'Owner',
  coOwner: 'Co-owner',
  manager: 'Manager',
  billingManager: 'Billing manager',
  member: 'Member',
};

export const orgCustomRoleInputSchema = z.object({
  name: z.string().trim().min(1).max(ORG_CUSTOM_ROLE_NAME_MAX),
  description: z.string().trim().max(ORG_CUSTOM_ROLE_DESCRIPTION_MAX).optional(),
  permissions: z.array(z.enum(ORG_PERMISSIONS)).min(1).max(ORG_PERMISSIONS.length),
});

export type OrgCustomRoleInput = z.infer<typeof orgCustomRoleInputSchema>;

/** Two names are the same when they differ only by case, spacing or Unicode form. */
const roleNameKey = (name: string): string => name.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();

// The keys too: an audit entry records a built-in role by its key and a custom one by its name.
const RESERVED_ROLE_NAME_KEYS: ReadonlySet<string> = new Set(
  Object.entries(BUILT_IN_ORG_ROLE_NAMES).flat().map(roleNameKey)
);

/** Is `name` already a built-in role's, or another custom role's? `exceptRoleId` is the role being renamed. */
export const isOrgRoleNameTaken = (
  customRoles: readonly Pick<OrgCustomRoleSubject, 'id' | 'name'>[] | null | undefined,
  name: string,
  exceptRoleId?: string
): boolean => {
  const key = roleNameKey(name);
  return (
    RESERVED_ROLE_NAME_KEYS.has(key) ||
    (customRoles ?? []).some(role => role.id !== exceptRoleId && roleNameKey(role.name) === key)
  );
};

/** The custom roles with `userIds` taken off every holder list, for writers that replace the whole array. */
export const withoutOrgCustomRoleHolders = (
  customRoles: readonly OrgCustomRole[] | null | undefined,
  userIds: readonly string[]
): OrgCustomRole[] => {
  const removed = new Set(userIds);
  return (customRoles ?? []).map(({ id, name, description, permissions, memberUserIds }) => ({
    id,
    name,
    description,
    permissions,
    memberUserIds: (memberUserIds ?? []).filter(userId => !removed.has(String(userId))),
  }));
};

/** What the Roles page shows: how many people hold each built-in role, and the custom roles with their counts. */
export type OrgRolesView = {
  builtInCounts: Record<BuiltInOrgRole, number>;
  customRoles: (Omit<OrgCustomRole, 'memberUserIds'> & { memberCount: number })[];
};

export const orgRolesView = (
  org: Omit<OrgRoleSubject, 'customRoles'> & { customRoles?: readonly OrgCustomRole[] | null }
): OrgRolesView => {
  const builtInCounts = Object.fromEntries(ORG_ROLES.map(role => [role, 0])) as Record<BuiltInOrgRole, number>;
  const plainMemberIds = new Set((org.users ?? []).map(row => row.userId));
  plainMemberIds.delete(org.userId);
  builtInCounts.owner = 1;
  for (const userId of listedOrgRoleHolderIds(org)) {
    if (!plainMemberIds.delete(userId)) continue;
    const role = organizationMemberRole(org, userId);
    if (role !== null && role !== 'custom') builtInCounts[role] += 1;
  }
  builtInCounts.member = plainMemberIds.size;
  return {
    builtInCounts,
    customRoles: (org.customRoles ?? []).map(role => ({
      id: role.id,
      name: role.name,
      description: role.description ?? '',
      permissions: customRolePermissions(role),
      memberCount: orgCustomRoleHolderIds(org, role.id).length,
    })),
  };
};
