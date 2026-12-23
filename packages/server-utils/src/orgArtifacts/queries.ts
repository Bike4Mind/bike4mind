import {
  ORG_ARTIFACT_PAGE_SIZE,
  organizationMemberRole,
  resolveOrgArtifactRole,
  type IOrganizationDocument,
  type IUserDocument,
  type OrgArtifactAccessResponse,
  type OrgArtifactListResponse,
  type OrgArtifactPreviewResponse,
  type OrgArtifactReadResponse,
  type OrgArtifactRole,
  type OrgArtifactSummary,
} from '@bike4mind/common';
import { OrgArtifactModel, type IOrgArtifact } from '@bike4mind/database/models/content/OrgArtifactModel';
import { OrgArtifactRoleModel } from '@bike4mind/database/models/content/OrgArtifactRoleModel';
import { OrgArtifactVersionModel } from '@bike4mind/database/models/content/OrgArtifactVersionModel';
import { organizationRepository } from '@bike4mind/database/models/infra/admin/OrganizationModel';
import type { QueryFilter } from 'mongoose';
import { NotFoundError } from '../utils/errors';
import {
  isAccountActive,
  isOrgArtifactSharingOn,
  loadLiveOrgArtifactAccess,
  loadOrgArtifactAccess,
  loadSharingOrganization,
  orgArtifactNotFound,
} from './access';
import { orgArtifactEraseCutoff } from './changes';
import { prepareOrgArtifactFrame } from './orgArtifactHtml';
import { loadPeople, UNKNOWN_PERSON } from './people';
import { refusingTooComplex, readOrgArtifactSource, type OrgArtifactSource } from './source';

type Accessible = { artifact: IOrgArtifact; organization: IOrganizationDocument; role: OrgArtifactRole };

async function summarize(rows: Accessible[]): Promise<OrgArtifactSummary[]> {
  if (rows.length === 0) return [];
  const current = await OrgArtifactVersionModel.find({
    $or: rows.map(({ artifact }) => ({ orgArtifactId: String(artifact._id), version: artifact.currentVersion })),
  })
    .select('orgArtifactId createdBy createdAt')
    .lean();
  const currentById = new Map(current.map(row => [row.orgArtifactId, row]));
  const people = await loadPeople(current.flatMap(row => (row.createdBy ? [row.createdBy] : [])));
  return rows.map(({ artifact, organization, role }) => {
    const version = currentById.get(String(artifact._id));
    return {
      id: String(artifact._id),
      title: artifact.title,
      organization: { id: organization.id, name: organization.name },
      role,
      currentVersion: artifact.currentVersion,
      updatedAt: (version?.createdAt ?? artifact.updatedAt).toISOString(),
      updatedBy: (version?.createdBy && people.get(version.createdBy)) || null,
      deletedAt: artifact.deletedAt?.toISOString() ?? null,
    };
  });
}

/**
 * Copies the caller can open, across every organization they belong to, or a 404 when sharing is off
 * everywhere and there is nothing to read or restore. `deleted` lists the ones they can still restore instead.
 */
