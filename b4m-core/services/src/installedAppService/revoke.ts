import {
  AppIdSchema,
  NotFoundError,
  type AppActor,
  type InstalledApp,
  type InstalledAppStatus,
} from '@bike4mind/common';
import { currentTime, type InstalledAppCoreAdapters } from './adapters';

const NOT_FOUND = 'Installed app not found';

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
 * revoked is returned as it is, keeping who revoked it first and why. Never refused by the
 * organization setting, since revoking only takes access away. Unknown ids and installs the caller
 * may not revoke are the same 404.
 */
export async function revoke(userId: string, appId: string, adapters: InstalledAppCoreAdapters): Promise<InstalledApp> {
  const parsed = AppIdSchema.safeParse(appId);
  const record = parsed.success ? await adapters.db.installedApps.findByAppId(parsed.data) : null;
  const authority = record && (await revokeAuthority(userId, record, adapters));
  if (!record || !authority) throw new NotFoundError(NOT_FOUND);
  if (record.status.state === 'revoked') return record;

  const at = currentTime(adapters);
  const revoked: InstalledAppStatus = {
    state: 'revoked',
    reason: authority.reason,
    revoked_at: at.toISOString(),
    revoked_by: authority.actor,
  };
  // Whichever live state the record is in now, exactly one of these applies; if a concurrent
  // revoke won, neither does and the re-read returns that one.
  for (const state of ['active', 'disabled'] as const) {
    await adapters.db.installedApps.transitionStatus({ appId: record.app_id }, { state }, revoked, at);
  }
  const updated = await adapters.db.installedApps.findByAppId(record.app_id);
  if (updated?.status.state !== 'revoked') throw new Error(`Install ${record.app_id} did not reach revoked`);
  return updated;
}
