import { hasDeveloperUserTag, settingsMap } from '@bike4mind/common';
import { adminSettingsRepository } from '@bike4mind/database/models/infra/ops/AdminSettingsModel';
import { getSettingByName } from '@bike4mind/utils/settings';
import type { ApiKeyScopeAccess } from '@bike4mind/server-utils/app/constants/apiKeyScopes';
import { isSettingEnabled } from '@bike4mind/server-utils/middlewares/featureFlag';
import {
  getOrganizationEntitlements,
  getRequestEntitlements,
  getUserEntitlements,
  type EntitlementRequest,
  type EntitlementUser,
} from '@bike4mind/server-utils/entitlements/index';

/**
 * Server half of useApiKeyScopeAccess: the same product gates the scoped routes apply to a key's
 * owner, resolved for the minting user so a key cannot be minted with a scope the UI hid.
 * Admin and developer bypass the entitlement arms, matching the overlays' access predicates, and
 * skip the entitlement lookup, so `entitlements` is empty for them.
 */
export async function resolveApiKeyScopeAccess(req: EntitlementRequest): Promise<ApiKeyScopeAccess> {
  return resolveAccess(req.user, () => getRequestEntitlements(req));
}

/** resolveApiKeyScopeAccess for a user other than the caller, e.g. the target of an admin mint. */
export async function resolveApiKeyScopeAccessForUser(user: EntitlementUser): Promise<ApiKeyScopeAccess> {
  return resolveAccess(user, () => getUserEntitlements(user));
}

/**
 * The product access an organization's own keys get: the org plan's entitlements, with no admin or
 * developer bypass, since the minting admin's own role says nothing about what the org holds.
 * Backs the org key routes' scope check and their picker (pages/api/organizations/[id]/api-keys).
 */
export async function resolveApiKeyScopeAccessForOrganization(organizationId: string): Promise<ApiKeyScopeAccess> {
  return resolveAccess({ isAdmin: false, tags: [] }, () => getOrganizationEntitlements(organizationId));
}

async function resolveAccess(
  user: Pick<EntitlementUser, 'isAdmin' | 'tags'> | undefined,
  loadEntitlements: () => Promise<string[]>
): Promise<ApiKeyScopeAccess> {
  const bypass = !!user?.isAdmin || hasDeveloperUserTag(user?.tags);
  const [entitlements, hearthSetting] = await Promise.all([
    bypass ? Promise.resolve([]) : loadEntitlements(),
    getSettingByName('EnableHearth', { adminSettings: adminSettingsRepository }),
  ]);
  return {
    hasOptiAccess: bypass || entitlements.includes('optihashi:pro'),
    hasOverwatchAccess: bypass || entitlements.includes('overwatch:pro'),
    hearthEnabled: isSettingEnabled(hearthSetting ?? settingsMap.EnableHearth?.defaultValue),
    bypass,
    entitlements: new Set(entitlements),
  };
}
