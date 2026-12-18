import { isTemporarySession } from '@bike4mind/common';
import { withEventContext } from '@workers/utils/eventContext';
import { NotebookCurationEvents } from '@bike4mind/server-utils/utils/eventBus';
import { Session, User } from '@bike4mind/database';
import { sendToQueue } from '@bike4mind/server-utils/utils/sqs';
import { Resource } from 'sst';

export const handler = withEventContext(async (event, logger) => {
  const {
    sessionId,
    userId,
    curationJobId,
    batchJobId,
    batchIndex,
    batchTotal,
    curationType,
    artifactTypes,
    exportFormat,
    customNotebookName,
    billing,
  } = NotebookCurationEvents.Start.schema.parse(event.properties);

  logger.updateMetadata({
    sessionId,
    userId,
    curationJobId,
    batchJobId: batchJobId || 'none',
    batchIndex: batchIndex ?? -1,
    batchTotal: batchTotal ?? 1,
    curationType: curationType || 'transcript',
    artifactTypes: artifactTypes || 'all',
    exportFormat: exportFormat || 'markdown',
    hasCustomNotebookName: Boolean(customNotebookName),
  });

  const batchInfo = batchJobId ? ` [Batch ${batchIndex! + 1}/${batchTotal}]` : '';
  logger.info(
    `Processing notebook curation start event for session ${sessionId}${batchInfo} (type: ${curationType || 'transcript'}, artifacts: ${artifactTypes && artifactTypes.length > 0 ? artifactTypes.join(', ') : 'all'}, format: ${exportFormat || 'markdown'})`
  );

  try {
    const session = await Session.findById(sessionId);
    if (!session) {
      logger.warn(`Session ${sessionId} not found`);
      return;
    }
    // Curation exports the chat into a notebook file, which a temporary session never becomes.
    if (isTemporarySession(session)) {
      logger.warn(`Session ${sessionId} is temporary; not curating it`);
      return;
    }

    const user = await User.findById(userId ?? session.userId);
    if (!user) {
      logger.error(`User not found`);
      return;
    }

    const queueUrl = Resource.notebookCurationQueue?.url;
    if (!queueUrl) throw new Error('Curation queue URL not found');

    const messageId = await sendToQueue(queueUrl, {
      sessionId,
      userId: userId ?? session.userId,
      curationJobId,
      batchJobId,
      batchIndex,
      batchTotal,
      curationType,
      artifactTypes,
      exportFormat,
      customNotebookName,
      billing,
    });

    logger.info(`Successfully queued notebook curation for session ${sessionId}, messageId: ${messageId}`);
  } catch (error) {
    logger.error(`Failed to queue notebook curation for ${sessionId}:`, error);

    try {
      await NotebookCurationEvents.Error.publish({
        curationJobId,
        sessionId,
        userId,
        error: error instanceof Error ? error.message : 'Unknown error',
        stage: 'loading',
      });
    } catch (publishError) {
      logger.error('Failed to publish error event:', publishError);
    }

    throw error;
  }
});
