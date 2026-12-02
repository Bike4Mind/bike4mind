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
import { buildAppBundle, type BuildAppBundleAdapters } from './bundle';
import { assertGrantsPermitted, installOrganizationId, settleConsent } from './capabilityPolicy';
import { installedAppsEnabledFor } from './featureGate';
import { mintAppId } from './mintAppId';

export type InstallAppAdapters = InstalledAppCoreAdapters &
  BuildAppBundleAdapters & {
    db: { artifactContents: Pick<IArtifactContentRepository, 'findByArtifactVersion'> };
  };

const ALREADY_INSTALLED = 'This artifact is already installed; revoke the existing install first';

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
 * Installs one artifact version as an app for the caller (installAppContract): checks the
 * organization setting, read access, the machine-tier rule and the one-live-install rule, builds
 * and stores the bundle, then records the consent. Throws the contract's 403/404/409/400/422.
 */
export async function install(
  userId: string,
  request: InstallAppRequest,
  adapters: InstallAppAdapters
): Promise<InstalledApp> {
  const { artifact_id: artifactId, artifact_version: version, grants } = InstallAppRequestSchema.parse(request);
  const memberOrgIds = await adapters.organizations.findMembershipOrgIds(userId);
  if (!(await installedAppsEnabledFor(userId, memberOrgIds, adapters))) {
    throw new ForbiddenError('Installed apps are turned off for your organization');
  }

  const artifact = await findReadableArtifact(userId, artifactId, adapters);
  const content = artifact && (await adapters.db.artifactContents.findByArtifactVersion(artifact.id, version));
  if (!artifact || !content) throw new NotFoundError('Artifact version not found');

  assertGrantsPermitted(grants, userId, artifact, memberOrgIds);
  if (await adapters.db.installedApps.findLiveByOwnerAndArtifact(userId, artifact.id)) {
    throw new ConflictError(ALREADY_INSTALLED);
  }
  const kind = buildableKind(artifact.type);
  if (!kind) throw new UnprocessableEntityError(`A ${artifact.type} artifact cannot be installed as an app`);

  const bundle = await buildAppBundle(
    { kind, source: content.content, title: artifact.title, description: artifact.description },
    adapters
  );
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
    organization_id: installOrganizationId(artifact, memberOrgIds),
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
  return record;
}
