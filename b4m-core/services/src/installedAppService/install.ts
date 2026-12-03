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
import { currentTime, type ArtifactSourceKind, type InstalledAppCoreAdapters } from './adapters';
import { buildAppBundle, releaseAppBundle, type BuildAppBundleAdapters } from './bundle';
import { assertGrantsPermitted, installOrganizationId, settleConsent } from './capabilityPolicy';
import { installedAppsGate, installedAppsOffMessage } from './featureGate';
import { mintAppId } from './mintAppId';

export type InstallAppAdapters = InstalledAppCoreAdapters &
  BuildAppBundleAdapters & {
    db: { artifactContents: Pick<IArtifactContentRepository, 'findByArtifactVersion'> };
  };

const ALREADY_INSTALLED = 'This artifact is already installed; revoke the existing install first';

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

function buildableKind(type: string): ArtifactSourceKind | null {
  return type === 'html' || type === 'react' ? type : null;
}

/**
 * Installs one artifact version as an app for the caller (installAppContract): checks read access,
 * the setting for the install's scope, the machine-tier rule, the one-live-install rule and the
 * per-user install limit, builds (or reuses) the owner's bundle, then records the consent. Throws
 * the contract's 403/404/409/400/422. A bundle built for an install that then fails is released.
 */
export async function install(
  userId: string,
  request: InstallAppRequest,
  adapters: InstallAppAdapters
): Promise<InstalledApp> {
  const { artifact_id: artifactId, artifact_version: version, grants } = InstallAppRequestSchema.parse(request);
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
  if ((await adapters.db.installedApps.countLiveByOwner(userId)) >= MAX_LIVE_INSTALLS_PER_USER) {
    throw new ConflictError(`You can have at most ${MAX_LIVE_INSTALLS_PER_USER} installed apps; revoke one first`);
  }
  const kind = buildableKind(artifact.type);
  if (!kind) throw new UnprocessableEntityError(`A ${artifact.type} artifact cannot be installed as an app`);

  const source = { ownerId: userId, artifactId: artifact.id, artifactVersion: version };
  const buildInput = { kind, source: content.content, title: artifact.title, description: artifact.description };
  const bundle = await buildAppBundle(source, buildInput, adapters);
  let inserted = false;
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
      grants: consent.grants,
      declined: consent.declined,
      status: { state: 'active' },
      created_at: at.toISOString(),
      updated_at: at.toISOString(),
    };
    if ((await adapters.db.installedApps.insert(record)) === 'duplicate') throw new ConflictError(ALREADY_INSTALLED);
    inserted = true;
    // A release that raced this install (the previous install of this version being revoked) may
    // have removed the bundle after it was looked up; building again restores it.
    await buildAppBundle(source, buildInput, adapters);
    return record;
  } catch (error) {
    if (inserted) throw error;
    try {
      await releaseAppBundle(source, adapters);
    } catch (releaseError) {
      throw new AggregateError([error, releaseError], 'Install failed and its bundle could not be released');
    }
    throw error;
  }
}
