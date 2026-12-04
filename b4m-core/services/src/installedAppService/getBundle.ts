import {
  AppBundleFetchResponseSchema,
  ForbiddenError,
  UnprocessableEntityError,
  readAppBundle,
  type AppBundleDescriptor,
  type AppBundleFetchResponse,
  type InstalledApp,
  type InstalledAppStatus,
} from '@bike4mind/common';
import { canUserReadArtifact } from '../artifactService/get';
import { currentTime, type AppBundleSource, type InstalledAppCoreAdapters, type StoredAppBundle } from './adapters';
import { buildableKind, buildAppBundle, bundleFileKey, repinInstall, toBundleDescriptor } from './bundle';
import { applyInstalledAppsGate, installedAppsGate, installedAppsOffMessage } from './featureGate';
import type { InstallAppAdapters } from './install';
import { afterInstallRevoked, findOwnedInstall } from './revoke';

/** Lifetime of the download URLs, in seconds. Long enough for a slow link to fetch 1000 files. */
export const APP_BUNDLE_DOWNLOAD_TTL_SECONDS = 15 * 60;

/** Rebuilding a released or replaced bundle needs what an install needs. */
export type GetAppBundleAdapters = InstallAppAdapters;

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

const BUNDLE_UNAVAILABLE = "This app's pinned version can no longer be built";

/** Each attempt is lost only to a concurrent rebuild or release of the same bundle. */
const MAX_FETCH_ATTEMPTS = 3;

type PinnedBundle = { record: InstalledApp; stored: StoredAppBundle; descriptor: AppBundleDescriptor };

function sourceOf(record: InstalledApp): AppBundleSource {
  return { ownerId: record.owner_id, artifactId: record.artifact_id, artifactVersion: record.artifact_version };
}

async function verify(record: InstalledApp, stored: StoredAppBundle) {
  return readAppBundle(toBundleDescriptor(record, stored.content));
}

/**
 * Rebuilds the install's bundle from its pinned artifact version, named as the install is so the
 * manifest matches what was pinned, and moves the install to the result. A pinned version that is
 * gone or no longer builds is the contract's 403, not a server fault.
 */
async function rebuildPinned(
  record: InstalledApp,
  discardGeneration: string | undefined,
  adapters: GetAppBundleAdapters
): Promise<{ record: InstalledApp; stored: StoredAppBundle }> {
  const artifact = await adapters.db.artifacts.findOne({ id: record.artifact_id });
  const content =
    artifact && (await adapters.db.artifactContents.findByArtifactVersion(artifact.id, record.artifact_version));
  const kind = artifact && buildableKind(artifact.type);
  if (!artifact || !content || !kind) throw new ForbiddenError(BUNDLE_UNAVAILABLE);
  const input = { kind, source: content.content, title: record.name, description: artifact.description };
  try {
    const stored = await buildAppBundle(sourceOf(record), input, adapters, { discardGeneration });
    return { record: await repinInstall(record, stored, adapters), stored };
  } catch (error) {
    if (error instanceof UnprocessableEntityError) throw new ForbiddenError(BUNDLE_UNAVAILABLE);
    throw error;
  }
}

/**
 * The ready bundle the install pins, verified against its hash. A bundle that is missing, being
 * released, of another hash or failing verification is rebuilt from the pinned version rather than
 * served or reported as a server fault. Null when a concurrent repin moved the install meanwhile.
 */
async function pinnedBundle(record: InstalledApp, adapters: GetAppBundleAdapters): Promise<PinnedBundle | null> {
  const found = await adapters.db.installedAppBundles.findBySource(sourceOf(record));
  let discardGeneration: string | undefined;
  if (found?.state === 'ready' && found.hash === record.bundle_hash) {
    const read = await verify(record, found);
    if (read.status === 'ok') return { record, stored: found, descriptor: read.bundle };
    discardGeneration = found.generation;
  }
  const rebuilt = await rebuildPinned(record, discardGeneration, adapters);
  if (rebuilt.record.bundle_hash !== rebuilt.stored.hash) return null;
  const read = await verify(rebuilt.record, rebuilt.stored);
  if (read.status !== 'ok') {
    throw new Error(
      `Rebuilt bundle ${rebuilt.stored.hash} failed verification (${read.status}): ${read.issues.join('; ')}`
    );
  }
  return { record: rebuilt.record, stored: rebuilt.stored, descriptor: read.bundle };
}

async function stillServed(pinned: PinnedBundle, adapters: GetAppBundleAdapters): Promise<boolean> {
  const current = await adapters.db.installedAppBundles.findBySource(sourceOf(pinned.record));
  return current?.state === 'ready' && current.generation === pinned.stored.generation;
}

/**
 * The pinned bundle of an active install and short-lived download URLs for its files
 * (getInstalledAppBundleContract). This is the launch-time check: it applies the organization
 * setting and the artifact's standing first, and refuses (403) unless the install is still active.
 * The URLs are only returned once the bundle record is confirmed still ready in the generation they
 * point into, since a release deletes a generation's files only after claiming its record.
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
  let current = synced.record;
  if (current.status.state !== 'active') throw new ForbiddenError(`This app is ${current.status.state}`);

  for (let attempt = 0; attempt < MAX_FETCH_ATTEMPTS; attempt += 1) {
    const pinned = await pinnedBundle(current, adapters);
    if (!pinned) {
      current = (await adapters.db.installedApps.findByAppId(current.app_id)) ?? current;
      continue;
    }
    current = pinned.record;
    const downloads = await Promise.all(
      pinned.descriptor.files.map(async file => ({
        path: file.path,
        url: await adapters.storage.signedDownloadUrl(
          bundleFileKey(current.owner_id, pinned.stored, file),
          APP_BUNDLE_DOWNLOAD_TTL_SECONDS
        ),
      }))
    );
    if (!(await stillServed(pinned, adapters))) continue;
    const expiresAt = new Date(currentTime(adapters).getTime() + APP_BUNDLE_DOWNLOAD_TTL_SECONDS * 1000);
    return AppBundleFetchResponseSchema.parse({
      bundle: pinned.descriptor,
      downloads,
      expires_at: expiresAt.toISOString(),
    });
  }
  throw new Error(`The bundle of install ${current.app_id} kept changing while fetching it`);
}
