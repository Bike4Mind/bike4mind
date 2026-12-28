import { FabFile, FabFileChunk } from '@bike4mind/database';
import { type MigrationFile } from './index';

const BATCH_SIZE = 500;
/** Stops short of the migrator Lambda's timeout; the next run resumes where the selection left off. */
const TIME_BUDGET_MS = 5 * 60_000;
// Every stored refusal that means "never paid": see creditService's hold and new-account cap copy.
const CREDIT_REFUSAL =
  /enough credits|insufficient credits|member credit limit has been reached|new accounts can spend/i;
// Stored refusals from the embedding window, free-tier limits and spend freezes.
const OWNER_LIMIT_REFUSAL =
  /^(?:File indexing was not run:|Daily free-tier (?:credit|usage) limit reached\.|Spending is paused for this )/;
const ownerCause = (error: string) =>
  CREDIT_REFUSAL.test(error) ? 'credits' : OWNER_LIMIT_REFUSAL.test(error) ? 'access' : null;

/**
 * `vectorized` was stamped when chunks were saved, so files whose vectorize failed still read true.
 * Recount from the chunks (the stored count can be stale): fully covered files get their count
 * fixed, the rest read false and are handed to the repair sweep. Files refused for credits or an
 * indexing limit are marked so the sweep leaves them for their owner.
 */
const migration: MigrationFile = {
  id: 20261223011407,
  name: 'backfill-vectors-pending-since',
  rerunSafe: 'Every row it updates leaves the selection, by vectorsPendingSince or by a complete count.',

  up: async ctx => {
    const candidates = FabFile.collection.find(
      {
        chunkCount: { $gt: 0 },
        deletedAt: null,
        vectorsPendingSince: null,
        $expr: { $lt: [{ $ifNull: ['$vectorizedChunkCount', 0] }, '$chunkCount'] },
      },
      {
        projection: {
          _id: 1,
          chunkCount: 1,
          vectorizedChunkCount: 1,
          error: 1,
          vectorizeFailureCause: 1,
          updatedAt: 1,
        },
      }
    );

    let pending = 0;
    let complete = 0;
    const startedAt = ctx?.startedAt.getTime() ?? Date.now();
    let outOfTime = false;
    let changed = 0;
    let batch: Array<{
      _id: unknown;
      chunkCount: number;
      updatedAt?: Date | null;
      vectorizedChunkCount?: number | null;
      error?: string | null;
      vectorizeFailureCause?: string | null;
    }> = [];

    const flush = async () => {
      if (batch.length === 0) return;
      const rows = await FabFileChunk.aggregate<{ _id: string; total: number; covered: number }>([
        { $match: { fabFileId: { $in: batch.map(f => String(f._id)) } } },
        {
          $group: {
            _id: '$fabFileId',
            total: { $sum: 1 },
            covered: { $sum: { $cond: [{ $gt: [{ $size: { $ifNull: ['$vector', []] } }, 0] }, 1, 0] } },
          },
        },
      ]);
      const byFile = new Map(rows.map(r => [String(r._id), r]));
      const now = new Date();
      const { matchedCount } = await FabFile.collection.bulkWrite(
        batch.map(file => {
          // Missing chunk rows count as short too, not only rows without a vector.
          const row = byFile.get(String(file._id));
          const isShort = !row || row.covered < row.total || row.total < file.chunkCount;
          const cause = ownerCause(file.error ?? '');
          if (isShort) pending++;
          else complete++;
          const $set = isShort
            ? {
                vectorized: false,
                vectorsPendingSince: now,
                vectorizeRepairAttempts: 0,
                ...(cause ? { vectorizeFailureCause: cause } : {}),
              }
            : { vectorized: true, vectorizedChunkCount: file.chunkCount };
          // A worker can finish, fail or re-chunk the file after the count above; write only if it has not.
          const filter = {
            _id: file._id as never,
            deletedAt: null,
            updatedAt: file.updatedAt ?? null,
            vectorsPendingSince: null,
            chunkCount: file.chunkCount,
            vectorizedChunkCount: file.vectorizedChunkCount ?? null,
            error: file.error ?? null,
            vectorizeFailureCause: (file.vectorizeFailureCause ?? null) as never,
          };
          return { updateOne: { filter, update: { $set } } };
        }),
        { ordered: false }
      );
      changed += batch.length - matchedCount;
      batch = [];
    };

    for await (const file of candidates) {
      batch.push(file as unknown as (typeof batch)[number]);
      if (batch.length >= BATCH_SIZE) await flush();
      // Checked per row, so a sparse selection that rarely fills a batch still stops in time.
      outOfTime = Date.now() - startedAt > TIME_BUDGET_MS;
      if (outOfTime) break;
    }
    await flush();
    console.log(
      `[backfill-vectors-pending-since] ${pending} file(s) short of vectors, ${complete} recounted as complete`
    );
    if (outOfTime) return { incomplete: true, reason: 'time budget reached; the next run continues' };
    // A skipped row that is still short stays selected, so the next run recounts it.
    if (changed > 0) return { incomplete: true, reason: `${changed} file(s) changed during the recount` };
  },

  down: async () => {},
};

export default migration;
