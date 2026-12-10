import {
  AppIdSchema,
  NotFoundError,
  type AppActor,
  type InstalledApp,
  type InstalledAppStatus,
} from '@bike4mind/common';
import { currentTime, type InstalledAppBundleAdapters, type InstalledAppCoreAdapters } from './adapters';
import { releaseAppBundle } from './bundle';

const NOT_FOUND = 'Installed app not found';

/**
 * Revoked installs kept per owner so every device can see an app went away; older ones are deleted,
 * so install and revoke cycles cannot accumulate records without bound.
 */
export const KEPT_REVOKED_INSTALLS_PER_USER = 50;

export type RevokeAdapters = InstalledAppCoreAdapters & InstalledAppBundleAdapters;

/**
 * Cleanup once an install has become revoked: releases its bundle (unless another live install of
 * the owner pins the same version) and prunes the owner's oldest revoked records.
 */
export async function afterInstallRevoked(record: InstalledApp, adapters: RevokeAdapters): Promise<void> {
  await releaseAppBundle(
    { ownerId: record.owner_id, artifactId: record.artifact_id, artifactVersion: record.artifact_version },
    adapters
  );
  await adapters.db.installedApps.pruneRevoked(record.owner_id, KEPT_REVOKED_INSTALLS_PER_USER);
}

type RevokeAuthority = { actor: AppActor; reason: 'user_request' | 'org_admin_request' };

/** The owner revokes their own install; an admin of the install's organization revokes any in it. */
async function revokeAuthority(
  userId: string,
  record: InstalledApp,
  adapters: Pick<InstalledAppCoreAdapters, 'organizations'>
): Promise<RevokeAuthority | null> {
  if (record.owner_id === userId) return { actor: { kind: 'user', user_id: userId }, reason: 'user_request' };
  if (record.organization_id && (await adapters.organizations.canAdminister(userId, record.organization_id))) {
    return { actor: { kind: 'org_admin', user_id: userId }, reason: 'org_admin_request' };
  }
  return null;
}

/** Loads an install the caller may see; anything else is the same 404. */
export async function findOwnedInstall(
  userId: string,
  appId: string,
  adapters: Pick<InstalledAppCoreAdapters, 'db'>
): Promise<InstalledApp> {
  const parsed = AppIdSchema.safeParse(appId);
  const record = parsed.success ? await adapters.db.installedApps.findByAppId(parsed.data) : null;
  if (!record || record.owner_id !== userId) throw new NotFoundError(NOT_FOUND);
  return record;
}

/**
 * Revokes an install (revokeInstalledAppContract). Terminal and idempotent: an install already
 * revoked is returned as it is, keeping who revoked it first and why, but its cleanup runs again so a
 * release that failed after the status flip is retried. Never refused by the
 * organization setting, since revoking only takes access away. Unknown ids and installs the caller
 * may not revoke are the same 404.
 */
export async function revoke(userId: string, appId: string, adapters: RevokeAdapters): Promise<InstalledApp> {
  const parsed = AppIdSchema.safeParse(appId);
  const record = parsed.success ? await adapters.db.installedApps.findByAppId(parsed.data) : null;
  const authority = record && (await revokeAuthority(userId, record, adapters));
  if (!record || !authority) throw new NotFoundError(NOT_FOUND);
  if (record.status.state === 'revoked') {
    await afterInstallRevoked(record, adapters);
    return record;
  }

  const at = currentTime(adapters);
  const revoked: InstalledAppStatus = {
    state: 'revoked',
    reason: authority.reason,
    revoked_at: at.toISOString(),
    revoked_by: authority.actor,
  };
  // One conditional update from either live state, so a concurrent restore or disable cannot slip
  // in between; if a concurrent revoke won, nothing changes and the re-read returns that one.
  await adapters.db.installedApps.transitionStatus(
    { appId: record.app_id },
    [{ state: 'active' }, { state: 'disabled' }],
    revoked,
    at
  );
  const updated = await adapters.db.installedApps.findByAppId(record.app_id);
  if (updated?.status.state !== 'revoked') throw new Error(`Install ${record.app_id} did not reach revoked`);
  await afterInstallRevoked(updated, adapters);
  return updated;
}
