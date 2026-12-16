import { DAILY_VIEWS_KEPT, utcDayKey } from '@bike4mind/common';
import type { QueryFilter } from 'mongoose';
import { PublishedArtifact, type IPublishedArtifactDocument } from './PublishedArtifactModel';

/** What one counted view changes besides the per-day bucket and `lastViewedAt`. */
export type PublishedArtifactViewBump = {
  /** Counters to increment, e.g. `{ viewCount: 1 }`. */
  inc: Record<string, number>;
  /** Extra fields to set in the same write, e.g. a share link's `lastViewedAt`. */
  set?: Record<string, unknown>;
  /** Array filters the `inc`/`set` paths use. Must not use the identifier `today`. */
  arrayFilters?: Record<string, unknown>[];
};

/**
 * Record one counted view on the page `filter` matches: the caller's counters, today's
 * `dailyViews` bucket and `lastViewedAt`, all in one atomic update. Appending a new day trims the
 * series to DAILY_VIEWS_KEPT. Deciding whether a view counts (owner, crawler) is the caller's job.
 */
export async function recordPublishedArtifactView(
  filter: QueryFilter<IPublishedArtifactDocument>,
  bump: PublishedArtifactViewBump,
  now: Date = new Date()
): Promise<void> {
  const day = utcDayKey(now);
  const $set = { ...bump.set, lastViewedAt: now };
  const callerFilters = bump.arrayFilters ?? [];

  const bumpToday = () =>
    PublishedArtifact.updateOne(
      { ...filter, 'dailyViews.day': day },
      { $inc: { ...bump.inc, 'dailyViews.$[today].count': 1 }, $set },
      { arrayFilters: [...callerFilters, { 'today.day': day }], runValidators: true }
    );
  if ((await bumpToday()).matchedCount > 0) return;

  const appended = await PublishedArtifact.updateOne(
    { ...filter, 'dailyViews.day': { $ne: day } },
    {
      $inc: bump.inc,
      $set,
      $push: { dailyViews: { $each: [{ day, count: 1 }], $slice: -DAILY_VIEWS_KEPT } },
    },
    { arrayFilters: callerFilters, runValidators: true }
  );
  if (appended.matchedCount > 0) return;

  // A concurrent view appended today's bucket between the two writes (or the page is gone).
  await bumpToday();
}
