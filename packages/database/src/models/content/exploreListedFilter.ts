/**
 * What every write that takes a page out of Explore sets, whatever the reason. The audience goes with the
 * listing: whoever lists the page again chooses it again.
 */
export const UNLISTED_FROM_EXPLORE = { listedInExplore: false, exploreAudience: 'members' } as const;

/** Reports since the last staff review at which a page leaves Explore. A person can have one open report per page. */
export const EXPLORE_HIDE_REPORT_COUNT = 3;

/**
 * The PublishedArtifact query for pages Explore may show. It re-checks visibility and gate rather than
 * trusting the flag alone. The owner's account is not checked here: pair it with excludeNonLiveOwners
 * (apps/client/server/services/publish/loadLiveOwner.ts).
 *
 * `reportCount` is never reset, so reports staff already reviewed (`reviewedReportCount`, set on
 * restore) are subtracted. The equality predicates let the planner use the partial Explore index.
 */
export function exploreListedFilter(): Record<string, unknown> {
  return {
    listedInExplore: true,
    visibility: 'public',
    deletedAt: null,
    accessGate: null,
    moderationStatus: { $ne: 'taken_down' },
    $nor: [
      {
        moderationStatus: 'reported',
        $expr: {
          $gte: [
            { $subtract: [{ $ifNull: ['$reportCount', 0] }, { $ifNull: ['$reviewedReportCount', 0] }] },
            EXPLORE_HIDE_REPORT_COUNT,
          ],
        },
      },
    ],
  };
}

/**
 * The pages Explore may show to anyone, signed in or not: listed pages whose owner chose that audience.
 * An absent audience means `members`, so a page listed before the choice existed never matches. Pair it
 * with excludeNonLiveOwners, as exploreListedFilter says.
 */
export function explorePublicFilter(): Record<string, unknown> {
  return { ...exploreListedFilter(), exploreAudience: 'everyone' };
}
