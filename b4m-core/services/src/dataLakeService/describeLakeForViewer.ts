import type { AccessContext, DataLakeViewer, IDataLakeDocument, LakeAccessReasonCaller } from '@bike4mind/common';
import { lakeAccessReason } from '@bike4mind/common';
import { isFallbackLake } from './assertLakeAccess';
import { canManageLake, isEffectiveOwner, type LakeGrant } from './manageRule';

type ViewerLake = Pick<
  IDataLakeDocument,
  'id' | 'createdByUserId' | 'ownerKind' | 'organizationId' | 'requiredUserTag' | 'requiredEntitlement'
>;

export interface DescribeLakeForViewerDeps {
  /** The lake's pending proposal count, already read. Dropped unless the caller can manage the lake. */
  pendingProposalCount?: number;
  /** The caller half of the access reason. Absent, no `accessReason` is set. */
  reasonCaller?: LakeAccessReasonCaller;
  /** The caller's followed lake ids, or undefined while EnableLakeFollow is off (no `isFollowed`). */
  followedLakeIds?: ReadonlySet<string>;
}

/**
 * The caller's rights on one lake: the one rule behind the lake list rows (listDataLakes), the SPA
 * GET /api/data-lakes/:id and the v1 single GET, so the three cannot drift.
 *
 * A built-in (registry) lake has no document to manage, so `canManage` and `isOwn` are false for
 * everyone, while its narrower settings and rebuild doors belong to a platform admin (see
 * toFallbackConfig in listDataLakes). A platform admin gets no `accessReason`, as on the admin list.
 */
export function describeLakeForViewer(
  lake: ViewerLake,
  ctx: Pick<AccessContext, 'userId' | 'isAdmin' | 'administeredOrgIds'>,
  grants: readonly LakeGrant[],
  deps: DescribeLakeForViewerDeps = {}
): DataLakeViewer {
  const fallback = isFallbackLake(lake);
  const canManage = !fallback && canManageLake(lake, ctx, grants);
  const isOwn = !fallback && isEffectiveOwner(lake, ctx, grants);
  const adminOnFallback = fallback && ctx.isAdmin;
  return {
    canManage,
    canManageSettings: canManage || adminOnFallback,
    canRebuild: canManage || adminOnFallback,
    isOwn,
    ...(canManage && deps.pendingProposalCount ? { pendingProposalCount: deps.pendingProposalCount } : {}),
    ...(deps.reasonCaller && !ctx.isAdmin
      ? {
          accessReason: lakeAccessReason(
            {
              id: lake.id,
              isOwn,
              canManage,
              organizationId: lake.organizationId,
              requiredUserTag: lake.requiredUserTag,
              requiredEntitlement: lake.requiredEntitlement,
            },
            deps.reasonCaller
          ),
        }
      : {}),
    ...(deps.followedLakeIds ? { isFollowed: deps.followedLakeIds.has(lake.id) } : {}),
  };
}

/**
 * `describeLakeForViewer` for a single-lake read: reads the pending count only when the caller can
 * manage the lake, so a reader's request never touches the proposal collection.
 */
export async function loadLakeViewer(
  lake: ViewerLake,
  ctx: Pick<AccessContext, 'userId' | 'isAdmin' | 'administeredOrgIds'>,
  grants: readonly LakeGrant[],
  deps: Omit<DescribeLakeForViewerDeps, 'pendingProposalCount'> & {
    proposals?: { countPendingByLakes: (ids: string[]) => Promise<Record<string, number>> };
  }
): Promise<DataLakeViewer> {
  const { proposals, ...rest } = deps;
  const base = describeLakeForViewer(lake, ctx, grants, rest);
  if (!base.canManage || !proposals) return base;
  // A discovery hint, like the list's count: a failed read leaves it out rather than failing the lake.
  const counts = await proposals.countPendingByLakes([lake.id]).catch((): Record<string, number> => ({}));
  return describeLakeForViewer(lake, ctx, grants, { ...rest, pendingProposalCount: counts[lake.id] });
}
