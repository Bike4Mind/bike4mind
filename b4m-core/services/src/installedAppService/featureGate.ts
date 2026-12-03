import type { InstalledAppStatus } from '@bike4mind/common';
import { resolveScopedSetting, scopeForCaller } from '../settings';
import { currentTime, type InstalledAppCoreAdapters } from './adapters';

/**
 * Whether installed apps are on for a user in `memberOrgIds`. Off whenever the platform `EnableArtifacts`
 * setting is off, as with callable functions. Otherwise every one of those organizations must
 * allow them: an organization that turns the feature off turns it off for its members, whatever the
 * artifact's origin. A user in no organization gets the platform value. Read failures throw.
 */
export async function installedAppsEnabledFor(
  userId: string,
  memberOrgIds: readonly string[],
  adapters: Pick<InstalledAppCoreAdapters, 'db'>
): Promise<boolean> {
  const artifacts = await resolveScopedSetting('EnableArtifacts', scopeForCaller({ userId }), adapters.db.settings, {
    readFailureMode: 'throw',
  });
  if (artifacts.value !== true) return false;
  const scopes =
    memberOrgIds.length > 0
      ? memberOrgIds.map(organizationId => scopeForCaller({ userId, organizationId }))
      : [scopeForCaller({ userId })];
  const resolved = await Promise.all(
    scopes.map(scope =>
      resolveScopedSetting('EnableInstalledApps', scope, adapters.db.settings, { readFailureMode: 'throw' })
    )
  );
  return resolved.every(setting => setting.value === true);
}

/**
 * Brings the owner's stored install states in line with the setting: off disables every active
 * install, and on restores the ones the setting disabled (and no others). Writes only on a change,
 * so the `disabled_at` a client sees is when the server first observed the setting off.
 */
export async function syncInstallsWithSetting(
  ownerId: string,
  enabled: boolean,
  adapters: Pick<InstalledAppCoreAdapters, 'db' | 'now'>
): Promise<void> {
  const at = currentTime(adapters);
  const target = { ownerId };
  if (enabled) {
    await adapters.db.installedApps.transitionStatus(
      target,
      { state: 'disabled', reason: 'organization_setting' },
      { state: 'active' },
      at
    );
    return;
  }
  const disabled: InstalledAppStatus = {
    state: 'disabled',
    reason: 'organization_setting',
    disabled_at: at.toISOString(),
    disabled_by: { kind: 'system' },
  };
  await adapters.db.installedApps.transitionStatus(target, { state: 'active' }, disabled, at);
}

/** Resolves the setting for the user and applies it to their stored installs. */
export async function enforceInstalledAppsSetting(
  userId: string,
  adapters: Pick<InstalledAppCoreAdapters, 'db' | 'organizations' | 'now'>
): Promise<boolean> {
  const memberOrgIds = await adapters.organizations.findMembershipOrgIds(userId);
  const enabled = await installedAppsEnabledFor(userId, memberOrgIds, adapters);
  await syncInstallsWithSetting(userId, enabled, adapters);
  return enabled;
}