export async function listOrgArtifacts(
  user: IUserDocument,
  { page, deleted }: { page: number; deleted: boolean }
): Promise<OrgArtifactListResponse> {
  const isActive = isAccountActive(user);
  const organizationIds = isActive ? await organizationRepository.findMembershipOrgIds(user.id) : [];
  const organizations = (await Promise.all(organizationIds.map(id => organizationRepository.findById(id)))).filter(
    (organization): organization is IOrganizationDocument => !!organization && !organization.personal
  );
  const isOn = await Promise.all(organizations.map(organization => isOrgArtifactSharingOn(user, organization.id)));
  const organizationById = new Map(organizations.map(organization => [organization.id, organization]));

  const managedIds = organizations
    .filter(organization => {
      const teamRole = organizationMemberRole(organization, user.id);
      return teamRole === 'owner' || teamRole === 'manager';
    })
    .map(organization => organization.id);
  const memberRoles = await OrgArtifactRoleModel.find({
    userId: user.id,
    organizationId: { $in: [...organizationById.keys()] },
  })
    .select('orgArtifactId role')
    .lean();
  const roleById = new Map(memberRoles.map(row => [row.orgArtifactId, row.role]));

  // Narrows the page only. resolveOrgArtifactRole below decides what is returned.
  const filterFor = (onlyDeleted: boolean): QueryFilter<IOrgArtifact> => ({
    organizationId: { $in: [...organizationById.keys()] },
    deletedAt: onlyDeleted ? { $gte: orgArtifactEraseCutoff() } : null,
    $or: [
      { organizationId: { $in: managedIds } },
      { _id: { $in: memberRoles.filter(row => !onlyDeleted || row.role === 'manage').map(row => row.orgArtifactId) } },
      ...(onlyDeleted ? [] : [{ everyoneRole: { $ne: null } }]),
    ],
  });
  const found = await OrgArtifactModel.find(filterFor(deleted))
    .sort({ updatedAt: -1, _id: -1 })
    .skip((page - 1) * ORG_ARTIFACT_PAGE_SIZE)
    .limit(ORG_ARTIFACT_PAGE_SIZE + 1)
    .lean<IOrgArtifact[]>();

  const rows = found.slice(0, ORG_ARTIFACT_PAGE_SIZE).flatMap(artifact => {
    const organization = organizationById.get(artifact.organizationId);
    if (!organization) return [];
    const role = resolveOrgArtifactRole({
      user: { id: user.id, isAccountActive: isActive },
      organization,
      artifact,
      memberRole: roleById.get(String(artifact._id)),
    });
    return role ? [{ artifact, organization, role }] : [];
  });
  const sharable = organizations.filter((_, index) => isOn[index]);
  // The list is also the way to the deleted copies, so it stays while there is one to restore.
  if (sharable.length === 0 && rows.length === 0 && (deleted || !(await OrgArtifactModel.exists(filterFor(true)))))
    throw new NotFoundError('Not found');
  return {
    organizations: sharable.map(({ id, name }) => ({ id, name })),
    items: await summarize(rows),
    hasMore: found.length > ORG_ARTIFACT_PAGE_SIZE,
  };
}

/** The current version for anyone with access; an earlier one needs edit, and a deleted copy manage. */
export async function readOrgArtifact(
  user: IUserDocument,
  id: string,
  requestedVersion?: number
): Promise<OrgArtifactReadResponse> {
  const access = await loadOrgArtifactAccess(user, id, 'view');
  const { artifact, organization, role } = access;
  if (artifact.deletedAt && artifact.deletedAt < orgArtifactEraseCutoff()) throw orgArtifactNotFound();
  const version = requestedVersion ?? artifact.currentVersion;
  if (version !== artifact.currentVersion && role === 'view') throw orgArtifactNotFound();
  const stored = await OrgArtifactVersionModel.findOne({ orgArtifactId: String(artifact._id), version }).lean();
  if (!stored) throw orgArtifactNotFound();
  const [summary] = await summarize([access]);
  return {
    artifact: summary,
    isSharingOn: await isOrgArtifactSharingOn(user, organization.id),
    version,
    document: refusingTooComplex(() => prepareOrgArtifactFrame(stored.content)),
  };
}

/** Shows one of the caller's own artifacts as the organization would see it. Saves nothing. */
export async function previewOrgArtifact(
  user: IUserDocument,
  { organizationId, ...source }: OrgArtifactSource & { organizationId: string }
): Promise<OrgArtifactPreviewResponse> {
  const organization = await loadSharingOrganization(user, organizationId);
  const { html, notes } = await readOrgArtifactSource(user, source, organization.id);
  return { document: refusingTooComplex(() => prepareOrgArtifactFrame(html)), notes };
}

export async function readOrgArtifactAccess(user: IUserDocument, id: string): Promise<OrgArtifactAccessResponse> {
  const { artifact, organization } = await loadLiveOrgArtifactAccess(user, id, 'manage');
  const rows = await OrgArtifactRoleModel.find({ orgArtifactId: String(artifact._id) }).lean();
  const roleByUser = new Map(rows.map(row => [row.userId, row.role]));
  const memberIds = [...new Set([organization.userId, ...organization.users.map(member => member.userId)])];
  const people = await loadPeople(memberIds);
  return {
    everyoneRole: artifact.everyoneRole,
    members: memberIds.flatMap(memberId => {
      const teamRole = organizationMemberRole(organization, memberId);
      if (!teamRole) return [];
      return [
        {
          id: memberId,
          name: people.get(memberId)?.name ?? UNKNOWN_PERSON,
          role: roleByUser.get(memberId) ?? null,
          alwaysManages: teamRole === 'owner' || teamRole === 'manager',
        },
      ];
    }),
  };
}
