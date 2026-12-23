import { fabFileRepository } from '@bike4mind/database/models/content/FabFileModel';
import { withTransaction } from '@bike4mind/db-core';
import type { Logger } from '@bike4mind/observability';
import { getSourceQueueUrl } from '@bike4mind/server-utils/utils/dlqRegistry';
import { sendToQueue } from '@bike4mind/server-utils/utils/sqs';

/**
 * Marks a rewritten file's stored passages stale, so chat stops reading them. Run it in the SAME
 * transaction as the content commit: a rewrite saved without this mark keeps serving the old text,
 * and nothing would ever find the file to repair it. Returns whether there is anything to rebuild
 * (false for a never-chunked file).
 */
export async function markPassagesStale(fabFileId: string): Promise<boolean> {
  const reset = await fabFileRepository.resetChunkStateByIds([fabFileId], { supersedeRunning: true });
  return reset.length > 0;
}

/** Runs a content commit and `markPassagesStale` as one transaction. A lost commit marks nothing. */
export async function commitAndMarkPassagesStale(
  fabFileId: string,
  commit: () => Promise<boolean>
): Promise<{ committed: boolean; stale: boolean }> {
  return withTransaction(async () => {
    const committed = await commit();
    return { committed, stale: committed && (await markPassagesStale(fabFileId)) };
  });
}

/**
 * Queues one rebuild under the file OWNER's id. Call after the transaction closes, and only for a
 * file that was marked stale. Never throws, because the edit is already saved: if the send fails,
 * chat reads the raw file and the chunk rescue sweep picks the file up later (only while
 * `enableAutoChunk` is on).
 */
export async function queuePassageRebuild(
  file: { id: string; userId: string },
  logger: Pick<Logger, 'error'>
): Promise<void> {
  try {
    await sendToQueue(getSourceQueueUrl('fabFileChunkQueue'), { fabFileId: file.id, userId: file.userId });
  } catch (error) {
    logger.error('Failed to queue a passage rebuild after a content rewrite', { error, fabFileId: file.id });
  }
}
