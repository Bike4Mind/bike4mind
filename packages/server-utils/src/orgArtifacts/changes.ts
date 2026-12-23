import {
  ORG_ARTIFACT_MAX_VERSIONS,
  ORG_ARTIFACT_RESTORE_DAYS,
  ORG_ARTIFACT_ROLES,
  organizationMemberRole,
  type IUserDocument,
  type OrgArtifactAccessChange,
  type OrgArtifactChangeResponse,
  type OrgArtifactEveryoneRole,
  type OrgArtifactRole,
} from '@bike4mind/common';
import { OrgArtifactModel, type IOrgArtifact } from '@bike4mind/database/models/content/OrgArtifactModel';
import {
  OrgArtifactRoleModel,
  orgArtifactRoleRepository,
} from '@bike4mind/database/models/content/OrgArtifactRoleModel';
import { OrgArtifactVersionModel } from '@bike4mind/database/models/content/OrgArtifactVersionModel';
import { organizationRepository } from '@bike4mind/database/models/infra/admin/OrganizationModel';
import type { OrganizationAuditAction } from '@bike4mind/database/models/infra/admin/OrganizationAuditEventModel';
import { withTransaction } from '@bike4mind/db-core';
import { checkOrganizationStorageLimit } from '@bike4mind/utils/user';
import type { ClientSession } from 'mongoose';
import { BadRequestError, ConflictError } from '../utils/errors';
import { recordOrganizationAuditEvent } from '../utils/organizationAudit';
import {
  assertOrgArtifactSharingOn,
  loadLiveOrgArtifactAccess,
  loadOrgArtifactAccess,
  loadSharingOrganization,
  orgArtifactNotFound,
} from './access';
import { loadPeople, UNKNOWN_PERSON } from './people';
import { readOrgArtifactSource, type OrgArtifactSource } from './source';
import { deleteOrgArtifactVersions } from './versions';

const DAY_MS = 86_400_000;

const audit = (
  user: { id: string },
  artifact: { id: string; organizationId: string },
  action: OrganizationAuditAction,
  detail?: string
) =>
  recordOrganizationAuditEvent({
    organizationId: artifact.organizationId,
    actorUserId: user.id,
    action,
    targetId: detail ? `${artifact.id}:${detail}` : artifact.id,
  });

/** Every change to a stored copy holds its organization, so it cannot commit on access that just ended. */
async function holdOrganization(organizationId: string, session: ClientSession): Promise<void> {
  if (!(await orgArtifactRoleRepository.holdOrganization(organizationId, session))) throw orgArtifactNotFound();
}

type NewVersion = { version: number; content: string; contentSize: number };

/** Save a version and charge its bytes. */
async function saveVersion(
  user: { id: string },
  artifact: { id: string; organizationId: string },
  { version, content, contentSize }: NewVersion,
  session: ClientSession
): Promise<void> {
  await OrgArtifactVersionModel.create(
    [
      {
        orgArtifactId: artifact.id,
        organizationId: artifact.organizationId,
        version,
        content,
        contentSize,
        createdBy: user.id,
      },
    ],
    { session }
  );
  await organizationRepository.incrementCurrentStorage(artifact.organizationId, contentSize, session);
}

/** The organization is read again here, inside the transaction. */
async function assertRoomFor(organizationId: string, contentSize: number): Promise<void> {
  const organization = await organizationRepository.findById(organizationId);
  if (!organization) throw orgArtifactNotFound();
  await checkOrganizationStorageLimit(organization, contentSize);
}

/** Make a new version current, only if the one it replaces still is. */
async function replaceCurrentVersion(
  user: { id: string },
  artifact: IOrgArtifact,
  next: Omit<NewVersion, 'version'>,
  session: ClientSession,
  { mustFit }: { mustFit: boolean }
): Promise<number> {
  const target = { id: String(artifact._id), organizationId: artifact.organizationId };
  const version = artifact.currentVersion + 1;
  // First, so two people replacing the same version conflict here and one of them starts over.
  const { matchedCount } = await OrgArtifactModel.updateOne(
    { _id: artifact._id, currentVersion: artifact.currentVersion, deletedAt: null },
    { $set: { currentVersion: version } },
    { session, runValidators: true }
  );
  if (matchedCount !== 1) throw orgArtifactNotFound();
  // Before the limit is checked, so a version that takes the place of an old one only needs the difference.
  await deleteOrgArtifactVersions(
    target.organizationId,
    { orgArtifactId: target.id, version: { $lte: version - ORG_ARTIFACT_MAX_VERSIONS } },
    session
  );
  if (mustFit) await assertRoomFor(target.organizationId, next.contentSize);
  await saveVersion(user, target, { ...next, version }, session);
  return version;
}

