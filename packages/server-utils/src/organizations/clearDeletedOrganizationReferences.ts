import { integrationRequestRepository } from '@bike4mind/database/models/infra/integrations/IntegrationRequestModel';
import { inviteRepository } from '@bike4mind/database/models/social/InviteModel';
import { partnerSignupRuleRepository } from '@bike4mind/database/models/auth/PartnerSignupRuleModel';
import { InviteType } from '@bike4mind/common';
import { invalidatePartnerRuleCache } from '../entitlements/partnerRules';
import { invalidateOfficialPostsCdn } from '../services/publish/invalidateOfficialPostsCdn';
import type { MinimalLogger } from '../services/publish/minimalLogger';

/**
 * Drops the references that outlive a deleted organization. Partner signup rules keep their
 * entitlements and credits and lose only the organization, so no future signup resolves to a deleted
 * one. Domain claims are released in the caller's deletion transaction. Integration
 * requests are the members' own votes and stay. Pending organization invites are closed. Official posts
 * stop being served with the org, so their cached copies are purged.
 * Run after the delete commits. The integration-request and invite steps are best-effort: the org is
 * already gone, so a failure there must not turn the committed delete into an error a retry cannot fix.
 */
export async function clearDeletedOrganizationReferences(organizationId: string, logger: MinimalLogger): Promise<void> {
  await partnerSignupRuleRepository.updateMany({ organizationId }, { organizationId: null });
  invalidatePartnerRuleCache();
  try {
    await integrationRequestRepository.clearOrganization(organizationId);
  } catch (err) {
    logger.warn(
      `Failed to clear integration requests' organization for deleted organization ${organizationId}: ${String(err)}`
    );
  }
  try {
    const invites = await inviteRepository.find({ type: InviteType.Organization, documentId: organizationId });
    for (const invite of invites) await inviteRepository.closeInvite(String(invite.id));
  } catch (err) {
    logger.warn(`Failed to close invites for deleted organization ${organizationId}: ${String(err)}`);
  }
  await invalidateOfficialPostsCdn(organizationId, logger);
}
