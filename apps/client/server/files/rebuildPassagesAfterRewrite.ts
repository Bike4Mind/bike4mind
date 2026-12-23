import { fabFileRepository } from '@bike4mind/database/models/content/FabFileModel';
import type { Logger } from '@bike4mind/observability';
import { getSourceQueueUrl } from '@bike4mind/server-utils/utils/dlqRegistry';
import { sendToQueue } from '@bike4mind/server-utils/utils/sqs';

/**
 * Call after a file's new content is committed: marks its stored passages stale, so chat stops
 * reading them, and queues one rebuild under the file OWNER's id. No-op for a never-chunked file.
 *
 * Never throws, because the edit is already saved. If only the send fails, chat reads the raw file
 * and the chunk rescue sweep picks the file up later (only while `enableAutoChunk` is on).
 */
export async function rebuildPassagesAfterRewrite(
  file: { id: string; userId: string },
  logger: Pick<Logger, 'error'>
): Promise<void> {
  try {
    const [reset] = await fabFileRepository.resetChunkStateByIds([file.id], { supersedeRunning: true });
    if (!reset) return;

    await sendToQueue(getSourceQueueUrl('fabFileChunkQueue'), { fabFileId: file.id, userId: file.userId });
  } catch (error) {
    logger.error('Failed to queue a passage rebuild after a content rewrite', { error, fabFileId: file.id });
  }
}