export async function shareOrgArtifact(
  user: IUserDocument,
  {
    organizationId,
    everyoneRole,
    ...source
  }: OrgArtifactSource & { organizationId: string; everyoneRole: OrgArtifactEveryoneRole | null }
): Promise<OrgArtifactChangeResponse> {
  const target = await loadSharingOrganization(user, organizationId);
  const copy = await readOrgArtifactSource(user, source, target.id);

  return withTransaction(async session => {
    const [artifact] = await OrgArtifactModel.create(
      [{ organizationId: target.id, title: copy.title, type: 'html', createdBy: user.id, everyoneRole }],
      { session }
    );
    const created = { id: String(artifact._id), organizationId: target.id };
    const isMember = await orgArtifactRoleRepository.setForMember(
      { organizationId: target.id, orgArtifactId: created.id, userId: user.id, role: 'manage' },
      session
    );
    if (!isMember) throw orgArtifactNotFound();
    await assertRoomFor(target.id, copy.contentSize);
    await saveVersion(user, created, { version: 1, content: copy.html, contentSize: copy.contentSize }, session);
    await audit(user, created, 'org_artifact.shared');
    return { id: created.id, currentVersion: 1 };
  });
}

async function assertStillCurrent(
  artifact: IOrgArtifact,
  expected: number,
  message: (name: string) => string
): Promise<void> {
  if (artifact.currentVersion === expected) return;
  const current = await OrgArtifactVersionModel.findOne({
    orgArtifactId: String(artifact._id),
    version: artifact.currentVersion,
  })
    .select('createdBy')
    .lean();
  const updatedBy = current?.createdBy ? (await loadPeople([current.createdBy])).get(current.createdBy) : undefined;
  throw new ConflictError(message(updatedBy?.name ?? UNKNOWN_PERSON), {
    errorCode: 'org_artifact_version_replaced',
    currentVersion: artifact.currentVersion,
    updatedBy: updatedBy ?? null,
  });
}

export async function updateOrgArtifact(
  user: IUserDocument,
  id: string,
  { baseVersion, ...source }: Required<OrgArtifactSource> & { baseVersion: number }
): Promise<OrgArtifactChangeResponse> {
  const loadForUpdate = async () => {
    const access = await loadLiveOrgArtifactAccess(user, id, 'edit');
    await assertOrgArtifactSharingOn(user, access.organization);
    await assertStillCurrent(
      access.artifact,
      baseVersion,
      name => `${name} updated this while you were choosing. Check their version first.`
    );
    return access;
  };
  const { organization } = await loadForUpdate();
  const copy = await readOrgArtifactSource(user, source, organization.id);

  return withTransaction(async session => {
    const { artifact } = await loadForUpdate();
    await holdOrganization(artifact.organizationId, session);
    const currentVersion = await replaceCurrentVersion(
      user,
      artifact,
      { content: copy.html, contentSize: copy.contentSize },
      session,
      { mustFit: true }
    );
    const changed = { id: String(artifact._id), organizationId: artifact.organizationId };
    await audit(user, changed, 'org_artifact.updated', `version:${currentVersion}`);
    return { id: changed.id, currentVersion };
  });
}

/** Undo the latest update by saving the version before it again. Undoing an undo brings the update back. */
export async function undoOrgArtifactUpdate(
  user: IUserDocument,
  id: string,
  version: number
): Promise<OrgArtifactChangeResponse> {
  return withTransaction(async session => {
    const { artifact, organization, role } = await loadLiveOrgArtifactAccess(user, id, 'edit');
    await holdOrganization(artifact.organizationId, session);
    // Turned off is read-only, except that managers can still take something back.
    if (role !== 'manage') await assertOrgArtifactSharingOn(user, organization);
    await assertStillCurrent(artifact, version, name => `${name} updated this again, so it can't be undone.`);
    const previous = await OrgArtifactVersionModel.findOne({
      orgArtifactId: String(artifact._id),
      version: version - 1,
    }).lean();
    if (!previous) throw new ConflictError("The earlier version is no longer kept, so this can't be undone.");

    const currentVersion = await replaceCurrentVersion(
      user,
      artifact,
      { content: previous.content, contentSize: previous.contentSize },
      session,
      // Taking something back must work in a full organization too. Old versions still make way for it.
      { mustFit: false }
    );
    const changed = { id: String(artifact._id), organizationId: artifact.organizationId };
    await audit(user, changed, 'org_artifact.update_undone', `version:${currentVersion}`);
    return { id: changed.id, currentVersion };
  });
}

