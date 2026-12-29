import {
  ConflictError,
  ForbiddenError,
  InstallAppRequestSchema,
  NotFoundError,
  UnprocessableEntityError,
  type IArtifactContentRepository,
  type IArtifactDocument,
  type InstallAppRequest,
  type InstalledApp,
} from '@bike4mind/common';
import { canUserReadArtifact } from '../artifactService/get';
import { currentTime, type AppBundleSource, type InstalledAppCoreAdapters, type StoredAppBundle } from './adapters';
import {
  buildableKind,
  buildAppBundle,
  releaseAppBundle,
  repinInstall,
  type AppBundleInput,
  type BuildAppBundleAdapters,
} from './bundle';
import { assertGrantsPermitted, installOrganizationId, settleConsent } from './capabilityPolicy';
import { installedAppsGate, installedAppsOffMessage } from './featureGate';
import { mintAppId } from './mintAppId';

export type InstallAppAdapters = InstalledAppCoreAdapters &
  BuildAppBundleAdapters & {
    db: { artifactContents: Pick<IArtifactContentRepository, 'findByArtifactVersion'> };
  };

const ALREADY_INSTALLED = 'This artifact is already installed; uninstall the existing one first';

/** Most live (active or disabled) installs one user may hold. */
export const MAX_LIVE_INSTALLS_PER_USER = 100;

/** Missing, deleted and unreadable all read as missing, so a probe learns nothing about the artifact. */
export async function findReadableArtifact(
  userId: string,
  artifactId: string,
  adapters: Pick<InstalledAppCoreAdapters, 'db'>
): Promise<IArtifactDocument | null> {
  const artifact = await adapters.db.artifacts.findOne({ id: artifactId });
  if (!artifact || artifact.deletedAt || !canUserReadArtifact(userId, artifact)) return null;
  return artifact;
}

/**
 * Installs one artifact version as an app for the caller (installAppContract): checks read access,
 * the setting for the install's scope, the machine-tier rule, the one-live-install rule and the
 * per-user install limit, builds (or reuses) the owner's bundle, then records the consent. Throws
 * the contract's 403/404/409/400/422. An install that fails after storing its record deletes it, and
 * a bundle built for a failed install is released, as is an install whose artifact was deleted or
 * became unreadable before it finished. The returned record pins the bundle it stored.
 */
export async function install(
  userId: string,
  request: InstallAppRequest,
  adapters: InstallAppAdapters
): Promise<InstalledApp> {
  const {
    artifact_id: artifactId,
    artifact_version: version,
    grants,
    name,
    icon,
  } = InstallAppRequestSchema.parse(request);
  const memberOrgIds = await adapters.organizations.findMembershipOrgIds(userId);
  const artifact = await findReadableArtifact(userId, artifactId, adapters);
  const content = artifact && (await adapters.db.artifactContents.findByArtifactVersion(artifact.id, version));
  if (!artifact || !content) throw new NotFoundError('Artifact version not found');

  const organizationId = installOrganizationId(artifact, memberOrgIds);
  const gate = await installedAppsGate(userId, organizationId, adapters);
  if (!gate.enabled) throw new ForbiddenError(installedAppsOffMessage(gate.reason));

  assertGrantsPermitted(grants, userId, artifact, memberOrgIds);
  if (await adapters.db.installedApps.findLiveByOwnerAndArtifact(userId, artifact.id)) {
    throw new ConflictError(ALREADY_INSTALLED);
  }
  // A soft cap: concurrent installs of different artifacts can each pass the count before inserting.
  // The install rate limit keeps the overshoot to a handful.
  if ((await adapters.db.installedApps.countLiveByOwner(userId)) >= MAX_LIVE_INSTALLS_PER_USER) {
    throw new ConflictError(`You can have at most ${MAX_LIVE_INSTALLS_PER_USER} installed apps; uninstall one first`);
  }
  const kind = buildableKind(artifact.type);
  if (!kind) throw new UnprocessableEntityError(`A ${artifact.type} artifact cannot be installed as an app`);

  const source = { ownerId: userId, artifactId: artifact.id, artifactVersion: version };
  const buildInput = {
    kind,
    source: content.content,
    title: name ?? artifact.title,
    description: artifact.description,
  };
  const bundle = await buildAppBundle(source, buildInput, adapters);
  let inserted: InstalledApp | null = null;
  try {
    const at = currentTime(adapters);
    const consent = settleConsent({
      grants,
      manifest: bundle.content.manifest,
      actor: { kind: 'user', user_id: userId },
      bundleHash: bundle.hash,
      at,
    });
    const record: InstalledApp = {
      app_id: mintAppId(),
      owner_id: userId,
      organization_id: organizationId,
      artifact_id: artifact.id,
      artifact_version: version,
      bundle_hash: bundle.hash,
      name: bundle.content.manifest.name,
      ...(bundle.content.manifest.description === undefined
        ? {}
        : { description: bundle.content.manifest.description }),
      ...(icon === undefined ? {} : { icon }),
      grants: consent.grants,
      declined: consent.declined,
      status: { state: 'active' },
      created_at: at.toISOString(),
      updated_at: at.toISOString(),
    };
    if ((await adapters.db.installedApps.insert(record)) === 'duplicate') throw new ConflictError(ALREADY_INSTALLED);
    inserted = record;
    const pinned = await revalidatePin(record, bundle, source, buildInput, adapters);
    // Deletion marks the artifact before retiring its installs (retireArtifactInstalls), so a re-read
    // that still finds it readable means retirement will see every write above; otherwise roll back.
    if (!(await findReadableArtifact(userId, artifactId, adapters)))
      throw new NotFoundError('Artifact version not found');
    return pinned;
  } catch (error) {
    try {
      // Without its record a retry is a fresh install, not a 409 against an install that cannot launch.
      if (inserted) await adapters.db.installedApps.deleteByAppId(inserted.app_id);
      await releaseAppBundle(source, adapters);
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Install failed and could not be rolled back');
    }
    throw error;
  }
}

/**
 * Runs after the install's pin is stored: a release that claimed the bundle before it could see the
 * pin may be deleting its files (bundle.ts releaseAppBundle). If the bundle is no longer the ready
 * generation this install built or reused, it builds (or adopts) the current one, which no release
 * can claim without seeing the pin, and moves the install to that bundle's hash.
 */
async function revalidatePin(
  record: InstalledApp,
  bundle: StoredAppBundle,
  source: AppBundleSource,
  buildInput: AppBundleInput,
  adapters: InstallAppAdapters
): Promise<InstalledApp> {
  const current = await adapters.db.installedAppBundles.findBySource(source);
  if (current?.state === 'ready' && current.generation === bundle.generation) return record;
  const rebuilt = await buildAppBundle(source, buildInput, adapters);
  return repinInstall(record, rebuilt, adapters);
}
