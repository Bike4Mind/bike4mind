import {
  orgArtifactRoleAtLeast,
  resolveOrgArtifactRole,
  type IOrganizationDocument,
  type IUserDocument,
  type OrgArtifactRole,
} from '@bike4mind/common';
import { OrgArtifactModel, type IOrgArtifact } from '@bike4mind/database/models/content/OrgArtifactModel';
import { orgArtifactRoleRepository } from '@bike4mind/database/models/content/OrgArtifactRoleModel';
import { adminSettingsRepository } from '@bike4mind/database/models/infra/ops/AdminSettingsModel';
import { organizationRepository } from '@bike4mind/database/models/infra/admin/OrganizationModel';
import { scopedSettingsRepository } from '@bike4mind/database/models/infra/ops/ScopedSettingModel';
import * as scopedSettingsService from '@bike4mind/services/settings';
import { accountBlockReasons, isPersonaExpired } from '@bike4mind/services/userService/accountState';
import { isAccountDeletionPending } from '../auth/deletionPendingGate';
import { isFeatureEnabled } from '../middlewares/featureFlag';
import { ForbiddenError, NotFoundError } from '../utils/errors';
import { isValidObjectId } from '../utils/objectId';

export type OrgArtifactAccess = {
  artifact: IOrgArtifact;
  organization: IOrganizationDocument;
  role: OrgArtifactRole;
};

/** One answer for missing, deleted and not allowed, so an id cannot be probed. */
export const orgArtifactNotFound = () => new NotFoundError('Artifact not found');

export const isAccountActive = (user: IUserDocument): boolean =>
  accountBlockReasons(user).length === 0 && !isPersonaExpired(user) && !isAccountDeletionPending(user);

/** Whether one organization may share and update artifacts now. Read failures throw. */
export async function isOrgArtifactSharingOn(user: { id: string }, organizationId: string): Promise<boolean> {
  if (!(await isFeatureEnabled('EnableArtifacts'))) return false;
  const setting = await scopedSettingsService.resolveScopedSetting(
    'EnableOrgArtifacts',
    scopedSettingsService.scopeForCaller({ userId: user.id, organizationId }),
    { adminSettings: adminSettingsRepository, scopedSettings: scopedSettingsRepository },
    { readFailureMode: 'throw' }
  );
  return setting.value === true;
}

/**
 * The caller's access to one organization artifact, or a 404. Inside a transaction it reads that
 * transaction's snapshot, so a mutation re-runs it there rather than trusting an earlier answer.
 */
export async function loadOrgArtifactAccess(
  user: IUserDocument,
  orgArtifactId: unknown,
  required: OrgArtifactRole
): Promise<OrgArtifactAccess> {
  if (!isValidObjectId(orgArtifactId)) throw orgArtifactNotFound();
  const artifact = await OrgArtifactModel.findById(orgArtifactId).lean<IOrgArtifact>();
  if (!artifact) throw orgArtifactNotFound();
  const organization = await organizationRepository.findById(artifact.organizationId);
  const memberRole = await orgArtifactRoleRepository.findRole(String(artifact._id), user.id);
  const role = resolveOrgArtifactRole({
    user: { id: user.id, isAccountActive: isAccountActive(user) },
    organization,
    artifact,
    memberRole,
  });
  if (!organization || !role || !orgArtifactRoleAtLeast(role, required)) throw orgArtifactNotFound();
  return { artifact, organization, role };
}

/** `loadOrgArtifactAccess` for an artifact that is not deleted. */
export async function loadLiveOrgArtifactAccess(
  user: IUserDocument,
  orgArtifactId: unknown,
  required: OrgArtifactRole
): Promise<OrgArtifactAccess> {
  const access = await loadOrgArtifactAccess(user, orgArtifactId, required);
  if (access.artifact.deletedAt) throw orgArtifactNotFound();
  return access;
}

/** The organization a member wants to share with, or a 404 when they cannot or it is not turned on. */
export async function loadSharingOrganization(
  user: IUserDocument,
  organizationId: string
): Promise<IOrganizationDocument> {
  const notFound = () => new NotFoundError('Organization not found');
  if (!isValidObjectId(organizationId)) throw notFound();
  const organization = await organizationRepository.findById(organizationId);
  // The access rule for something open to everyone in the organization is the rule for sharing with it.
  const role = resolveOrgArtifactRole({
    user: { id: user.id, isAccountActive: isAccountActive(user) },
    organization,
    artifact: { organizationId: organization?.id ?? '', everyoneRole: 'view', deletedAt: null },
    memberRole: null,
  });
  if (!organization || !role) throw notFound();
  if (!(await isOrgArtifactSharingOn(user, organization.id))) throw notFound();
  return organization;
}

export async function assertOrgArtifactSharingOn(
  user: { id: string },
  organization: Pick<IOrganizationDocument, 'id' | 'name'>
): Promise<void> {
  if (await isOrgArtifactSharingOn(user, organization.id)) return;
  throw new ForbiddenError(`Sharing is turned off for ${organization.name}. You can still read this.`, {
    errorCode: 'org_artifact_sharing_off',
  });
}
