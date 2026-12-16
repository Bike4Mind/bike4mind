import { lakeConnectionOwnerForLake, type LakeConnectionOwner } from '@bike4mind/common';
import { isPlatformLake } from '@bike4mind/services/dataLakeService/assertLakeAccess';
import { verifyOrgPermission, verifyOrgAdminRead } from '../utils/orgAccess';
import { BadRequestError, NotFoundError } from '../utils/errors';

type LakeConnectorAccessUser = { id: string; isAdmin: boolean };
type LakeConnectorAccessLake = { organizationId?: string | null; createdByUserId: string; ownerKind?: 'platform' };

/** Only a personal lake's creator passes - a 404 for anyone else, like an org refusal. */
function assertPersonalLakeCreator(owner: { userId: string }, user: LakeConnectorAccessUser) {
  if (owner.userId !== user.id) {
    throw new NotFoundError('Data lake not found');
  }
}

/**
 * Gate a caller on managing a lake's connector connection (Google Drive folder, GitHub repository);
 * returns the owner that connection must have.
 *
 * An org lake needs an org owner/manager (or platform admin): its connection keeps syncing for the org
 * and other managers can operate it. A personal lake needs its creator and nobody else - not even a
 * platform admin - because the ingest writes its membership as that user (a Drive connection also
 * syncs on their own Google grant). A refusal is a 404 like verifyOrgPermission's, so a lake id cannot be
 * probed.
 *
 * Shared by every connector's connect and manage doors (drive-sync, drive-connection, github-connect,
 * github-connection) so they cannot drift apart.
 */
export async function authorizeLakeConnectorAccess(
  user: LakeConnectorAccessUser,
  lake: LakeConnectorAccessLake
): Promise<LakeConnectionOwner> {
  // Platform lakes are fed by research and admin uploads only; no one, an admin included, connects one.
  if (isPlatformLake({ ownerKind: lake.ownerKind })) {
    throw new NotFoundError('Data lake not found');
  }
  const owner = lakeConnectionOwnerForLake(lake);
  if (owner.kind === 'organization') {
    await verifyOrgPermission(user, owner.organizationId, 'manageContent');
  } else {
    assertPersonalLakeCreator(owner, user);
  }
  return owner;
}

/**
 * Whether a connection's `connectedBy` user would still pass the connect door. Sync workers write
 * lake files as that user, so every run re-asks; a refusal is false, any other failure throws.
 */
export async function connectingUserCanStillManage(
  user: LakeConnectorAccessUser,
  lake: LakeConnectorAccessLake
): Promise<boolean> {
  try {
    await authorizeLakeConnectorAccess(user, lake);
    return true;
  } catch (error) {
    if (error instanceof NotFoundError || error instanceof BadRequestError) return false;
    throw error;
  }
}

/**
 * Read-tier twin of authorizeLakeConnectorAccess for the connection STATUS read only. An org lake admits
 * the same owner/manager/platform-admin set as the write gate (via verifyOrgAdminRead); `canManage` is
 * kept for callers' flag shape and is always true on an org lake. A personal lake is unchanged - its
 * creator only, who always manages it.
 */
export async function authorizeLakeConnectorRead(
  user: LakeConnectorAccessUser,
  lake: LakeConnectorAccessLake
): Promise<{ owner: LakeConnectionOwner; canManage: boolean }> {
  const owner = lakeConnectionOwnerForLake(lake);
  if (owner.kind === 'organization') {
    const { canManage } = await verifyOrgAdminRead(user, owner.organizationId);
    return { owner, canManage };
  }
  assertPersonalLakeCreator(owner, user);
  return { owner, canManage: true };
}
