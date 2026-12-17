import {
  type IDataLakeAccessGrantRepository,
  type IDataLakeDocument,
  type IDataLakeRepository,
  type LakeConfigChangeAction,
} from '@bike4mind/common';
import { BadRequestError, ForbiddenError, NotFoundError } from '@bike4mind/utils';
import type { ManageActor } from './manageRule';
import { loadActiveLakeGrants } from './authorizeLakeManage';
import { isPlatformLake } from './assertLakeAccess';
import { diffLakeConfig } from './diffLakeConfig';
import { recordLakeConfigChange, type LakeConfigAuditAdapters } from './recordLakeConfigChange';

export interface PlatformLakeAdminAdapters extends LakeConfigAuditAdapters {
  // The audit repo is required for the same reason as setLakeVisibility: a route that forgot to
  // wire it would go dark silently, which is the one failure mode an audit must not have.
  db: LakeConfigAuditAdapters['db'] & {
    lakeConfigChangeEvents: NonNullable<LakeConfigAuditAdapters['db']['lakeConfigChangeEvents']>;
    dataLakes: Pick<
      IDataLakeRepository,
      'findById' | 'update' | 'activateIfDraft' | 'setPlatformRelease' | 'setPlatformResearchBudget'
    >;
    dataLakeAccessGrants: Pick<IDataLakeAccessGrantRepository, 'listByLake'>;
  };
}

/** Loads the lake and refuses anyone but a platform admin, or any lake that is not platform-owned. */
export async function loadPlatformLakeForAdmin(
  actor: ManageActor,
  dataLakeId: string,
  { db }: Pick<PlatformLakeAdminAdapters, 'db'>
): Promise<IDataLakeDocument> {
  const existing = await db.dataLakes.findById(dataLakeId);
  if (!existing) {
    throw new NotFoundError('Data lake not found');
  }
  if (!actor.isAdmin) {
    throw new ForbiddenError('Only a platform admin can change a platform lake');
  }
  if (!isPlatformLake(existing)) {
    throw new BadRequestError('This operation applies to platform lakes only');
  }
  return existing;
}

export async function recordPlatformLakeChange(
  actor: ManageActor,
  before: IDataLakeDocument,
  after: Partial<IDataLakeDocument>,
  action: LakeConfigChangeAction,
  { db, logger }: PlatformLakeAdminAdapters
): Promise<void> {
  const grants = await loadActiveLakeGrants(before, { db });
  await recordLakeConfigChange(
    { actor, lake: before, grants, action, changes: diffLakeConfig(before, { ...before, ...after }) },
    { db, logger }
  );
}
