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
import { enforceInstalledAppsSetting } from './featureGate';
import { findOwnedInstall } from './revoke';

/** Lifetime of the download URLs, in seconds. Long enough for a slow link to fetch 1000 files. */
export const APP_BUNDLE_DOWNLOAD_TTL_SECONDS = 15 * 60;

export type GetAppBundleAdapters = InstalledAppCoreAdapters & InstalledAppBundleAdapters;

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
): Promise<InstalledApp> {
  const standing = await artifactStanding(record.owner_id, record.artifact_id, adapters);
  const at = currentTime(adapters);
  const target = { appId: record.app_id };
  const system = { kind: 'system' } as const;
  const transitions: Record<ArtifactStanding, () => Promise<unknown>> = {
    deleted: async () => {
      const revoked: InstalledAppStatus = {
        state: 'revoked',
        reason: 'artifact_deleted',
        revoked_at: at.toISOString(),
        revoked_by: system,
      };
      for (const state of ['active', 'disabled'] as const) {
        await adapters.db.installedApps.transitionStatus(target, { state }, revoked, at);
      }
    },
    unreadable: () =>
      adapters.db.installedApps.transitionStatus(
        target,
        { state: 'active' },
        { state: 'disabled', reason: 'access_lost', disabled_at: at.toISOString(), disabled_by: system },
        at
      ),
    readable: () =>
      adapters.db.installedApps.transitionStatus(
        target,
        { state: 'disabled', reason: 'access_lost' },
        { state: 'active' },
        at
      ),
  };
  await transitions[standing]();
  return (await adapters.db.installedApps.findByAppId(record.app_id)) ?? record;
}

/** The stored bundle must still hash to the hash the install pins; anything else is a server fault. */
async function verifiedDescriptor(record: InstalledApp, adapters: InstalledAppBundleAdapters) {
  const content = await adapters.db.installedAppBundles.findContentByHash(record.bundle_hash);
  if (!content) throw new Error(`Bundle ${record.bundle_hash} of install ${record.app_id} is missing`);
  const descriptor = toBundleDescriptor(record, content);
  const read = await readAppBundle(descriptor);
  if (read.status !== 'ok') {
    throw new Error(`Bundle ${record.bundle_hash} failed verification (${read.status}): ${read.issues.join('; ')}`);
  }
  return read.bundle;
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
  if (!(await enforceInstalledAppsSetting(userId, adapters))) {
    throw new ForbiddenError('Installed apps are turned off for your organization');
  }
  const current = record.status.state === 'revoked' ? record : await syncWithArtifact(record, adapters);
  if (current.status.state !== 'active') throw new ForbiddenError(`This app is ${current.status.state}`);

  const bundle = await verifiedDescriptor(current, adapters);
  const downloads = await Promise.all(
    bundle.files.map(async file => ({
      path: file.path,
      url: await adapters.storage.signedGetUrl(
        bundleFileKey(file.hash),
        APP_BUNDLE_DOWNLOAD_TTL_SECONDS,
        file.content_type
      ),
    }))
  );
  const expiresAt = new Date(currentTime(adapters).getTime() + APP_BUNDLE_DOWNLOAD_TTL_SECONDS * 1000);
  return AppBundleFetchResponseSchema.parse({ bundle, downloads, expires_at: expiresAt.toISOString() });
}
