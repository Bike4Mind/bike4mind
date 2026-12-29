import {
  BUILT_IN_ORG_ROLE_NAMES,
  ORG_ROLE_PERMISSIONS,
  type AssignableOrgRole,
  type BuiltInOrgRole,
  type OrgPermission,
} from '@bike4mind/common';
import type { ChipProps } from '@mui/joy';

/** The permission checkboxes, in display order. A Record so a new permission cannot be left out. */
const PERMISSION_COPY: Readonly<Record<OrgPermission, { label: string; description: string }>> = {
  manageMembers: {
    label: 'Manage members',
    description: 'Invite and remove members, and manage groups, domains and spaces.',
  },
  manageRoles: { label: 'Manage roles', description: 'Choose who holds each role and who can publish officially.' },
  manageBilling: { label: 'Manage billing', description: 'Change seats, pay invoices and open the billing portal.' },
  managePolicies: {
    label: 'Manage policies',
    description: 'Set credit limits, two-factor rules, model access and data retention.',
  },
  manageIntegrations: { label: 'Manage integrations', description: 'Connect Slack, GitHub and webhooks.' },
  manageKeys: { label: 'Manage API keys', description: 'Create, rotate and revoke team API keys.' },
  manageContent: { label: 'Manage content', description: 'Manage team data lakes, skills, work items and feedback.' },
  viewUsage: { label: 'View usage', description: "See the team's credit spending." },
  viewAudit: { label: 'View audit log', description: "Read and export the team's audit log." },
  exportData: { label: 'Export data', description: "Download a copy of the team's data." },
};

export const ORG_PERMISSION_OPTIONS = (Object.keys(PERMISSION_COPY) as OrgPermission[]).map(id => ({
  id,
  ...PERMISSION_COPY[id],
}));

export const orgPermissionLabel = (id: OrgPermission): string => PERMISSION_COPY[id].label;

export const sortOrgPermissions = (permissions: readonly OrgPermission[]): OrgPermission[] =>
  ORG_PERMISSION_OPTIONS.map(({ id }) => id).filter(id => permissions.includes(id));

export const BUILT_IN_ROLE_ROWS: readonly { role: BuiltInOrgRole; description: string; color: ChipProps['color'] }[] = [
  { role: 'owner', description: 'Everything. Only the owner can transfer or delete the team.', color: 'primary' },
  { role: 'coOwner', description: 'Everything except transferring or deleting the team.', color: 'success' },
  { role: 'manager', description: 'Members, policies, API keys, content, usage and audit log.', color: 'success' },
  { role: 'billingManager', description: 'Billing and usage.', color: 'neutral' },
  { role: 'member', description: 'Uses the team. No admin access.', color: 'neutral' },
];

/** Built-ins worth viewing or copying: Owner cannot be handed out and Member has no permissions. */
export const DUPLICABLE_BUILT_IN_ROLES = [
  'coOwner',
  'manager',
  'billingManager',
] as const satisfies readonly AssignableOrgRole[];
export type DuplicableBuiltInRole = (typeof DUPLICABLE_BUILT_IN_ROLES)[number];

export const isDuplicableBuiltInRole = (role: BuiltInOrgRole): role is DuplicableBuiltInRole =>
  (DUPLICABLE_BUILT_IN_ROLES as readonly BuiltInOrgRole[]).includes(role);

/** What a dialog needs of a role, built-in or custom. */
export type RoleTemplate = { name: string; description: string; permissions: readonly OrgPermission[] };

export const builtInRoleTemplate = (role: BuiltInOrgRole): RoleTemplate => ({
  name: BUILT_IN_ORG_ROLE_NAMES[role],
  description: BUILT_IN_ROLE_ROWS.find(row => row.role === role)?.description ?? '',
  permissions: ORG_ROLE_PERMISSIONS[role],
});

export const pluralPeople = (count: number): string => `${count.toLocaleString()} ${count === 1 ? 'person' : 'people'}`;
