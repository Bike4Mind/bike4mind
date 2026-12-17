import type { IDataLakeDocument } from '@bike4mind/common';
import { BadRequestError, NotFoundError } from '@bike4mind/utils';
import type { ManageActor } from './manageRule';
import { lakeConfigWriteStamp } from './lakeConfigWriteStamp';
import { promoteDataLake } from './promoteDataLake';
import {
  loadPlatformLakeForAdmin,
  recordPlatformLakeChange,
  type PlatformLakeAdminAdapters,
} from './platformLakeAdmin';

/**
 * Releases a platform lake (`released: true`) or pulls it back to Private (`false`). Platform admin
 * only. Releasing a draft promotes it first and stamps `releasedAt` only after that succeeds; a lake
 * that is neither draft nor active is refused. Both directions are conditional writes, so a repeated
 * or concurrent call changes nothing and records nothing.
 */
export const setPlatformLakeRelease = async (
  actor: ManageActor,
  dataLakeId: string,
  released: boolean,
  adapters: PlatformLakeAdminAdapters
): Promise<IDataLakeDocument> => {
  const { db } = adapters;
  const existing = await loadPlatformLakeForAdmin(actor, dataLakeId, adapters);
  const stamp = lakeConfigWriteStamp(actor);

  if (released) {
    const isDraft = existing.status === 'draft' || existing.status == null;
    // A released lake that was later demoted to draft is promoted again rather than left hidden.
    if (existing.releasedAt && !isDraft) {
      return existing;
    }
    if (isDraft) {
      await promoteDataLake(actor, dataLakeId, adapters);
    } else if (existing.status !== 'active') {
      throw new BadRequestError(`Cannot release a data lake in '${existing.status}' status`);
    }
    const at = new Date();
    const changed = await db.dataLakes.setPlatformRelease(dataLakeId, true, at, stamp);
    const current = await db.dataLakes.findById(dataLakeId);
    if (!current) {
      throw new NotFoundError('Data lake not found after release');
    }
    if (changed) {
      await recordPlatformLakeChange(actor, existing, { releasedAt: at }, 'release', adapters);
    } else if (!current.releasedAt) {
      throw new BadRequestError(
        `This data lake moved to '${current.status}' while it was being released and can no longer be released`
      );
    }
    return current;
  }

  if (!existing.releasedAt) {
    return existing;
  }
  const changed = await db.dataLakes.setPlatformRelease(dataLakeId, false, new Date(), stamp);
  if (changed) {
    await recordPlatformLakeChange(actor, existing, { releasedAt: undefined }, 'pull-back', adapters);
  }
  const current = await db.dataLakes.findById(dataLakeId);
  if (!current) {
    throw new NotFoundError('Data lake not found after pull back');
  }
  return current;
};
