import {
  ORG_ROLES,
  orgCustomRoleOf,
  organizationMemberRole,
  type BuiltInOrgRole,
  type OrganizationMemberRole,
  type OrgRoleSubject,
} from '@bike4mind/common';
import { MemberCreditUsage } from './memberCreditBudget';

export type MemberRole = OrganizationMemberRole;
/** A built-in role, a custom role's id, or everyone. */
export type RoleFilter = BuiltInOrgRole | 'all' | (string & {});
export type RosterSortKey = 'name' | 'role' | 'usage';
export type SortDirection = 'asc' | 'desc';

/** Built-in roles, most authority first; each is labelled by `organization.roles.<role>` in en.json. */
export const MEMBER_ROLES: readonly BuiltInOrgRole[] = ORG_ROLES;

/** Custom roles sort after the built-in ones and before plain members. */
const roleRank = (role: MemberRole) =>
  role === 'custom' ? MEMBER_ROLES.indexOf('member') - 0.5 : MEMBER_ROLES.indexOf(role);

export const ROSTER_PAGE_SIZE = 50;

export interface RosterMember {
  id: string;
  name: string;
  email?: string | null;
  role: MemberRole;
  /** Set exactly when `role` is `'custom'`. */
  customRole?: { id: string; name: string } | null;
  /** Null when the viewer may not see member budgets. */
  creditUsage: MemberCreditUsage | null;
}

export interface RosterFilters {
  search: string;
  role: RoleFilter;
}

/**
 * One team role per row; sharing permissions are not roles. Pass `rosterCustomRole`, the custom role the
 * roster names for this person, when the viewer's copy of the organization withholds who holds one
 * (`canViewOrgRoleDetails`).
 */
export const getMemberRole = (
  organization: OrgRoleSubject,
  userId: string,
  rosterCustomRole?: { id: string; name: string } | null
): Pick<RosterMember, 'role' | 'customRole'> => {
  const role = organizationMemberRole(organization, userId) ?? 'member';
  const listed = role === 'custom' ? orgCustomRoleOf(organization, userId) : null;
  if (listed) return { role, customRole: { id: listed.id, name: listed.name } };
  return role === 'member' && rosterCustomRole
    ? { role: 'custom', customRole: rosterCustomRole }
    : { role, customRole: null };
};

/** Custom roles in the order every list and menu shows them. */
export const byRoleName = <R extends { name: string }>(roles: readonly R[] | null | undefined): R[] =>
  [...(roles ?? [])].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));

/** What to call the row's role: a custom role by its name, a built-in through `label`. */
export const memberRoleName = (
  { role, customRole }: Pick<RosterMember, 'role' | 'customRole'>,
  label: (role: BuiltInOrgRole) => string
): string => (role === 'custom' ? (customRole?.name ?? '') : label(role));

export function filterMembers<T extends RosterMember>(members: readonly T[], filters: RosterFilters): T[] {
  const term = filters.search.trim().toLowerCase();
  return members.filter(
    member =>
      (filters.role === 'all' || member.role === filters.role || member.customRole?.id === filters.role) &&
      (!term || member.name.toLowerCase().includes(term) || !!member.email?.toLowerCase().includes(term))
  );
}

const byName = (a: RosterMember, b: RosterMember) => a.name.localeCompare(b.name);

/** Returns a new array. Ties fall back to name A-Z; rows with no usage figure sort last either way. */
export function sortMembers<T extends RosterMember>(
  members: readonly T[],
  key: RosterSortKey,
  direction: SortDirection
): T[] {
  const sign = direction === 'asc' ? 1 : -1;
  return [...members].sort((a, b) => {
    if (key === 'name') return sign * byName(a, b);
    if (key === 'role') {
      const byRole = roleRank(a.role) - roleRank(b.role);
      const byCustomName = (a.customRole?.name ?? '').localeCompare(b.customRole?.name ?? '');
      return sign * (byRole || byCustomName) || byName(a, b);
    }
    const usedA = a.creditUsage?.used ?? null;
    const usedB = b.creditUsage?.used ?? null;
    if (usedA === null || usedB === null) {
      if (usedA === usedB) return byName(a, b);
      return usedA === null ? 1 : -1;
    }
    return sign * (usedA - usedB) || byName(a, b);
  });
}

export interface RosterPage<T> {
  items: T[];
  /** 1-based, clamped into range. */
  page: number;
  pageCount: number;
  /** 1-based index of the first row shown; 0 when there are none. */
  first: number;
  last: number;
}

export function paginate<T>(items: readonly T[], page: number, pageSize: number = ROSTER_PAGE_SIZE): RosterPage<T> {
  const pageCount = Math.max(1, Math.ceil(items.length / pageSize));
  const current = Math.min(Math.max(1, page), pageCount);
  const start = (current - 1) * pageSize;
  const pageItems = items.slice(start, start + pageSize);
  return {
    items: pageItems,
    page: current,
    pageCount,
    first: pageItems.length ? start + 1 : 0,
    last: start + pageItems.length,
  };
}

export const ROSTER_TABLE_QUERY = '@container organization-members-roster (min-width: 920px)';

/** Grid track list shared by the roster header and every row, so their columns cannot drift apart. */
export function rosterGridColumns({ selectable, showEmails }: { selectable: boolean; showEmails: boolean }): string {
  return `${selectable ? '32px ' : ''}minmax(200px, 2fr) ${showEmails ? 'minmax(160px, 2fr) ' : ''}minmax(100px, 1fr) minmax(140px, 1fr) minmax(100px, 1fr) 120px`;
}

/** What removal does, per organizationService.revokeAccess; shared by the single and bulk confirmations. */
export const REMOVE_MEMBER_EFFECT =
  "They lose access to this team, including its groups and data lakes, and stop using the team's credits. Their account and the content in it are not deleted.";
