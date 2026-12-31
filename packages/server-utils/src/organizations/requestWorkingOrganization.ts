import { resolveWorkingOrganization, type WorkingOrganization } from '@bike4mind/common';
import { resolvePayerWithoutSelection, resolveSelectedBillingOrgId } from '../billing/resolveRequestPayer';
import { getRequestMembershipOrgIds, type MembershipRequest } from '../dataLakes/requestMembership';

type WorkingOrganizationRequest = MembershipRequest & Parameters<typeof resolveSelectedBillingOrgId>[0];

/**
 * The organization a request's feature works in: the owner of the thing being used, else the account
 * selected in the web app (the saved payer when the request names none), else the caller's only
 * organization. Reads current memberships and never decides who pays (resolveRequestPayer does).
 */
export async function requestWorkingOrganization(
  req: WorkingOrganizationRequest,
  { owningOrgId }: { owningOrgId?: string | null } = {}
): Promise<WorkingOrganization> {
  const memberOrgIds = await getRequestMembershipOrgIds(req);
  if (owningOrgId) return resolveWorkingOrganization({ owningOrgId, memberOrgIds });
  const selected = await resolveSelectedBillingOrgId(req, { audit: false });
  const selectedOrgId = selected === undefined ? await resolvePayerWithoutSelection(req) : selected;
  return resolveWorkingOrganization({ selectedOrgId, memberOrgIds });
}

/** requestWorkingOrganization where nobody can be asked: an unclear answer is no organization. */
export async function requestWorkingOrganizationId(
  req: WorkingOrganizationRequest,
  options?: { owningOrgId?: string | null }
): Promise<string | undefined> {
  const working = await requestWorkingOrganization(req, options);
  return working.status === 'resolved' ? working.organizationId : undefined;
}
