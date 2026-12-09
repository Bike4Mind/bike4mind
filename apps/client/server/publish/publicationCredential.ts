import { apiKeyBillingOrgId } from '@bike4mind/server-utils/billing/apiKeyBillingOrg';
import type { PublicationCredential } from '@server/services/publish/organizationPolicy';

/**
 * The publication policy credential for a request: set for an API key or a connector grant (whose
 * exchanged key also sets `apiKeyInfo`), undefined for a session. See organizationPolicy.ts. It never
 * carries `confirmation`: only the executor of an approved action sets that.
 */
export function publicationCredential(req: {
  apiKeyInfo?: Pick<Express.ApiKeyInfo, 'billingOwnerType' | 'organizationId' | 'keyId' | 'exposureCeiling'>;
}): PublicationCredential | undefined {
  if (!req.apiKeyInfo) return undefined;
  const { keyId, exposureCeiling } = req.apiKeyInfo;
  return {
    billingOrganizationId: apiKeyBillingOrgId(req.apiKeyInfo),
    keyId,
    ...(exposureCeiling && { exposureCeiling }),
  };
}
