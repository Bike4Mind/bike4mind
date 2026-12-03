import {
  AppBundleFetchResponseSchema,
  ForbiddenError,
  readAppBundle,
  type AppBundleFetchResponse,
  type InstalledApp,
  type InstalledAppStatus,
} from '@bike4mind/common';
import { canUserReadArtifact } from '../artifactService/get';
import { currentTime, type InstalledAppBundleAdapters, type InstalledAppCoreAdapters } from './adapters';
import { bundleFileKey, toBundleDescriptor } from './bundle';
import { applyInstalledAppsGate, installedAppsGate, installedAppsOffMessage } from './featureGate';
import { afterInstallRevoked, findOwnedInstall } from './revoke';

/** Lifetime of the download URLs, in seconds. Long enough for a slow link to fetch 1000 files. */
export const APP_BUNDLE_DOWNLOAD_TTL_SECONDS = 15 * 60;

export type GetAppBundleAdapters = InstalledAppCoreAdapters & InstalledAppBundleAdapters;

/** Whether this call moved the install to revoked, so its cleanup runs once. */
type SyncResult = { record: InstalledApp; revokedNow: boolean };

type ArtifactStanding = 'readable' | 'unreadable' | 'deleted';

async function artifactStanding(
  userId: string,
  artifactId: string,
  adapters: Pick<InstalledAppCoreAdapters, 'db'>
): Promise<ArtifactStanding> {
  const artifact = await adapters.db.artifacts.findOne({ id: artifactId });
  if (!artifact || artifact.deletedAt) return 'deleted';
  return canUserReadArtifact(userId, artifact) ? 'readable' : 'unreadable';
}

/**
 * Applies the pinned artifact's current standing to the install: deleted revokes it, unreadable
 * (the owner lost access) disables it, and readable again restores an install disabled for that
 * reason. Returns the record as it now stands.
 */
async function syncWithArtifact(
  record: InstalledApp,
  adapters: Pick<InstalledAppCoreAdapters, 'db' | 'now'>
): Promise<SyncResult> {
  const standing = await artifactStanding(record.owner_id, record.artifact_id, adapters);
  const at = currentTime(adapters);
  const target = { appId: record.app_id };
  const system = { kind: 'system' } as const;
  const transitions: Record<ArtifactStanding, () => Promise<number>> = {
    // One conditional update from either live state, so a concurrent restore cannot slip between.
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

/** The stored bundle must still hash to the hash the install pins; anything else is a server fault. */
async function verifiedBundle(record: InstalledApp, adapters: InstalledAppBundleAdapters) {
  const stored = await adapters.db.installedAppBundles.findBySource({
    ownerId: record.owner_id,
    artifactId: record.artifact_id,
    artifactVersion: record.artifact_version,
  });
  if (!stored || stored.hash !== record.bundle_hash) {
    throw new Error(`Bundle ${record.bundle_hash} of install ${record.app_id} is missing`);
  }
  const read = await readAppBundle(toBundleDescriptor(record, stored.content));
  if (read.status !== 'ok') {
    throw new Error(`Bundle ${record.bundle_hash} failed verification (${read.status}): ${read.issues.join('; ')}`);
  }
  return { stored, descriptor: read.bundle };
}

/**
 * The pinned bundle of an active install and short-lived download URLs for its files
 * (getInstalledAppBundleContract). This is the launch-time check: it applies the organization
 * setting and the artifact's standing first, and refuses (403) unless the install is still active.
 */
export async function getBundle(
  userId: string,
  appId: string,
  adapters: GetAppBundleAdapters
): Promise<AppBundleFetchResponse> {
  const record = await findOwnedInstall(userId, appId, adapters);
  if (record.status.state === 'revoked') throw new ForbiddenError('This app is revoked');
  const gate = await installedAppsGate(userId, record.organization_id, adapters);
  await applyInstalledAppsGate(userId, record.organization_id, gate, adapters);
  if (!gate.enabled) throw new ForbiddenError(installedAppsOffMessage(gate.reason));

  const synced = await syncWithArtifact(record, adapters);
  if (synced.revokedNow) await afterInstallRevoked(synced.record, adapters);
  const current = synced.record;
  if (current.status.state !== 'active') throw new ForbiddenError(`This app is ${current.status.state}`);

  const { stored, descriptor: bundle } = await verifiedBundle(current, adapters);
  const downloads = await Promise.all(
    bundle.files.map(async file => ({
      path: file.path,
      url: await adapters.storage.signedDownloadUrl(
        bundleFileKey(current.owner_id, stored, file),
        APP_BUNDLE_DOWNLOAD_TTL_SECONDS
      ),
    }))
  );
  const expiresAt = new Date(currentTime(adapters).getTime() + APP_BUNDLE_DOWNLOAD_TTL_SECONDS * 1000);
  return AppBundleFetchResponseSchema.parse({ bundle, downloads, expires_at: expiresAt.toISOString() });
}
