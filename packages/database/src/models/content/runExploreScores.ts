import { computeExploreStats, type DailyViewBucket } from '@bike4mind/common';
import { PublishedArtifact } from './PublishedArtifactModel';

const BATCH_SIZE = 500;

/**
 * Recompute `exploreStats` on listed pages: every one, or only `publicIds`. Run every 15 minutes by the
 * explore-scores job (apps/workers/src/cron/exploreScores.ts); a page listed since the last run has no
 * stats yet and sorts after scored pages on Trending until then.
 * Leaves `updatedAt` alone: it is not an edit.
 */
export async function runExploreScores(
  options: { now?: Date; publicIds?: readonly string[] } = {}
): Promise<{ updated: number }> {
  const now = options.now ?? new Date();
  // Must imply the partial Explore indexes' filter, or every run scans the whole collection.
  const filter: Record<string, unknown> = { listedInExplore: true, visibility: 'public', deletedAt: null };
  if (options.publicIds) filter.publicId = { $in: [...options.publicIds] };

  const cursor = PublishedArtifact.find(filter)
    .select('_id dailyViews')
    .lean<Array<{ _id: unknown; dailyViews?: DailyViewBucket[] }>>()
    .cursor({ batchSize: BATCH_SIZE });

  let updated = 0;
  let batch: Parameters<typeof PublishedArtifact.bulkWrite>[0] = [];
  const flush = async () => {
    if (batch.length === 0) return;
    await PublishedArtifact.bulkWrite(batch, { ordered: false, timestamps: false });
    updated += batch.length;
    batch = [];
  };
  for await (const page of cursor) {
    const exploreStats = computeExploreStats({ dailyViews: page.dailyViews, reactions: [], now });
    batch.push({ updateOne: { filter: { _id: page._id }, update: { $set: { exploreStats } }, timestamps: false } });
    if (batch.length >= BATCH_SIZE) await flush();
  }
  await flush();
  return { updated };
}
