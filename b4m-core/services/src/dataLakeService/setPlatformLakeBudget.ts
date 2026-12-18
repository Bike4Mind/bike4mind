import type { IDataLakeDocument } from '@bike4mind/common';
import { BadRequestError, NotFoundError } from '@bike4mind/utils';
import type { ManageActor } from './manageRule';
import { lakeConfigWriteStamp } from './lakeConfigWriteStamp';
import {
  loadPlatformLakeForAdmin,
  recordPlatformLakeChange,
  type PlatformLakeAdminAdapters,
} from './platformLakeAdmin';

/**
 * Sets a platform lake's monthly research budget in USD, or unsets it (`null`) so the
 * platform-wide default setting applies. Platform admin only.
 */
export const setPlatformLakeBudget = async (
  actor: ManageActor,
  dataLakeId: string,
  researchBudgetMonthlyUsd: number | null,
  adapters: PlatformLakeAdminAdapters
): Promise<IDataLakeDocument> => {
  const { db } = adapters;
  const existing = await loadPlatformLakeForAdmin(actor, dataLakeId, adapters);

  if (
    researchBudgetMonthlyUsd !== null &&
    (!Number.isFinite(researchBudgetMonthlyUsd) || researchBudgetMonthlyUsd < 0)
  ) {
    throw new BadRequestError('The research budget must be zero or more, or null to use the default');
  }
  if ((existing.researchBudgetMonthlyUsd ?? null) === researchBudgetMonthlyUsd) {
    return existing;
  }

  await db.dataLakes.setPlatformResearchBudget(dataLakeId, researchBudgetMonthlyUsd, lakeConfigWriteStamp(actor));
  const current = await db.dataLakes.findById(dataLakeId);
  if (!current) {
    throw new NotFoundError('Data lake not found after budget change');
  }
  await recordPlatformLakeChange(
    actor,
    existing,
    { researchBudgetMonthlyUsd: researchBudgetMonthlyUsd ?? undefined },
    'platform-budget',
    adapters
  );
  return current;
};
