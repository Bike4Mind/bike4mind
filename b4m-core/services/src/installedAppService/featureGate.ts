import { SettingScopeLevel, type InstalledAppStatus } from '@bike4mind/common';
import { resolveScopedSetting, scopeForCaller } from '../settings';
import { currentTime, type InstalledAppCoreAdapters, type InstalledAppStatusMatch } from './adapters';

/** Why the setting turned installed apps off for a scope: the platform, or the install's organization. */
export type InstalledAppsSettingReason = 'platform_setting' | 'organization_setting';

export type InstalledAppsGate = { enabled: true } | { enabled: false; reason: InstalledAppsSettingReason };

const SETTING_REASONS: readonly InstalledAppsSettingReason[] = ['platform_setting', 'organization_setting'];

/**
 * Whether installed apps are on for installs in one scope: `organizationId` for an organization's
 * install, `null` for a personal one. Off whenever the platform `EnableArtifacts` setting is off (as
 * with callable functions). Otherwise `EnableInstalledApps` decides for that scope alone, so one
 * organization's switch never reaches a user's personal installs or another organization's. Read
 * failures throw.
 */
export async function installedAppsGate(
  userId: string,
  organizationId: string | null,
  adapters: Pick<InstalledAppCoreAdapters, 'db'>
): Promise<InstalledAppsGate> {
  const artifacts = await resolveScopedSetting('EnableArtifacts', scopeForCaller({ userId }), adapters.db.settings, {
    readFailureMode: 'throw',
  });
  if (artifacts.value !== true) return { enabled: false, reason: 'platform_setting' };
  const installedApps = await resolveScopedSetting(
    'EnableInstalledApps',
    scopeForCaller({ userId, organizationId }),
    adapters.db.settings,
    { readFailureMode: 'throw' }
  );
  if (installedApps.value === true) return { enabled: true };
  const reason = installedApps.source === SettingScopeLevel.Platform ? 'platform_setting' : 'organization_setting';
  return { enabled: false, reason };
}

/** The 403 message for a gate that is off. */
export function installedAppsOffMessage(reason: InstalledAppsSettingReason): string {
  return reason === 'platform_setting'
    ? 'Installed apps are turned off'
    : 'Installed apps are turned off for this organization';
}

/**
 * Brings the owner's installs in one scope in line with its gate: off disables active installs
 * (and re-labels ones the other setting disabled), on restores the ones a setting disabled and no
 * others. One conditional update, so `disabled_at` stays when the server first saw the setting off.
 */
export async function applyInstalledAppsGate(
  ownerId: string,
  organizationId: string | null,
  gate: InstalledAppsGate,
  adapters: Pick<InstalledAppCoreAdapters, 'db' | 'now'>
): Promise<void> {
  const at = currentTime(adapters);
  const target = { ownerId, organizationId };
  const settingDisabled = (reason: InstalledAppsSettingReason): InstalledAppStatusMatch => ({
    state: 'disabled',
    reason,
  });
  if (gate.enabled) {
    await adapters.db.installedApps.transitionStatus(
      target,
      SETTING_REASONS.map(settingDisabled),
      { state: 'active' },
      at
    );
    return;
  }
  const disabled: InstalledAppStatus = {
    state: 'disabled',
    reason: gate.reason,
    disabled_at: at.toISOString(),
    disabled_by: { kind: 'system' },
  };
  const otherReasons = SETTING_REASONS.filter(reason => reason !== gate.reason).map(settingDisabled);
  await adapters.db.installedApps.transitionStatus(target, [{ state: 'active' }, ...otherReasons], disabled, at);
}

/**
 * Applies the setting to every scope the owner has live installs in. Returns the gate per scope
 * (`null` key is personal), so a caller can answer for the scope it needs without re-reading.
 */
export async function enforceInstalledAppsSetting(
  userId: string,
  adapters: Pick<InstalledAppCoreAdapters, 'db' | 'now'>
): Promise<Map<string | null, InstalledAppsGate>> {
  const scopes = await adapters.db.installedApps.liveOrganizationScopes(userId);
  const gates = new Map<string | null, InstalledAppsGate>();
  for (const organizationId of new Set(scopes)) {
    const gate = await installedAppsGate(userId, organizationId, adapters);
    await applyInstalledAppsGate(userId, organizationId, gate, adapters);
    gates.set(organizationId, gate);
  }
  return gates;
}
