import type { IChatHistoryItemRepository } from '@bike4mind/common';
import type { Logger } from '@bike4mind/observability';

/**
 * The `attachmentsSentBy` value to store with a message's `fileIds`. A re-send repeats stored ids the caller
 * did not choose, so the caller is recorded only when no message of the notebook names one of them under a
 * different sender or none. Every writer that names a sender uses this. A retry that adds no file id keeps the
 * stored value instead; one that adds an id calls this before the overwrite.
 */
export const resolveAttachmentSender = async (
  quests: Pick<IChatHistoryItemRepository, 'existsFileFromOtherSender'>,
  { sessionId, fileIds, userId }: { sessionId: string; fileIds: string[] | undefined; userId: string },
  logger: Pick<Logger, 'warn'>
): Promise<string | undefined> => {
  if (!fileIds?.length) return userId;
  try {
    return (await quests.existsFileFromOtherSender(sessionId, fileIds, userId)) ? undefined : userId;
  } catch (error) {
    logger.warn('Could not check who sent these attachments; storing no sender', { sessionId, error });
    return undefined;
  }
};
