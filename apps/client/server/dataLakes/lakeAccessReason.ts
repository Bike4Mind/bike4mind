import { normalizeEntitlementKey, type LakeAccessReason, type ManageableDataLakeConfig } from '@bike4mind/common';

export interface LakeAccessReasonCaller {
  organizationIds: string[];
  userTags: string[];
  entitlementKeys: string[];
  /** User-principal grant reach, plus the org-principal buckets, from `grantedLakeReachFor`. */
  grantedLakeIds: string[];
  orgGrantedLakes: Record<string, string[]>;
  followedLakeIds: ReadonlySet<string>;
}

type ReasonRow = Pick<
  ManageableDataLakeConfig,
  'id' | 'isOwn' | 'canManage' | 'organizationId' | 'requiredUserTag' | 'requiredEntitlement'
>;

/**
 * Why a lake is on the caller's list, in precedence order. A Mongo `$or` cannot report which arm
 * matched and several usually do, so the label is derived from the row and the caller instead.
 */
export function lakeAccessReason(row: ReasonRow, caller: LakeAccessReasonCaller): LakeAccessReason {
  if (row.isOwn) return 'owner';
  if (row.canManage) return 'manager';
  if (row.organizationId && caller.organizationIds.includes(row.organizationId)) return 'organization';
  if (
    caller.grantedLakeIds.includes(row.id) ||
    Object.values(caller.orgGrantedLakes).some(ids => ids.includes(row.id))
  ) {
    return 'shared';
  }
  const heldTags = caller.userTags.map(t => t.toLowerCase());
  const heldKeys = caller.entitlementKeys.map(normalizeEntitlementKey);
  if (
    (row.requiredUserTag && heldTags.includes(row.requiredUserTag.toLowerCase())) ||
    (row.requiredEntitlement && heldKeys.includes(normalizeEntitlementKey(row.requiredEntitlement)))
  ) {
    return 'tag';
  }
  if (caller.followedLakeIds.has(row.id)) return 'followed';
  return 'public';
}

/** Adds `accessReason` to each row; with `dropUnfollowedPublic`, also removes public lakes the caller does not follow. */
export function labelLakeAccessReasons<T extends ReasonRow & Pick<ManageableDataLakeConfig, 'isPublic'>>(
  rows: T[],
  caller: LakeAccessReasonCaller,
  dropUnfollowedPublic: boolean
): Array<T & { accessReason: LakeAccessReason }> {
  const labeled = rows.map(row => ({ ...row, accessReason: lakeAccessReason(row, caller) }));
  // Registry lakes carry no isPublic, so a gateless built-in is never dropped as a "public" lake.
  return dropUnfollowedPublic ? labeled.filter(r => !(r.accessReason === 'public' && r.isPublic === true)) : labeled;
}
