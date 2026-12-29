/**
 * What every write that takes a page out of Explore sets, whatever the reason. The audience goes with the
 * listing: whoever lists the page again chooses it again. The team listing (`listedForTeam`) is separate
 * and not part of this: a page handed to a teammate stays listed for the team.
 */
export const UNLISTED_FROM_EXPLORE = { listedInExplore: false, exploreAudience: 'members' } as const;

/** Reports since the last staff review at which a page leaves Explore. A person can have one open report per page. */
export const EXPLORE_HIDE_REPORT_COUNT = 3;

/**
 * Drops pages staff took down and pages enough people reported. `reportCount` is never reset, so reports
 * staff already reviewed (`reviewedReportCount`, set on restore) are subtracted.
 */
const NOT_MODERATED_OUT = {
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

/** What a page must be for Explore to show it, apart from its owner's choice to list it. */
const EXPLORE_ELIGIBLE = { visibility: 'public', deletedAt: null, accessGate: null, ...NOT_MODERATED_OUT };

/**
 * The PublishedArtifact query for pages Explore may show. It re-checks visibility and gate rather than
 * trusting the flag alone. The owner's account is not checked here: pair it with excludeNonLiveOwners
 * (apps/client/server/services/publish/loadLiveOwner.ts). The equality predicates let the planner use
 * the partial Explore index.
 */
export function exploreListedFilter(): Record<string, unknown> {
  return { listedInExplore: true, ...EXPLORE_ELIGIBLE };
}

/**
 * Pages Explore could show if their owner listed them. Pair it with ownerLivePublicationsFilter
 * (apps/client/server/services/publish/publicationControl.ts): only the owner may list a page.
 */
export function exploreAddableFilter(): Record<string, unknown> {
  return { listedInExplore: { $ne: true }, ...EXPLORE_ELIGIBLE };
}

/**
 * The pages Explore may show to anyone, signed in or not: listed pages whose owner chose that audience.
 * An absent audience means `members`, so a page listed before the choice existed never matches. Pair it
 * with excludeNonLiveOwners, as exploreListedFilter says.
 */
export function explorePublicFilter(): Record<string, unknown> {
  return { ...exploreListedFilter(), exploreAudience: 'everyone' };
}

/**
 * The pages Explore may show to members of one organization: its Team pages, and the personal pages its
 * current members (`memberIds`) chose to show it. `organizationId` must be the viewer's current organization
 * as stored on their account, never a value from the request: that makes this the same rule checkVisibility
 * opens the page by. An access gate does not matter, since members open the page without it. Pair it with
 * excludeNonLiveOwners, as exploreListedFilter says.
 */
export function teamListedFilter(organizationId: string, memberIds: readonly string[]): Record<string, unknown> {
  // Each arm repeats the shared terms so it can use its own partial index.
  const listed = { listedForTeam: true, deletedAt: null, ...NOT_MODERATED_OUT };
  return {
    $or: [
      { ...listed, tier: 'organization', visibility: 'organization', scopeId: organizationId },
      {
        ...listed,
        tier: 'user',
        visibility: 'public',
        teamOrganizationId: organizationId,
        ownerId: { $in: [...memberIds] },
      },
    ],
  };
}
