import {
  appCapabilityTier,
  appGrantCovers,
  BadRequestError,
  ForbiddenError,
  type AppActor,
  type AppCapabilityDecline,
  type AppCapabilityGrant,
  type AppCapabilityRequest,
  type AppContentHash,
  type AppGrantedCapability,
  type AppManifest,
} from '@bike4mind/common';

/** The artifact fields that decide where an install belongs and how far it may reach. */
export type ArtifactProvenance = { userId: string; organizationId?: string | null };

function isSameOrganization(artifact: ArtifactProvenance, memberOrgIds: readonly string[]): boolean {
  return Boolean(artifact.organizationId) && memberOrgIds.includes(artifact.organizationId as string);
}

/**
 * The machine tier (running programs, file access) is only for an artifact the caller owns or one
 * that belongs to an organization the caller is a member of; never for anyone else's artifact,
 * public or shared.
 */
export function mayGrantMachineCapabilities(
  callerId: string,
  artifact: ArtifactProvenance,
  memberOrgIds: readonly string[]
): boolean {
  return artifact.userId === callerId || isSameOrganization(artifact, memberOrgIds);
}

export function assertGrantsPermitted(
  grants: readonly AppGrantedCapability[],
  callerId: string,
  artifact: ArtifactProvenance,
  memberOrgIds: readonly string[]
): void {
  const machineGrants = grants.filter(grant => appCapabilityTier(grant) === 'machine');
  if (machineGrants.length === 0 || mayGrantMachineCapabilities(callerId, artifact, memberOrgIds)) return;
  throw new ForbiddenError(
    `${machineGrants.map(grant => grant.kind).join(', ')} can only be granted to an app built from your own ` +
      'artifact or one that belongs to your organization'
  );
}

/** An install of an organization's artifact belongs to that organization when the caller is a member. */
export function installOrganizationId(artifact: ArtifactProvenance, memberOrgIds: readonly string[]): string | null {
  return isSameOrganization(artifact, memberOrgIds) ? (artifact.organizationId as string) : null;
}

/**
 * The request a grant answers. Same kind, and no broader than asked: a `read_write` file grant does
 * not answer a `read` request, so an app never holds more than its manifest asks for.
 */
function requestAnsweredBy(grant: AppGrantedCapability, requests: readonly AppCapabilityRequest[]) {
  return requests.find(
    request =>
      appGrantCovers(grant, request) &&
      !(grant.kind === 'file_system' && request.kind === 'file_system' && grant.access !== request.access)
  );
}

export type SettledConsent = { grants: AppCapabilityGrant[]; declined: AppCapabilityDecline[] };

/**
 * Records the user's answer to the manifest: each grant must answer one of its requests (else
 * 400), and every request no grant answers is recorded as declined.
 */
export function settleConsent(input: {
  grants: readonly AppGrantedCapability[];
  manifest: AppManifest;
  actor: AppActor;
  bundleHash: AppContentHash;
  at: Date;
}): SettledConsent {
  const at = input.at.toISOString();
  const requests = input.manifest.capabilities;
  const unanswered = input.grants.filter(grant => !requestAnsweredBy(grant, requests));
  if (unanswered.length > 0) {
    throw new BadRequestError(`The app does not request: ${unanswered.map(grant => grant.kind).join(', ')}`);
  }
  const answered = new Set(input.grants.map(grant => requestAnsweredBy(grant, requests)));
  return {
    grants: input.grants.map(capability => ({
      capability,
      granted_at: at,
      granted_by: input.actor,
      bundle_hash: input.bundleHash,
    })),
    declined: requests
      .filter(request => !answered.has(request))
      .map(capability => ({ capability, declined_at: at, bundle_hash: input.bundleHash })),
  };
}
