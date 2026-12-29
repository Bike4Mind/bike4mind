import {
  EXPLORE_PERIOD_DAYS,
  EXPLORE_REACTION_TYPES,
  computeExploreStats,
  utcDayKey,
  type DailyViewBucket,
  type ExploreReactionCounts,
  type ExploreReactionType,
} from '@bike4mind/common';
import type { Types } from 'mongoose';
import { PublishedArtifact } from './PublishedArtifactModel';
import { PublishedArtifactReaction } from './PublishedArtifactReactionModel';

const BATCH_SIZE = 500;
const DAY_MS = 86_400_000;

type PageReactions = {
  counts: ExploreReactionCounts;
  /** Reactions in the longest period, totalled per type and UTC day: enough for the day windows. */
  recent: Array<{ type: ExploreReactionType; createdAt: Date; count: number }>;
};

const zeroCounts = (): ExploreReactionCounts => ({ hot: 0, useful: 0, beautiful: 0, mindblown: 0 });

async function loadReactions(publicIds: readonly string[], now: Date): Promise<Map<string, PageReactions>> {
  const since = new Date(
    `${utcDayKey(new Date(now.getTime() - (EXPLORE_PERIOD_DAYS.month - 1) * DAY_MS))}T00:00:00.000Z`
  );
  const rows = await PublishedArtifactReaction.aggregate<{
    _id: { publicId: string; type: ExploreReactionType; day: string | null };
    count: number;
  }>([
    { $match: { publicId: { $in: [...publicIds] } } },
    {
      $group: {
        _id: {
          publicId: '$publicId',
          type: '$type',
          day: {
            $cond: [
              { $gte: ['$createdAt', since] },
              { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } },
              null,
            ],
          },
        },
        count: { $sum: 1 },
      },
    },
  ]);
  const byPage = new Map<string, PageReactions>();
  for (const { _id, count } of rows) {
    if (!EXPLORE_REACTION_TYPES.includes(_id.type)) continue;
    const page = byPage.get(_id.publicId) ?? { counts: zeroCounts(), recent: [] };
    page.counts[_id.type] += count;
    if (_id.day) {
      const createdAt = new Date(`${_id.day}T00:00:00.000Z`);
      page.recent.push({ type: _id.type, createdAt, count });
    }
    byPage.set(_id.publicId, page);
  }
  return byPage;
}

type ListedPage = { _id: Types.ObjectId; publicId: string; dailyViews?: DailyViewBucket[] };

/** Rewrites stored figures on every page `filter` matches, a batch at a time. Returns how many. */
async function rewritePages(
  filter: Record<string, unknown>,
  sort: Record<string, 1 | -1> | undefined,
  now: Date,
  figuresOf: (page: ListedPage, reactions: PageReactions | undefined) => Record<string, unknown>
): Promise<number> {
  const query = PublishedArtifact.find(filter).select('_id publicId dailyViews').lean<ListedPage[]>();
  if (sort) query.sort(sort);

  let updated = 0;
  let pages: ListedPage[] = [];
  const flush = async () => {
    if (pages.length === 0) return;
    const reactions = await loadReactions(
      pages.map(page => page.publicId),
      now
    );
    await PublishedArtifact.bulkWrite(
      pages.map(page => ({
        updateOne: {
          filter: { _id: page._id },
          update: { $set: figuresOf(page, reactions.get(page.publicId)) },
          timestamps: false,
        },
      })),
      { ordered: false, timestamps: false }
    );
    updated += pages.length;
    pages = [];
  };
  for await (const page of query.cursor({ batchSize: BATCH_SIZE })) {
    pages.push(page);
    if (pages.length >= BATCH_SIZE) await flush();
  }
  await flush();
  return updated;
}

/**
 * Recompute `exploreStats` and the all-time `reactionCounts` on listed pages: every one, or only
 * `publicIds`. Run every 15 minutes by the explore-scores job (apps/workers/src/cron/exploreScores.ts);
 * a page listed since the last run has no stats yet and sorts after scored pages on Trending until
 * then. Rewriting the counts from the reaction rows corrects any drift in the route's increments.
 * Pages listed for a team get only their counts: that listing is newest first and has no periods.
 * Leaves `updatedAt` alone: it is not an edit.
 */
export async function runExploreScores(
  options: { now?: Date; publicIds?: readonly string[] } = {}
): Promise<{ updated: number }> {
  const now = options.now ?? new Date();
  const only = options.publicIds ? { publicId: { $in: [...options.publicIds] } } : {};

  // Each filter must imply its partial Explore index's, or every run scans the whole collection.
  const listed = await rewritePages(
    { listedInExplore: true, visibility: 'public', deletedAt: null, ...only },
    undefined,
    now,
    (page, reactions) => ({
      exploreStats: computeExploreStats({ dailyViews: page.dailyViews, reactions: reactions?.recent ?? [], now }),
      reactionCounts: reactions?.counts ?? zeroCounts(),
    })
  );
  // Nothing constrains this index's leading key, so its own order is what makes the planner consider it.
  const team = await rewritePages(
    { listedForTeam: true, visibility: 'organization', deletedAt: null, ...only },
    { scopeId: 1, publishedAt: -1, publicId: 1 },
    now,
    (_page, reactions) => ({ reactionCounts: reactions?.counts ?? zeroCounts() })
  );
  const personal = await rewritePages(
    { listedForTeam: true, visibility: 'public', deletedAt: null, ...only },
    { teamOrganizationId: 1, publishedAt: -1, publicId: 1 },
    now,
    (_page, reactions) => ({ reactionCounts: reactions?.counts ?? zeroCounts() })
  );
  return { updated: listed + team + personal };
}
