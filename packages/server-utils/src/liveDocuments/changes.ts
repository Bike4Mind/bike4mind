import {
  LIVE_DOCUMENT_RESTORE_DAYS,
  ORG_ARTIFACT_ROLES,
  organizationMemberRole,
  type IUserDocument,
  type LiveDocumentAccessChange,
  type LiveDocumentCreateResponse,
  type OrgArtifactRole,
} from '@bike4mind/common';
import { LiveDocumentModel, type ILiveDocument } from '@bike4mind/database/models/content/LiveDocumentModel';
import {
  LiveDocumentRoleModel,
  liveDocumentRoleRepository,
} from '@bike4mind/database/models/content/LiveDocumentRoleModel';
import { holdOrganization } from '@bike4mind/database/models/content/organizationHold';
import type { OrganizationAuditAction } from '@bike4mind/database/models/infra/admin/OrganizationAuditEventModel';
import { withTransaction } from '@bike4mind/db-core';
import type { ClientSession, UpdateQuery } from 'mongoose';
import { BadRequestError } from '../utils/errors';
import { recordOrganizationAuditEvent } from '../utils/organizationAudit';
import {
  assertLiveDocumentsOn,
  liveDocumentNotFound,
  loadCreatingOrganization,
  loadLiveDocumentAccess,
  type LiveDocumentAccess,
} from './access';

const DAY_MS = 86_400_000;

export const liveDocumentEraseCutoff = (now = new Date()) =>
  new Date(now.getTime() - LIVE_DOCUMENT_RESTORE_DAYS * DAY_MS);

const audit = (
  user: { id: string },
  document: { id: string; organizationId: string },
  action: Extract<OrganizationAuditAction, `live_document.${string}`>,
  detail?: string
) =>
  recordOrganizationAuditEvent({
    organizationId: document.organizationId,
    actorUserId: user.id,
    action,
    targetId: detail ? `${document.id}:${detail}` : document.id,
  });

type Change = LiveDocumentAccess & {
  id: string;
  session: ClientSession;
  record: (action: Parameters<typeof audit>[2], detail?: string) => Promise<unknown>;
};

/**
 * Run one change with the access read, and the organization held, inside its transaction, so it cannot
 * commit on access that just ended.
 */
async function changeDocument(
  user: IUserDocument,
  documentId: string,
  { required, includeDeleted }: { required: OrgArtifactRole; includeDeleted?: boolean },
  work: (change: Change) => Promise<void>
): Promise<void> {
  await withTransaction(async session => {
    const access = await loadLiveDocumentAccess(user, documentId, required, { includeDeleted });
    const { organizationId } = access.document;
    if (!(await holdOrganization(organizationId, session))) throw liveDocumentNotFound();
    const id = String(access.document._id);
    await work({
      ...access,
      id,
      session,
      record: (action, detail) => audit(user, { id, organizationId }, action, detail),
    });
  });
}

/** For changes that leave the title and content alone, so `updatedAt` keeps saying when those changed. */
const setWithoutTouching = (
  { document, session }: Pick<Change, 'document' | 'session'>,
  fields: UpdateQuery<ILiveDocument>['$set']
) =>
  LiveDocumentModel.updateOne(
    { _id: document._id },
    { $set: fields },
    { session, runValidators: true, timestamps: false }
  );

export async function createLiveDocument(
  user: IUserDocument,
  { organizationId, title }: { organizationId: string; title: string }
): Promise<LiveDocumentCreateResponse> {
  return withTransaction(async session => {
    const organization = await loadCreatingOrganization(user, organizationId);
    const [document] = await LiveDocumentModel.create(
      [{ organizationId: organization.id, title, createdBy: user.id, everyoneRole: null }],
      { session }
    );
    const created = { id: String(document._id), organizationId: organization.id };
    const isMember = await liveDocumentRoleRepository.setForMember(
      { organizationId: organization.id, documentId: created.id, userId: user.id, role: 'manage' },
      session
    );
    if (!isMember) throw liveDocumentNotFound();
    await audit(user, created, 'live_document.created');
    return { id: created.id };
  });
}

export async function renameLiveDocument(user: IUserDocument, id: string, title: string): Promise<void> {
  await changeDocument(user, id, { required: 'edit' }, async ({ document, organization, session, record }) => {
    await assertLiveDocumentsOn(user, organization);
    if (document.title === title) return;
    await LiveDocumentModel.updateOne({ _id: document._id }, { $set: { title } }, { session, runValidators: true });
    await record('live_document.renamed');
  });
}

const rank = (role: OrgArtifactRole | null) => (role ? ORG_ARTIFACT_ROLES.indexOf(role) : -1);

export async function changeLiveDocumentAccess(
  user: IUserDocument,
  id: string,
  change: LiveDocumentAccessChange
): Promise<void> {
  await changeDocument(user, id, { required: 'manage' }, async current => {
    const { document, organization, session, id: documentId, record } = current;
    const userId = change.target === 'member' ? change.userId.toLowerCase() : null;
    const before = userId ? await liveDocumentRoleRepository.findRole(documentId, userId) : document.everyoneRole;
    if (before === change.role) return;
    // Taking access away always works, so a lapsed plan never leaves a document open to someone.
    if (rank(change.role) > rank(before)) await assertLiveDocumentsOn(user, organization);

    if (change.target === 'everyone') {
      await setWithoutTouching(current, { everyoneRole: change.role });
    } else if (userId && change.role === null) {
      await LiveDocumentRoleModel.deleteOne({ documentId, userId }).session(session);
    } else if (userId && change.role) {
      const teamRole = organizationMemberRole(organization, userId);
      if (teamRole === 'owner' || teamRole === 'manager') {
        throw new BadRequestError('Owners and managers can always manage this.');
      }
      const isMember = await liveDocumentRoleRepository.setForMember(
        { organizationId: document.organizationId, documentId, userId, role: change.role },
        session
      );
      if (!isMember) throw new BadRequestError('Only members of the organization can be given access.');
    }
    await record('live_document.access_changed', `${userId ?? 'everyone'}:${change.role ?? 'none'}`);
  });
}

/** Mark the document deleted. Its access stays stored, so restoring it brings the same people back. */
export async function deleteLiveDocument(user: IUserDocument, id: string): Promise<void> {
  await changeDocument(user, id, { required: 'manage' }, async current => {
    await setWithoutTouching(current, { deletedAt: new Date(), deletedBy: user.id });
    await current.record('live_document.deleted');
  });
}

export async function restoreLiveDocument(user: IUserDocument, id: string): Promise<void> {
  await changeDocument(user, id, { required: 'manage', includeDeleted: true }, async current => {
    const { deletedAt } = current.document;
    if (!deletedAt) return;
    // Past its 30 days it is gone, even if the clean-up has not reached it yet.
    if (deletedAt < liveDocumentEraseCutoff()) throw liveDocumentNotFound();
    // Counts as an edit: with its old date, a files retention policy could erase it again within the hour.
    await LiveDocumentModel.updateOne(
      { _id: current.document._id },
      { $set: { deletedAt: null, deletedBy: null } },
      { session: current.session, runValidators: true }
    );
    await current.record('live_document.restored');
  });
}
