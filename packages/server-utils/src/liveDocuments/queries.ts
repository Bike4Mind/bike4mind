import {
  LIVE_DOCUMENT_PAGE_SIZE,
  organizationMemberRole,
  resolveOrgArtifactRole,
  type IOrganizationDocument,
  type IUserDocument,
  type LiveDocumentAccessResponse,
  type LiveDocumentListResponse,
  type LiveDocumentReadResponse,
  type LiveDocumentSummary,
} from '@bike4mind/common';
import { LiveDocumentModel, type ILiveDocument } from '@bike4mind/database/models/content/LiveDocumentModel';
import { LiveDocumentRoleModel } from '@bike4mind/database/models/content/LiveDocumentRoleModel';
import { organizationRepository } from '@bike4mind/database/models/infra/admin/OrganizationModel';
import type { QueryFilter } from 'mongoose';
import { isAccountActive } from '../orgArtifacts/access';
import { listMembersWithAccess } from '../orgArtifacts/people';
import { NotFoundError } from '../utils/errors';
import {
  liveDocumentNotFound,
  loadLiveDocumentAccess,
  readLiveDocumentStatus,
  type LiveDocumentAccess,
} from './access';
import { liveDocumentEraseCutoff } from './changes';

const summarize = ({ document, organization, role }: LiveDocumentAccess): LiveDocumentSummary => ({
  id: String(document._id),
  title: document.title,
  organization: { id: organization.id, name: organization.name },
  role,
  updatedAt: document.updatedAt.toISOString(),
  deletedAt: document.deletedAt?.toISOString() ?? null,
});

/**
 * Documents the caller can open, across every organization they belong to, or a 404 when documents are off
 * everywhere and there is nothing to read or restore. `deleted` lists the ones they can still restore instead.
 */
export async function listLiveDocuments(
  user: IUserDocument,
  { page, deleted }: { page: number; deleted: boolean }
): Promise<LiveDocumentListResponse> {
  const isActive = isAccountActive(user);
  const organizationIds = isActive ? await organizationRepository.findMembershipOrgIds(user.id) : [];
  const organizations = (await Promise.all(organizationIds.map(id => organizationRepository.findById(id)))).filter(
    (organization): organization is IOrganizationDocument => !!organization && !organization.personal
  );
  const statuses = await Promise.all(organizations.map(({ id }) => readLiveDocumentStatus(user, id)));
  const organizationById = new Map(organizations.map(organization => [organization.id, organization]));

  const managedIds = organizations
    .filter(organization => {
      const teamRole = organizationMemberRole(organization, user.id);
      return teamRole === 'owner' || teamRole === 'manager';
    })
    .map(organization => organization.id);
  const memberRoles = await LiveDocumentRoleModel.find({
    userId: user.id,
    organizationId: { $in: [...organizationById.keys()] },
  })
    .select('documentId role')
    .lean();
  const roleById = new Map(memberRoles.map(row => [row.documentId, row.role]));

  // Narrows the page only. resolveOrgArtifactRole below decides what is returned.
  const filterFor = (onlyDeleted: boolean): QueryFilter<ILiveDocument> => ({
    organizationId: { $in: [...organizationById.keys()] },
    deletedAt: onlyDeleted ? { $gte: liveDocumentEraseCutoff() } : null,
    $or: [
      { organizationId: { $in: managedIds } },
      { _id: { $in: memberRoles.filter(row => !onlyDeleted || row.role === 'manage').map(row => row.documentId) } },
      ...(onlyDeleted ? [] : [{ everyoneRole: { $ne: null } }]),
    ],
  });
  const found = await LiveDocumentModel.find(filterFor(deleted))
    .sort({ updatedAt: -1, _id: -1 })
    .skip((page - 1) * LIVE_DOCUMENT_PAGE_SIZE)
    .limit(LIVE_DOCUMENT_PAGE_SIZE + 1)
    .lean<ILiveDocument[]>();

  const items = found.slice(0, LIVE_DOCUMENT_PAGE_SIZE).flatMap(document => {
    const organization = organizationById.get(document.organizationId);
    if (!organization) return [];
    const role = resolveOrgArtifactRole({
      user: { id: user.id, isAccountActive: isActive },
      organization,
      artifact: document,
      memberRole: roleById.get(String(document._id)),
    });
    return role ? [summarize({ document, organization, role })] : [];
  });
  const offered = organizations.flatMap(({ id, name }, index) => {
    const status = statuses[index];
    return status === 'turned_off' ? [] : [{ id, name, status }];
  });
  // An empty page is not an empty list: there may be earlier pages, or deleted documents to restore.
  if (offered.length === 0 && items.length === 0) {
    const reachable = await LiveDocumentModel.exists({ $or: [filterFor(false), filterFor(true)] });
    if (!reachable) throw new NotFoundError('Not found');
  }
  return { organizations: offered, items, hasMore: found.length > LIVE_DOCUMENT_PAGE_SIZE };
}

/** Anyone with access can read; a deleted document needs manage, and only while it can be restored. */
export async function readLiveDocument(user: IUserDocument, id: string): Promise<LiveDocumentReadResponse> {
  const access = await loadLiveDocumentAccess(user, id, 'view', { includeDeleted: true });
  const { deletedAt } = access.document;
  if (deletedAt && deletedAt < liveDocumentEraseCutoff()) throw liveDocumentNotFound();
  return { document: summarize(access), status: await readLiveDocumentStatus(user, access.organization.id) };
}

export async function readLiveDocumentAccess(user: IUserDocument, id: string): Promise<LiveDocumentAccessResponse> {
  const { document, organization } = await loadLiveDocumentAccess(user, id, 'manage');
  const rows = await LiveDocumentRoleModel.find({ documentId: String(document._id) }).lean();
  return { everyoneRole: document.everyoneRole, members: await listMembersWithAccess(organization, rows) };
}
