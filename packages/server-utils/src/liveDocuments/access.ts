import {
  orgArtifactRoleAtLeast,
  resolveOrgArtifactRole,
  type IOrganizationDocument,
  type IUserDocument,
  type LiveDocumentStatus,
  type OrgArtifactRole,
} from '@bike4mind/common';
import { LiveDocumentModel, type ILiveDocument } from '@bike4mind/database/models/content/LiveDocumentModel';
import { liveDocumentRoleRepository } from '@bike4mind/database/models/content/LiveDocumentRoleModel';
import { organizationRepository } from '@bike4mind/database/models/infra/admin/OrganizationModel';
import { adminSettingsRepository } from '@bike4mind/database/models/infra/ops/AdminSettingsModel';
import { scopedSettingsRepository } from '@bike4mind/database/models/infra/ops/ScopedSettingModel';
import * as scopedSettingsService from '@bike4mind/services/settings';
import { getActiveSubscriptionsForOrganization } from '../entitlements/activeSubscriptions';
import { hasPaidSubscription } from '../entitlements/paidStanding';
import { isAccountActive } from '../orgArtifacts/access';
import { ForbiddenError, NotFoundError } from '../utils/errors';
import { isValidObjectId } from '../utils/objectId';

export type LiveDocumentAccess = {
  document: ILiveDocument;
  organization: IOrganizationDocument;
  role: OrgArtifactRole;
};

/** One answer for missing, deleted and not allowed, so an id cannot be probed. */
export const liveDocumentNotFound = () => new NotFoundError('Document not found');

/** Whether an organization's documents can change now. Read failures throw. */
export async function readLiveDocumentStatus(
  user: { id: string },
  organizationId: string
): Promise<LiveDocumentStatus> {
  const setting = await scopedSettingsService.resolveScopedSetting(
    'EnableLiveDocuments',
    scopedSettingsService.scopeForCaller({ userId: user.id, organizationId }),
    { adminSettings: adminSettingsRepository, scopedSettings: scopedSettingsRepository },
    { readFailureMode: 'throw' }
  );
  if (setting.value !== true) return 'turned_off';
  // A self-hosted install sells no plans.
  if (process.env.B4M_SELF_HOST === 'true') return 'on';
  // The organization's plan, never the caller's: an invited member needs no plan of their own, and one
  // person's plan does not cover everyone else.
  return hasPaidSubscription(await getActiveSubscriptionsForOrganization(organizationId)) ? 'on' : 'plan_required';
}

/**
 * The caller's access to one document, or a 404. Inside a transaction it reads that transaction's
 * snapshot, so a mutation re-runs it there rather than trusting an earlier answer.
 */
export async function loadLiveDocumentAccess(
  user: IUserDocument,
  documentId: unknown,
  required: OrgArtifactRole,
  { includeDeleted = false }: { includeDeleted?: boolean } = {}
): Promise<LiveDocumentAccess> {
  if (!isValidObjectId(documentId)) throw liveDocumentNotFound();
  const document = await LiveDocumentModel.findById(documentId).lean<ILiveDocument>();
  if (!document || (document.deletedAt && !includeDeleted)) throw liveDocumentNotFound();
  const organization = await organizationRepository.findById(document.organizationId);
  const memberRole = await liveDocumentRoleRepository.findRole(String(document._id), user.id);
  const role = resolveOrgArtifactRole({
    user: { id: user.id, isAccountActive: isAccountActive(user) },
    organization,
    artifact: document,
    memberRole,
  });
  if (!organization || !role || !orgArtifactRoleAtLeast(role, required)) throw liveDocumentNotFound();
  return { document, organization, role };
}

type NamedOrganization = Pick<IOrganizationDocument, 'id' | 'name'>;

/** Refuse a change while the organization's documents are read-only. */
export async function assertLiveDocumentsOn(user: { id: string }, organization: NamedOrganization): Promise<void> {
  const status = await readLiveDocumentStatus(user, organization.id);
  if (status === 'on') return;
  throw status === 'turned_off'
    ? new ForbiddenError(`Documents are turned off for ${organization.name}. You can still read this.`, {
        errorCode: 'live_documents_off',
      })
    : new ForbiddenError(`${organization.name} needs a paid plan to create or change documents.`, {
        errorCode: 'live_documents_plan_required',
      });
}

/** The organization a member wants to create a document in. A 404 when they cannot, or it is turned off. */
export async function loadCreatingOrganization(
  user: IUserDocument,
  organizationId: string
): Promise<IOrganizationDocument> {
  const notFound = () => new NotFoundError('Organization not found');
  if (!isValidObjectId(organizationId)) throw notFound();
  const organization = await organizationRepository.findById(organizationId);
  // The access rule for something open to everyone in the organization is the rule for creating in it.
  const role = resolveOrgArtifactRole({
    user: { id: user.id, isAccountActive: isAccountActive(user) },
    organization,
    artifact: { organizationId: organization?.id ?? '', everyoneRole: 'view', deletedAt: null },
    memberRole: null,
  });
  if (!organization || !role) throw notFound();
  if ((await readLiveDocumentStatus(user, organization.id)) === 'turned_off') throw notFound();
  await assertLiveDocumentsOn(user, organization);
  return organization;
}
