import {
  organizationRepository,
  type OrganizationEntitlementGrants,
} from '@bike4mind/database/models/infra/admin/OrganizationModel';
import { Logger } from '@bike4mind/observability';
import { isReservedContributionKey } from '../lib/entitlements/registry';
import type { EntitlementKey } from '../lib/entitlements/types';

const conferrable = (keys: readonly string[]): EntitlementKey[] => keys.filter(key => !isReservedContributionKey(key));

/**
 * The products each of the user's organizations gives its members, over the same orgs that resolve the
 * user's plan (`findPlanHolderOrgIds`). Uncached, so joining, leaving or a changed grant applies on the
 * next request.
 *
 * A failed read degrades to no organization products and logs, unless `strict`, where it throws.
 */
export async function getOrganizationProductsForUser(
  userId: string,
  options?: { strict?: boolean }
): Promise<OrganizationEntitlementGrants[]> {
  try {
    const grants = await organizationRepository.findPlanHolderEntitlementGrants(userId);
    return grants.map(grant => ({ ...grant, keys: conferrable(grant.keys) }));
  } catch (error) {
    if (options?.strict) throw error;
    Logger.globalInstance.warn('[entitlements] organization product read failed; resolving without them', {
      userId,
      error,
    });
    return [];
  }
}

/** The products one organization gives its members, for the org's own service account. Throws on failure. */
export async function getOrganizationProductKeys(organizationId: string): Promise<EntitlementKey[]> {
  const grants = await organizationRepository.getEntitlementGrants(organizationId);
  return conferrable(grants.map(grant => grant.key));
}
