import type {
  AccessContext,
  BrowsePublicDataLakesResult,
  IAdminSettingsRepository,
  IDataLakeAccessGrantRepository,
  IDataLakeDocument,
  IDataLakeRepository,
  IDataLakeResearchConfigRepository,
  ILakeFollowRepository,
  PublicDataLakeSummary,
} from '@bike4mind/common';
import { canManageLake, isEffectiveOwner, type LakeGrant } from './manageRule';
import { grantedLakeReachFor, resolveEnforceReadGrants, supersededOwnLakeIdsFor } from './resolveLakeReadAccess';

/**
 * The browsing caller: the full access context, not just an id. The catalog is per-caller (a
 * gated public lake is discoverable by the users who hold its gate), and the manage label needs
 * the org-admin set to honor the org-manageable rung - `ManageActor` is a subset of this.
 */
type BrowseActor = AccessContext;

interface BrowsePublicDataLakesOptions {
  search?: string;
  limit?: number;
  offset?: number;
  /** Keyset position in the catalog's (name, id) order; the public API pages by it instead of `offset`. */
  after?: { name: string; id: string };
}

/**
 * Owner fields this service reads. This type narrows what the code below is allowed to touch,
 * not what the query fetches: `userRepository.findByIds` is shared with other callers that do
 * need `email` (e.g. admin usage reports), so its Mongo projection still includes it, and the
 * real result object carries it in memory - this service just never reads or maps it out.
 */
type OwnerLookup = { id: string; name?: string; username?: string }[];

interface BrowsePublicDataLakesAdapters {
  db: {
    dataLakes: Pick<IDataLakeRepository, 'findPublicLakes' | 'findIdsCreatedBy'>;
    users: { findByIds: (ids: string[]) => Promise<OwnerLookup> };
    /**
     * Optional: makes the isOwn/canManage labels honor curator + transferred-owner grants, and
     * makes a grant-reachable lake discoverable (`listByPrincipal`), mirroring the grant arm
     * `listDataLakes` feeds `findAccessible`. Unwired, both degrade to the pre-grant behavior.
     */
    dataLakeAccessGrants?: Pick<IDataLakeAccessGrantRepository, 'listActiveByLakes' | 'listByPrincipal'>;
    /** Optional: the read-grant cutover flag - governs reader/org-grant inclusion in discovery. */
    settings?: Pick<IAdminSettingsRepository, 'getSettingsValue'>;
    /** Optional: follower counts and the caller's follows, read only while EnableLakeFollow is on. */
    lakeFollows?: Pick<ILakeFollowRepository, 'countByLakes' | 'listLakeIdsForUser'>;
    /** Optional: the cards' trusted sites. Unwired, `trustedSites` is omitted. */
    researchConfigs?: Pick<IDataLakeResearchConfigRepository, 'listTrustedDomainsByLakes'>;
  };
}

export const DISCOVER_TRUSTED_SITES_PER_LAKE = 3;

/** Follow fields for one page, once the caller has checked EnableLakeFollow: one count query and one read of the caller's follows, never per lake. */
async function resolvePageFollowState(
  db: BrowsePublicDataLakesAdapters['db'],
  userId: string,
  lakeIds: string[]
): Promise<{ counts: Record<string, number>; followed: Set<string> } | null> {
  if (!db.lakeFollows || lakeIds.length === 0) return null;
  const [counts, followedIds] = await Promise.all([
    db.lakeFollows.countByLakes(lakeIds),
    db.lakeFollows.listLakeIdsForUser(userId),
  ]);
  return { counts, followed: new Set(followedIds) };
}

/**
 * The discover/browse catalog of public data lakes. Returns one page of the public lakes this
 * caller can reach (the repo enforces public + active + the same gate and grant arms
 * `findAccessible` applies, so discover and the list/read gate never disagree; retrieval via
 * `findActiveByUserTagsAndEntitlements` carries the same grant arms, so a lake that browses also
 * grounds) enriched with the preview
 * metadata the catalog renders: owner display name, file count, total size, plus per-caller
 * `isOwn`/`canManage` so the UI can gate management affordances. This is a read-only discovery
 * surface - it grants nothing. While EnableLakeFollow is on, a card also carries its follower
 * count and whether the caller follows it, since following is what puts a public lake into the
 * caller's list and unscoped retrieval.
 *
 * Owner display is name-or-username only. It intentionally never falls back to the owner's
 * email: browsing is cross-org and app-wide, so surfacing an address would leak PII to
 * strangers. An unresolved owner (deleted account) simply yields `undefined`.
 */
