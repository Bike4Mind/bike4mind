import { apiKeyBillingOrgId } from '@server/billing/apiKeyBillingOrg';
import type { PublicationCredential } from '@server/services/publish/organizationPolicy';

/**
 * The publication policy credential for a request: set for an API key or a connector grant (whose
 * exchanged key also sets `apiKeyInfo`), undefined for a session. See organizationPolicy.ts.
 */
export function publicationCredential(req: {
  apiKeyInfo?: Pick<Express.ApiKeyInfo, 'billingOwnerType' | 'organizationId'>;
}): PublicationCredential | undefined {
  if (!req.apiKeyInfo) return undefined;
  return { billingOrganizationId: apiKeyBillingOrgId(req.apiKeyInfo) };
}
