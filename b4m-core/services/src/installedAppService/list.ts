import type { InstalledApp } from '@bike4mind/common';
import { applyArtifactStanding, standingChangesStatus, standingOf } from './artifactStanding';
import { enforceInstalledAppsSetting } from './featureGate';
import { afterInstallRevoked, type RevokeAdapters } from './revoke';

export type InstalledAppListPage = { items: InstalledApp[]; nextAfterId: string | null };

/** Syncing a page can revoke an install, whose cleanup releases its bundle. */
export type ListInstalledAppsAdapters = RevokeAdapters;

/**
 * The caller's installs in every state, newest first (listInstalledAppsContract). Never refused by
 * the organization setting: it applies the setting to the stored states first, so a client
 * reconciling its cache sees its apps disabled rather than missing. The page's live installs are
 * also synced with their artifacts' standing, as a launch would (getBundle.ts), with the page's
 * artifacts read in one query.
 */
export async function list(
  userId: string,
  page: { afterId?: string; limit: number },
  adapters: ListInstalledAppsAdapters
): Promise<InstalledAppListPage> {
  await enforceInstalledAppsSetting(userId, adapters);
  const listed = await adapters.db.installedApps.listByOwner(userId, page);
  const live = listed.items.filter(record => record.status.state !== 'revoked');
  if (live.length === 0) return listed;

  const artifactIds = [...new Set(live.map(record => record.artifact_id))];
  const artifacts = await adapters.db.artifacts.find({ id: { $in: artifactIds } });
  const byId = new Map(artifacts.map(artifact => [artifact.id, artifact] as const));
  const synced = new Map<string, InstalledApp>();
  for (const record of live) {
    const standing = standingOf(record.owner_id, byId.get(record.artifact_id));
    if (!standingChangesStatus(record.status, standing)) continue;
    const result = await applyArtifactStanding(record, standing, adapters);
    if (result.revokedNow) await afterInstallRevoked(result.record, adapters);
    synced.set(record.app_id, result.record);
  }
  return { ...listed, items: listed.items.map(record => synced.get(record.app_id) ?? record) };
}
