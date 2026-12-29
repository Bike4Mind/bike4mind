import type { InstalledAppAvailability } from '@bike4mind/common';
import type { InstalledAppCoreAdapters } from './adapters';
import { installOrganizationId } from './capabilityPolicy';
import { installedAppsGate } from './featureGate';
import { findReadableArtifact } from './install';

/**
 * Whether the setting lets the caller install this artifact: the scope and gate `install` applies,
 * without its per-install checks. An artifact the caller cannot read answers `false` rather than
 * throwing, so a client can tell it apart from a server that does not have the route.
 */
export async function availability(
  userId: string,
  artifactId: string,
  adapters: Pick<InstalledAppCoreAdapters, 'db' | 'organizations'>
): Promise<InstalledAppAvailability> {
  const artifact = await findReadableArtifact(userId, artifactId, adapters);
  if (!artifact) return { available: false };
  const memberOrgIds = await adapters.organizations.findMembershipOrgIds(userId);
  const gate = await installedAppsGate(userId, installOrganizationId(artifact, memberOrgIds), adapters);
  return { available: gate.enabled };
}
