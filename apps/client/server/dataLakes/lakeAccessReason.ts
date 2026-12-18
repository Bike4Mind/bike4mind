import {
  lakeAccessReason,
  type LakeAccessReasonCaller,
  type ManageableDataLakeConfig,
  type LakeAccessReason,
} from '@bike4mind/common';

// The rule lives in common so describeLakeForViewer (services) labels a single lake the same way.
export { lakeAccessReason, type LakeAccessReasonCaller };

type ReasonRow = Pick<
  ManageableDataLakeConfig,
  'id' | 'isOwn' | 'canManage' | 'organizationId' | 'requiredUserTag' | 'requiredEntitlement'
>;

/** Adds `accessReason` to each row; with `dropUnfollowedPublic`, also removes public lakes the caller does not follow. */
export function labelLakeAccessReasons<T extends ReasonRow & Pick<ManageableDataLakeConfig, 'isPublic'>>(
  rows: T[],
  caller: LakeAccessReasonCaller,
  dropUnfollowedPublic: boolean
): Array<T & { accessReason: LakeAccessReason; sharedViaSpace?: { id: string; name: string } }> {
  const labeled = rows.map(row => {
    const accessReason = lakeAccessReason(row, caller);
    const sharedViaSpace = accessReason === 'shared' ? caller.spaceSharedLakes?.[row.id] : undefined;
    return { ...row, accessReason, ...(sharedViaSpace ? { sharedViaSpace } : {}) };
  });
  // Registry lakes carry no isPublic, so a gateless built-in is never dropped as a "public" lake.
  return dropUnfollowedPublic ? labeled.filter(r => !(r.accessReason === 'public' && r.isPublic === true)) : labeled;
}
