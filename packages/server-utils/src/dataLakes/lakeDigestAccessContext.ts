import { buildDataLakeAccessContext, type AccessContext, type LakeDigestRecipient } from '@bike4mind/common';
import { organizationRepository } from '@bike4mind/database/models/infra/admin/OrganizationModel';
import { getUserEntitlements } from '../entitlements/index';
import { liveSpaceIdsForUser } from './lakeSpaceMembership';

/**
 * Member access context for a stored digest recipient (no request in hand). Shared by the digest
 * cron and the email-link preferences route so both see the same lakes. Always a member context,
 * even for a platform admin, and the recipient's email is verified by construction.
 */
export function buildLakeDigestRecipientContext(recipient: LakeDigestRecipient): Promise<AccessContext> {
  return buildDataLakeAccessContext(
    recipient,
    {
      membershipOrgIds: () => organizationRepository.findMembershipOrgIds(recipient.id),
      entitlementKeys: () =>
        getUserEntitlements({
          id: recipient.id,
          tags: recipient.tags,
          isAdmin: recipient.isAdmin,
          email: recipient.email,
          emailVerified: true,
          lastCreditsPurchasedAt: recipient.lastCreditsPurchasedAt,
          serviceAccountOrganizationId: recipient.serviceAccountOrganizationId,
        }),
      administeredOrgIds: () => organizationRepository.findIdsWithAdminRights(recipient.id),
      spaceIds: () => liveSpaceIdsForUser(recipient.id),
    },
    { asMember: true }
  );
}
