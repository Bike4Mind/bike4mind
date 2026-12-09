import type { InstalledAppStatus } from '@bike4mind/common';
import { currentTime, type InstalledAppBundleAdapters, type InstalledAppStore } from './adapters';
import { releaseAppBundle } from './bundle';
import { KEPT_REVOKED_INSTALLS_PER_USER } from './revoke';

/** Bundle records released per page; an artifact can have an install from every user who can read it. */
export const RETIRE_PAGE_SIZE = 100;

export type RetireArtifactInstallsAdapters = InstalledAppBundleAdapters & {
  db: { installedApps: Pick<InstalledAppStore, 'transitionStatus' | 'hasLivePin' | 'pruneRevoked'> };
  now?: () => Date;
};

/**
 * Retires every owner's installs of artifacts that are being deleted: revokes the live ones
 * (`artifact_deleted`) and releases every stored bundle of the artifacts, so no copy of their content
 * outlives them in another user's storage. Call it from every path that deletes artifacts
 * (artifactService.delete, account erasure, temporary-session cleanup), after the artifacts are marked
 * deleted and before their rows go away. The mark is what lets it cover installs in progress: install
 * re-reads the artifact after its last write and rolls back once it sees the mark, so an install that
 * missed the mark wrote everything before it, where this walk finds it.
 *
 * Safe to re-run: the bundle records are the retry handle, since a release deletes a record only after
 * its files, and a re-run walks whatever records are left. Every source is attempted even when one
 * fails; the failures are then thrown together, so the caller can fail its own step and retry. List
 * and launch apply artifact standing too (list.ts, getBundle.ts), as a backstop.
 */
export async function retireArtifactInstalls(
  artifactIds: readonly string[],
  adapters: RetireArtifactInstallsAdapters
): Promise<void> {
  const failures: unknown[] = [];
  for (const artifactId of new Set(artifactIds)) {
    try {
      await retireOne(artifactId, adapters, failures);
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, `Retiring installs of deleted artifacts failed ${failures.length} time(s)`);
  }
}

async function retireOne(artifactId: string, adapters: RetireArtifactInstallsAdapters, failures: unknown[]) {
  const at = currentTime(adapters);
  const revoked: InstalledAppStatus = {
    state: 'revoked',
    reason: 'artifact_deleted',
    revoked_at: at.toISOString(),
    revoked_by: { kind: 'system' },
  };
  await adapters.db.installedApps.transitionStatus(
    { artifactId },
    [{ state: 'active' }, { state: 'disabled' }],
    revoked,
    at
  );

  let afterId: string | undefined;
  do {
    const page = await adapters.db.installedAppBundles.listSourcesByArtifact(artifactId, {
      afterId,
      limit: RETIRE_PAGE_SIZE,
    });
    for (const source of page.sources) {
      try {
        await releaseAppBundle(source, adapters);
        await adapters.db.installedApps.pruneRevoked(source.ownerId, KEPT_REVOKED_INSTALLS_PER_USER);
      } catch (error) {
        failures.push(error);
      }
    }
    afterId = page.nextAfterId ?? undefined;
  } while (afterId);
}
