import { scheduledWorkOrgIds, scheduledWorkOwnerLeft, type ScheduledWorkAccounts } from '@bike4mind/common';
import { ForbiddenError } from '@bike4mind/utils';
import { resolveRequestPayer, type PayerRequest } from '../billing/resolveRequestPayer';
import { getRequestMembershipOrgIds, type MembershipRequest } from '../dataLakes/requestMembership';
import { requestWorkingOrganizationId } from './requestWorkingOrganization';

/**
 * The accounts to store with scheduled work the caller is creating or editing. Only organizations the caller
 * belongs to can be stored, platform admins included, because every run checks the same memberships.
 */
export async function requestScheduledWorkAccounts(
  req: PayerRequest & MembershipRequest
): Promise<Required<ScheduledWorkAccounts>> {
  const accounts = {
    payerOrganizationId: (await resolveRequestPayer(req)) ?? null,
    workingOrganizationId: (await requestWorkingOrganizationId(req)) ?? null,
  };
  const orgIds = scheduledWorkOrgIds(req.user ?? {}, await getRequestMembershipOrgIds(req));
  if (scheduledWorkOwnerLeft(accounts, orgIds)) {
    throw new ForbiddenError('Scheduled work can only use an organization you belong to');
  }
  return accounts;
}
