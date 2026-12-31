/**
 * The accounts scheduled work is stored with when it is created or edited: who pays (null = the owner's own
 * credits) and the organization it works in (null = none). Both are absent on work stored before the fields
 * existed, which bills the owner's saved payer.
 */
export type ScheduledWorkAccounts = {
  payerOrganizationId?: string | null;
  workingOrganizationId?: string | null;
};

export type ScheduledWorkPayer =
  | { status: 'pays'; organizationId: string | null }
  /** The owner is no longer in an organization the work is stored with: pause it, never bill another account. */
  | { status: 'owner_left' };

type ScheduledWorkOwner = {
  organizationId?: unknown;
  serviceAccountOrganizationId?: string | null;
  serviceAccountRetiredAt?: Date | string | null;
};

/**
 * The organizations an owner's scheduled work may use: their current memberships (findMembershipOrgIds), plus
 * the organization a live service account acts for, since a service account is never on the roster.
 */
export function scheduledWorkOrgIds(owner: ScheduledWorkOwner, memberOrgIds: readonly string[]): string[] {
  const actsFor = owner.serviceAccountRetiredAt ? null : owner.serviceAccountOrganizationId;
  return actsFor ? [...memberOrgIds, String(actsFor)] : [...memberOrgIds];
}

/** Whether work stored with these accounts names an organization outside `orgIds` (scheduledWorkOrgIds). */
export function scheduledWorkOwnerLeft(stored: ScheduledWorkAccounts, orgIds: readonly string[]): boolean {
  return [stored.payerOrganizationId, stored.workingOrganizationId].some(id => !!id && !orgIds.includes(id));
}

/** Who pays for a run of scheduled work. Call it when the work runs, with memberships read at that moment. */
export function resolveScheduledWorkPayer(
  stored: ScheduledWorkAccounts,
  owner: ScheduledWorkOwner,
  memberOrgIds: readonly string[]
): ScheduledWorkPayer {
  const orgIds = scheduledWorkOrgIds(owner, memberOrgIds);
  if (scheduledWorkOwnerLeft(stored, orgIds)) return { status: 'owner_left' };
  if (stored.payerOrganizationId !== undefined) return { status: 'pays', organizationId: stored.payerOrganizationId };
  const saved = owner.organizationId ? String(owner.organizationId) : null;
  return { status: 'pays', organizationId: saved && orgIds.includes(saved) ? saved : null };
}
