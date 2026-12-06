import type { InstalledApp } from '@bike4mind/common';
import type { InstalledAppCoreAdapters } from './adapters';
import { enforceInstalledAppsSetting } from './featureGate';

export type InstalledAppListPage = { items: InstalledApp[]; nextAfterId: string | null };

/**
 * The caller's installs in every state, newest first (listInstalledAppsContract). Never refused by
 * the organization setting: it applies the setting to the stored states first, so a client
 * reconciling its cache sees its apps disabled rather than missing.
 */
export async function list(
  userId: string,
  page: { afterId?: string; limit: number },
  adapters: InstalledAppCoreAdapters
): Promise<InstalledAppListPage> {
  await enforceInstalledAppsSetting(userId, adapters);
  return adapters.db.installedApps.listByOwner(userId, page);
}