const rank = (role: OrgArtifactRole | null) => (role ? ORG_ARTIFACT_ROLES.indexOf(role) : -1);

export async function changeOrgArtifactAccess(
  user: IUserDocument,
  id: string,
  change: OrgArtifactAccessChange
): Promise<void> {
  await withTransaction(async session => {
    const { artifact, organization } = await loadLiveOrgArtifactAccess(user, id, 'manage');
    await holdOrganization(artifact.organizationId, session);
    const orgArtifactId = String(artifact._id);
    const userId = change.target === 'member' ? change.userId.toLowerCase() : null;
    const before = userId ? await orgArtifactRoleRepository.findRole(orgArtifactId, userId) : artifact.everyoneRole;
    if (before === change.role) return;
    if (rank(change.role) > rank(before)) await assertOrgArtifactSharingOn(user, organization);

    if (change.target === 'everyone') {
      await OrgArtifactModel.updateOne(
        { _id: artifact._id },
        { $set: { everyoneRole: change.role } },
        // updatedAt says when the content changed.
        { session, runValidators: true, timestamps: false }
      );
    } else if (userId && change.role === null) {
      await OrgArtifactRoleModel.deleteOne({ orgArtifactId, userId }).session(session);
    } else if (userId && change.role) {
      const teamRole = organizationMemberRole(organization, userId);
      if (teamRole === 'owner' || teamRole === 'manager') {
        throw new BadRequestError('Owners and managers can always manage this.');
      }
      const isMember = await orgArtifactRoleRepository.setForMember(
        { organizationId: artifact.organizationId, orgArtifactId, userId, role: change.role },
        session
      );
      if (!isMember) throw new BadRequestError('Only members of the organization can be given access.');
    }
    await audit(
      user,
      { id: orgArtifactId, organizationId: artifact.organizationId },
      'org_artifact.access_changed',
      `${userId ?? 'everyone'}:${change.role ?? 'none'}`
    );
  });
}

/** Mark the copy deleted. Its access stays stored, so restoring it brings the same people back. */
export async function deleteOrgArtifact(user: IUserDocument, id: string): Promise<void> {
  await withTransaction(async session => {
    const { artifact } = await loadLiveOrgArtifactAccess(user, id, 'manage');
    await holdOrganization(artifact.organizationId, session);
    await OrgArtifactModel.updateOne(
      { _id: artifact._id, deletedAt: null },
      { $set: { deletedAt: new Date(), deletedBy: user.id } },
      { session, runValidators: true, timestamps: false }
    );
    await audit(user, { id: String(artifact._id), organizationId: artifact.organizationId }, 'org_artifact.deleted');
  });
}

export const orgArtifactEraseCutoff = (now = new Date()) =>
  new Date(now.getTime() - ORG_ARTIFACT_RESTORE_DAYS * DAY_MS);

export async function restoreOrgArtifact(user: IUserDocument, id: string): Promise<void> {
  await withTransaction(async session => {
    const { artifact } = await loadOrgArtifactAccess(user, id, 'manage');
    if (!artifact.deletedAt) return;
    // Past its 30 days it is gone, even if the clean-up has not reached it yet.
    if (artifact.deletedAt < orgArtifactEraseCutoff()) throw orgArtifactNotFound();
    await holdOrganization(artifact.organizationId, session);
    await OrgArtifactModel.updateOne(
      { _id: artifact._id },
      { $set: { deletedAt: null, deletedBy: null } },
      { session, runValidators: true, timestamps: false }
    );
    await audit(user, { id: String(artifact._id), organizationId: artifact.organizationId }, 'org_artifact.restored');
  });
}

/** Delete every version but the current one, for good. */
export async function deleteEarlierOrgArtifactVersions(user: IUserDocument, id: string): Promise<number> {
  return withTransaction(async session => {
    const { artifact } = await loadLiveOrgArtifactAccess(user, id, 'manage');
    await holdOrganization(artifact.organizationId, session);
    const target = { id: String(artifact._id), organizationId: artifact.organizationId };
    const deleted = await deleteOrgArtifactVersions(
      target.organizationId,
      { orgArtifactId: target.id, version: { $lt: artifact.currentVersion } },
      session
    );
    if (deleted > 0) await audit(user, target, 'org_artifact.versions_deleted');
    return deleted;
  });
}
