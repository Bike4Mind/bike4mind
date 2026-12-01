import { StatusSnapshot } from '@bike4mind/database';
import {
  isContentAddressed,
  serializePublicFile,
  type PublishBatch,
  type PublishContext,
  type PublishOutcome,
  type StatusPublisher,
} from './types';

type SnapshotOps = Parameters<typeof StatusSnapshot.bulkWrite>[0];

/** Keeps the latest snapshot of each file in statusSnapshots; a file is written only where the stored seq is lower. */
export function createMongoPublisher(): StatusPublisher {
  return {
    name: 'mongo',
    async publish(batch: PublishBatch, ctx: PublishContext): Promise<PublishOutcome> {
      const prepared = batch.files.map(file => ({ file, ...serializePublicFile(file) }));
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
        const result = await StatusSnapshot.deleteMany({ key: { $in: batch.deleteKeys }, seq: { $lt: ctx.seq } });
        deleted = result.deletedCount ?? 0;
      }

      const ops: SnapshotOps = [];
      let skipped = 0;
      for (const { file, body, etag } of prepared) {
        const current = stored.get(file.key);
        const unchanged = current && isContentAddressed(file.kind) && current.etag === etag;
        if (current && (current.seq >= ctx.seq || unchanged)) {
          skipped += 1;
          continue;
        }
        const doc = {
          kind: file.kind,
          key: file.key,
          body,
          etag,
          seq: ctx.seq,
          generatedAt: ctx.now,
          probesAsOf: ctx.probesAsOf,
          publishedAt: ctx.now,
        };
        ops.push(
          current
            ? {
                updateOne: {
                  filter: { key: file.key, seq: { $lt: ctx.seq } },
                  update: { $set: doc, $unset: { publishError: '' } },
                },
              }
            : { updateOne: { filter: { key: file.key }, update: { $setOnInsert: doc }, upsert: true } }
        );
      }
      if (ops.length > 0) await StatusSnapshot.bulkWrite(ops, { ordered: true });

      return { written: ops.length, skipped, deleted };
    },
  };
}
