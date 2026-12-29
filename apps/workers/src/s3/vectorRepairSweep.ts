import { FabFile } from '@bike4mind/database';
import type { Logger } from '@bike4mind/observability';
import { sendToQueue } from '@bike4mind/server-utils/utils/sqs';
import { Resource } from 'sst';
import { buildVectorRepairScanFilter, CHUNK_CLAIM_STALE_MS, VECTOR_REPAIR_MIN_AGE_MS } from './chunkScan';

const ENQUEUE_CONCURRENCY = 10;

/**
 * Re-send the missing vectors of stuck files through the chunk queue, which resumes the fan-out
 * without re-chunking. `repair: true` makes the run free of credits. Each file is claimed (and one
 * try counted) before its send; a failed send gives the try back.
 */
export async function runVectorRepairSweep({ limit, logger }: { limit: number; logger: Logger }): Promise<number> {
  const now = Date.now();
  const attemptedAt = new Date(now);
  const filter = buildVectorRepairScanFilter(
    new Date(now - VECTOR_REPAIR_MIN_AGE_MS),
    new Date(now - CHUNK_CLAIM_STALE_MS)
  );
  const candidates = await FabFile.find(filter).select('_id userId').limit(limit).lean();
  if (candidates.length === 0) return 0;

  const queueUrl = Resource.fabFileChunkQueue.url;
  let sent = 0;
  const repairOne = async (file: (typeof candidates)[number]) => {
    const fabFileId = String(file._id);
    try {
      const previous = await FabFile.findOneAndUpdate(
        { _id: file._id, ...filter },
        // A cleared cause marks the run as in progress; `error` stays so a repeat failure is not re-counted.
        {
          $inc: { vectorizeRepairAttempts: 1 },
          $set: { vectorizeRepairAttemptedAt: attemptedAt, vectorizeFailureCause: null },
        },
        { runValidators: true, returnDocument: 'before' }
      );
      if (!previous) return;
      try {
        await sendToQueue(queueUrl, {
          fabFileId,
          userId: String(file.userId),
          repair: true,
          repairAttemptedAt: now,
        });
      } catch (err) {
        await FabFile.updateOne(
          { _id: file._id, vectorizeRepairAttemptedAt: attemptedAt, vectorizeFailureCause: null },
          {
            $inc: { vectorizeRepairAttempts: -1 },
            $set: { vectorizeRepairAttemptedAt: null, vectorizeFailureCause: previous.vectorizeFailureCause ?? null },
          },
          { runValidators: true }
        );
        throw err;
      }
      sent++;
    } catch (err) {
      logger.error(`[vectorRepair] failed to re-enqueue ${fabFileId}: ${err}`);
    }
  };

  for (let i = 0; i < candidates.length; i += ENQUEUE_CONCURRENCY) {
    await Promise.all(candidates.slice(i, i + ENQUEUE_CONCURRENCY).map(repairOne));
  }
  logger.info(`[vectorRepair] re-enqueued ${sent} of ${candidates.length} file(s) short of vectors`);
  return sent;
}
