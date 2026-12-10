import type { IArtifactDocument, InstalledApp, InstalledAppStatus } from '@bike4mind/common';
import { canUserReadArtifact } from '../artifactService/get';
import { currentTime, type InstalledAppCoreAdapters } from './adapters';

export type ArtifactStanding = 'readable' | 'unreadable' | 'deleted';

/** Whether this call moved the install to revoked, so its cleanup runs once. */
export type SyncResult = { record: InstalledApp; revokedNow: boolean };

/** The standing of an install's artifact for its owner; a missing artifact counts as deleted. */
export function standingOf(ownerId: string, artifact: IArtifactDocument | null | undefined): ArtifactStanding {
  if (!artifact || artifact.deletedAt) return 'deleted';
  return canUserReadArtifact(ownerId, artifact) ? 'readable' : 'unreadable';
}

/**
 * Applies the pinned artifact's current standing to the install: deleted revokes it, unreadable
 * (the owner lost access) disables it, and readable again restores an install disabled for that
 * reason. Each is one conditional update, so a concurrent restore cannot slip between. Returns the
 * record as it now stands; when `revokedNow`, the caller runs afterInstallRevoked.
 */
export async function applyArtifactStanding(
  record: InstalledApp,
  standing: ArtifactStanding,
  adapters: Pick<InstalledAppCoreAdapters, 'db' | 'now'>
): Promise<SyncResult> {
  const at = currentTime(adapters);
  const target = { appId: record.app_id };
  const system = { kind: 'system' } as const;
  const transitions: Record<ArtifactStanding, () => Promise<number>> = {
    deleted: () => {
      const revoked: InstalledAppStatus = {
        state: 'revoked',
        reason: 'artifact_deleted',
        revoked_at: at.toISOString(),
        revoked_by: system,
      };
      return adapters.db.installedApps.transitionStatus(
        target,
        [{ state: 'active' }, { state: 'disabled' }],
        revoked,
        at
      );
    },
    unreadable: () =>
      adapters.db.installedApps.transitionStatus(
        target,
        [{ state: 'active' }],
        { state: 'disabled', reason: 'access_lost', disabled_at: at.toISOString(), disabled_by: system },
        at
      ),
    readable: () =>
      adapters.db.installedApps.transitionStatus(
        target,
        [{ state: 'disabled', reason: 'access_lost' }],
        { state: 'active' },
        at
      ),
  };
  const changed = await transitions[standing]();
  const current = (await adapters.db.installedApps.findByAppId(record.app_id)) ?? record;
  return { record: current, revokedNow: standing === 'deleted' && changed > 0 };
}

/** Whether `standing` would move an install in this status; one that would not needs no write. */
export function standingChangesStatus(status: InstalledAppStatus, standing: ArtifactStanding): boolean {
  if (status.state === 'revoked') return false;
  if (standing === 'deleted') return true;
  if (standing === 'unreadable') return status.state === 'active';
  return status.state === 'disabled' && status.reason === 'access_lost';
}
