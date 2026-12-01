import type { IDataLakeAccessGrantRepository, IDataLakeRepository } from '@bike4mind/common';
import { BadRequestError } from '@bike4mind/utils';
import { assertLakeWritable } from './assertLakeAccess';
import { makeLakeGrantResolver } from './authorizeLakeManage';
import type { MembershipLake } from './lakeMembership';
import { canColdAddFileToLake, canManageLake, type ManageActor } from './manageRule';
import { findPrefixArmChanges } from './prefixArmMembership';

export interface NewFilePrefixArmJoinGateAdapters {
  db: {
    dataLakes: Pick<IDataLakeRepository, 'find'>;
    // Without grants canManageLake falls back to createdByUserId, so a creator whose ownership
    // moved would pass; a join reaching a door that omits this is refused instead.
    dataLakeAccessGrants?: Pick<IDataLakeAccessGrantRepository, 'listActiveByLakes'>;
  };
  /** Pre-resolved owner lakes, so a batch door issues one query for many files. */
  candidateLakes?: readonly MembershipLake[];
  /** Return the refused signal tags for the caller to drop instead of throwing. */
  dropRefused?: boolean;
}

export const prefixArmJoinRefusal = (tag: string) =>
  new BadRequestError(`You do not have permission to add files to this data lake via tag "${tag}"`);

/**
 * Gate every lake a NEW file owned by `fileOwnerUserId` would join through its `fileTagPrefix`
 * arm, with the same manage and cold-add checks toggleTags and reconcileLakeTags apply to a
 * prefix-arm join. Throws on the first refusal, or with `dropRefused` returns the refused lakes'
 * signal tags. Doors that create a FabFile outside `prepareFabFile` (the presign routes) must call
 * this themselves.
 */
export async function gateNewFilePrefixArmJoins(
  actor: ManageActor,
  fileOwnerUserId: string,
  tagNames: readonly string[],
  { db, candidateLakes, dropRefused = false }: NewFilePrefixArmJoinGateAdapters
): Promise<Set<string>> {
  const refused = new Set<string>();
  if (!tagNames.some(name => name.includes(':'))) return refused;
  const { joins } = await findPrefixArmChanges(
    { fileOwnerUserId, currentTagNames: [], resultingTagNames: [...tagNames] },
    { db, candidateLakes }
  );
  if (joins.length === 0) return refused;
  if (!db.dataLakeAccessGrants) {
    if (!dropRefused) throw prefixArmJoinRefusal(joins[0].signalTags[0]);
    for (const { signalTags } of joins) for (const name of signalTags) refused.add(name);
    return refused;
  }
  const grants = makeLakeGrantResolver({ db });
  await grants.prime(joins.map(j => j.lake));
  for (const { lake, signalTags } of joins) {
    const lakeGrants = grants.get(lake.id);
    if (canManageLake(lake, actor, lakeGrants) && canColdAddFileToLake(lake, actor, lakeGrants, fileOwnerUserId)) {
      assertLakeWritable(lake);
      continue;
    }
    if (!dropRefused) throw prefixArmJoinRefusal(signalTags[0]);
    for (const name of signalTags) refused.add(name);
  }
  return refused;
}