export const browsePublicDataLakes = async (
  actor: BrowseActor,
  opts: BrowsePublicDataLakesOptions,
  { db }: BrowsePublicDataLakesAdapters
): Promise<BrowsePublicDataLakesResult> => {
  // Resolved before the catalog query so an explicitly granted public lake discovers on the same
  // terms it lists on - the arms `listDataLakes` already passes to findAccessible. Cost per page on
  // this load-more path: the flag read, the user-grant lookup, under enforce one org-grant lookup
  // per org the caller belongs to, and the two indexed supersession reads below (one, and no
  // second, for a caller who has created no lakes). Not memoized per turn like the retrieval side:
  // browse is one read per request, so there is no repeat to collapse.
  const includeReaders = await resolveEnforceReadGrants(db.settings);
  const { grantedLakeIds, orgGrantedLakes } = await grantedLakeReachFor(
    actor.userId,
    actor.organizationIds ?? [],
    db.dataLakeAccessGrants,
    includeReaders,
    actor.spaceIds
  );

  // The catalog's creator arm lifts a lake's post-publish gate for "its owner", and
  // `createdByUserId` is immutable, so without this a creator transferred off a lake keeps
  // discovering it on terms nobody else gets. Same seam and same degrade-open contract as the
  // grant reach above; `isOwn` below already resolves through `isEffectiveOwner`, so this is what
  // stops the row set and the label from disagreeing.
  const supersededOwnLakeIds = await supersededOwnLakeIdsFor(actor, db.dataLakes, db.dataLakeAccessGrants);

  const { lakes, total } = await db.dataLakes.findPublicLakes(actor, {
    search: opts.search,
    limit: opts.limit,
    offset: opts.offset,
    after: opts.after,
    grantedLakeIds,
    orgGrantedLakes,
    supersededOwnLakeIds,
  });

  // Batch-resolve owners in one round-trip. Dedupe ids and drop blanks so a lake with a
  // missing/empty createdByUserId doesn't widen the query.
  const ownerIds = Array.from(new Set(lakes.map(l => l.createdByUserId).filter((id): id is string => !!id)));
  const owners = ownerIds.length > 0 ? await db.users.findByIds(ownerIds) : [];
  const nameById = new Map(owners.map(u => [String(u.id), u.name || u.username || undefined]));

  // Active grants for this page's lakes (one query) so the labels honor curator/transferred-owner
  // grants; empty when no grant repo is wired (labels then use the org-admin rung + creator only).
  const grantsByLake = new Map<string, LakeGrant[]>();
  if (db.dataLakeAccessGrants && lakes.length > 0) {
    const rows = await db.dataLakeAccessGrants.listActiveByLakes(
      lakes.map(l => l.id),
      { activeAsOf: new Date() }
    );
    for (const row of rows) {
      const list = grantsByLake.get(row.dataLakeId) ?? [];
      list.push({ principalType: row.principalType, principalId: row.principalId, role: row.role });
      grantsByLake.set(row.dataLakeId, list);
    }
  }

  const pageLakeIds = lakes.map(l => l.id);
  // Card decoration only: a failed read drops these fields rather than failing the catalog page.
  // Both field sets sit behind EnableLakeFollow, read once per page.
  const followOn =
    pageLakeIds.length > 0 && db.settings
      ? await db.settings.getSettingsValue('EnableLakeFollow').then(
          value => value === true,
          () => false
        )
      : false;
  const [followState, trustedByLake] = followOn
    ? await Promise.all([
        resolvePageFollowState(db, actor.userId, pageLakeIds).catch(() => null),
        db.researchConfigs
          ? db.researchConfigs.listTrustedDomainsByLakes(pageLakeIds, DISCOVER_TRUSTED_SITES_PER_LAKE).catch(() => null)
          : Promise.resolve(null),
      ])
    : [null, null];

  const data: PublicDataLakeSummary[] = lakes.map((lake: IDataLakeDocument) => {
    const grants = grantsByLake.get(lake.id);
    // isEffectiveOwner, not canManageLake: isOwn has no admin/curator/org-admin bypass.
    const isOwn = isEffectiveOwner(lake, actor, grants);
    return {
      id: lake.id,
      slug: lake.slug,
      name: lake.name,
      description: lake.description,
      fileTagPrefix: lake.fileTagPrefix,
      origin: lake.origin,
      ownerDisplayName: nameById.get(lake.createdByUserId),
      fileCount: lake.fileCount ?? 0,
      totalSizeBytes: lake.totalSizeBytes ?? 0,
      isOwn,
      canManage: canManageLake(lake, actor, grants),
      // lastSyncAt moves on every stats recompute (file add/remove and backfills); updatedAt is the fallback.
      lastUpdatedAt: lake.lastSyncAt ?? lake.updatedAt ?? lake.createdAt,
      ...(trustedByLake ? { trustedSites: trustedByLake[lake.id] ?? [] } : {}),
      ...(followState
        ? { followerCount: followState.counts[lake.id] ?? 0, isFollowed: followState.followed.has(lake.id) }
        : {}),
    };
  });

  return { data, total };
};
