import { normalizeEntitlementKey, type IDataLakeDocument } from '@bike4mind/common';
import { BadRequestError, NotFoundError } from '@bike4mind/utils';
import type { ManageActor } from './manageRule';
import { lakeConfigWriteStamp } from './lakeConfigWriteStamp';
import {
  loadPlatformLakeForAdmin,
  recordPlatformLakeChange,
  type PlatformLakeAdminAdapters,
} from './platformLakeAdmin';

export interface PlatformLakeAccessInput {
  isPublic?: boolean;
  requiredUserTag?: string | null;
  requiredEntitlement?: string | null;
}

/**
 * Sets who may read a platform lake: `isPublic`, `requiredUserTag`, `requiredEntitlement`. Platform
 * admin only. Allowed whether or not the lake is released; while it is Private the settings take no
 * effect on readers (classifyLakeAccess), they are simply stored.
 *
 * An omitted field is left alone, `null` or '' clears a gate. The result must satisfy the same rule
 * setLakeVisibility and updateDataLake enforce: a public lake carries no gate.
 */
export const setPlatformLakeAccess = async (
  actor: ManageActor,
  dataLakeId: string,
  input: PlatformLakeAccessInput,
  adapters: PlatformLakeAdminAdapters
): Promise<IDataLakeDocument> => {
  const { db } = adapters;
  const existing = await loadPlatformLakeForAdmin(actor, dataLakeId, adapters);

  const clean = (value: string | null | undefined) => {
    const trimmed = value?.trim();
    return trimmed ? trimmed : null;
  };
  const target = {
    isPublic: input.isPublic ?? !!existing.isPublic,
    requiredUserTag:
      input.requiredUserTag === undefined ? (existing.requiredUserTag ?? null) : clean(input.requiredUserTag),
    requiredEntitlement:
      input.requiredEntitlement === undefined
        ? (existing.requiredEntitlement ?? null)
        : (() => {
            const cleaned = clean(input.requiredEntitlement);
            return cleaned ? normalizeEntitlementKey(cleaned) : null;
          })(),
  };

  if (target.isPublic && (target.requiredUserTag || target.requiredEntitlement)) {
    throw new BadRequestError(
      'A data lake with an access tag or required entitlement cannot be made public, and a public lake cannot carry a gate. Clear one first.'
    );
  }

  const unchanged =
    target.isPublic === !!existing.isPublic &&
    target.requiredUserTag === (existing.requiredUserTag || null) &&
    target.requiredEntitlement === (existing.requiredEntitlement || null);
  if (unchanged) {
    return existing;
  }

  // null, not undefined: Mongoose $set skips undefined but writes null, and every read path
  // treats a null gate as no gate.
  const updated = await db.dataLakes.update({
    id: dataLakeId,
    ...target,
    ...lakeConfigWriteStamp(actor),
  } as Partial<IDataLakeDocument>);
  if (!updated) {
    throw new NotFoundError('Data lake not found after access change');
  }

  await recordPlatformLakeChange(
    actor,
    existing,
    {
      isPublic: target.isPublic,
      requiredUserTag: target.requiredUserTag ?? undefined,
      requiredEntitlement: target.requiredEntitlement ?? undefined,
    },
    'platform-access',
    adapters
  );
  return updated;
};
