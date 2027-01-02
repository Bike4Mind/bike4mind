/**
 * Which organization a feature is working in. Separate from who pays: working in an organization never
 * makes it the payer.
 *
 * - `resolved`: use this organization.
 * - `not_member`: the thing being used belongs to an organization the user is not in. Refuse team actions
 *   and use personal defaults for settings; never fall through to another organization.
 * - `ask`: the user belongs to several and none is implied. Ask in place, or with nobody to ask use none.
 * - `none`: the user belongs to no organization.
 */
export type WorkingOrganization =
  | { status: 'resolved'; organizationId: string }
  | { status: 'not_member'; organizationId: string }
  | { status: 'ask' }
  | { status: 'none' };

export type WorkingOrganizationInput = {
  /** The organization that owns the thing being used: a team page, project, data lake or Slack workspace. */
  owningOrgId?: string | null;
  /** The account selected in the web app, or the saved payer where there is no selection to read. */
  selectedOrgId?: string | null;
  /** Current memberships (findMembershipOrgIds), read when the work runs and not only when it was set up. */
  memberOrgIds: readonly string[];
};

/** The one rule for the organization a feature works in, shared by the server and the web app. */
export function resolveWorkingOrganization({
  owningOrgId,
  selectedOrgId,
  memberOrgIds,
}: WorkingOrganizationInput): WorkingOrganization {
  if (owningOrgId) {
    return { status: memberOrgIds.includes(owningOrgId) ? 'resolved' : 'not_member', organizationId: owningOrgId };
  }
  if (selectedOrgId && memberOrgIds.includes(selectedOrgId)) {
    return { status: 'resolved', organizationId: selectedOrgId };
  }
  if (memberOrgIds.length === 1) return { status: 'resolved', organizationId: memberOrgIds[0] };
  return { status: memberOrgIds.length === 0 ? 'none' : 'ask' };
}

/** resolveWorkingOrganization for work with nobody to ask: an unclear answer is no organization. */
export function workingOrganizationId(input: WorkingOrganizationInput): string | undefined {
  const working = resolveWorkingOrganization(input);
  return working.status === 'resolved' ? working.organizationId : undefined;
}
