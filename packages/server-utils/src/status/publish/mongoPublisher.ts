import { StatusSnapshot, type IStatusSnapshotDoc } from '@bike4mind/database';
import { isDuplicateKeyError } from '../../utils/isDuplicateKeyError';
import {
  isContentAddressed,
  isS3OnlyKind,
  PublishDeadlineError,
  serializePublicFile,
  type PublishBatch,
  type PublishContext,
  type PublishOutcome,
  type StatusPublisher,
} from './types';

const MAX_WRITE_ATTEMPTS = 3;

function assertBeforeDeadline(ctx: PublishContext): void {
  if (ctx.nowMs() >= ctx.deadlineAt) throw new PublishDeadlineError();
}

/**
 * Writes where the stored seq is lower or the key is new. Another writer may insert the key
 * between the two steps, so a lost insert goes back to the guarded update against the row that won.
 */
async function writeIfNewer(doc: IStatusSnapshotDoc): Promise<boolean> {
  for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt += 1) {
    const updated = await StatusSnapshot.updateOne(
      { key: doc.key, seq: { $lt: doc.seq } },
      { $set: doc, $unset: { publishError: '' } },
      { runValidators: true }
    );
    if (updated.matchedCount > 0) return true;

    try {
      const inserted = await StatusSnapshot.updateOne(
        { key: doc.key },
        { $setOnInsert: doc },
        { upsert: true, runValidators: true }
      );
      if (inserted.upsertedCount > 0) return true;
    } catch (error) {
      if (!isDuplicateKeyError(error)) throw error;
    }

    const stored = await StatusSnapshot.findOne({ key: doc.key }).select('seq').lean<{ seq: number } | null>();
    if (stored && stored.seq >= doc.seq) return false;
  }
  throw new Error('a status snapshot write did not settle');
}

/** Keeps the latest snapshot of each file in statusSnapshots; a file is written only where the stored seq is lower. */
export function createMongoPublisher(): StatusPublisher {
  return {
    name: 'mongo',
    async publish(batch: PublishBatch, ctx: PublishContext): Promise<PublishOutcome> {
      // S3-only kinds (feeds, badges, unfurl stubs): the app's own route renders them from the stored files.
      const prepared = batch.files
        .filter(file => !isS3OnlyKind(file.kind))
        .map(file => ({ file, ...serializePublicFile(file) }));
      const stored = new Map(
        (
          await StatusSnapshot.find({ key: { $in: prepared.map(item => item.file.key) } })
            .select('key etag seq')
            .lean<{ key: string; etag: string; seq: number }[]>()
        ).map(doc => [doc.key, doc])
      );

      // Deleted first: a failed run leaves incidents.json stale, so the next run retries the delete.
      let deleted = 0;
      if (batch.deleteKeys.length > 0) {
        assertBeforeDeadline(ctx);
        const result = await StatusSnapshot.deleteMany({ key: { $in: batch.deleteKeys }, seq: { $lt: ctx.seq } });
        deleted = result.deletedCount ?? 0;
      }

      let written = 0;
      let skipped = 0;
      for (const { file, body, etag } of prepared) {
        const current = stored.get(file.key);
        const unchanged = current && isContentAddressed(file.kind) && current.etag === etag;
        if (current && (current.seq >= ctx.seq || unchanged)) {
          skipped += 1;
          continue;
        }
        assertBeforeDeadline(ctx);
        const wrote = await writeIfNewer({
          kind: file.kind,
          key: file.key,
          body,
          etag,
          seq: ctx.seq,
          generatedAt: ctx.now,
          probesAsOf: ctx.probesAsOf,
          publishedAt: ctx.now,
        });
        if (wrote) written += 1;
        else skipped += 1;
      }

      return { written, skipped, deleted };
    },
  };
}
