/**
 * POST /api/v1/medium-descriptions - drafts a prompt and suggested params in one medium from a file in
 * another, so a client can prefill "Turn into...". The file is read through the same access-checked
 * loader as GET /api/v1/files/{id}, so an unreadable file is a 404; the model call is credit-metered
 * inside describeForMedium and a billing refusal propagates to errorHandler.
 */

import { createMediumDescriptionContract } from '@bike4mind/common';
import { getHttpStatus } from '@bike4mind/utils';
import {
  DescribeFailedError,
  DescribeProviderUnavailableError,
  UnsupportedSourceError,
  describeForMedium,
} from '@server/ai/describeForMedium';
import { nextRouteForContract } from '@server/middlewares/defineNextRoute';
import { assertFilesReadScope } from '@bike4mind/server-utils/files/fileScopes';
import { loadAccessibleFabFile } from '@bike4mind/server-utils/files/loadAccessibleFabFile';
import { isValidObjectId } from '@bike4mind/server-utils/utils/objectId';
import { NotFoundError, UnprocessableEntityError } from '@bike4mind/server-utils/utils/errors';
import { admitRequestCompletion } from '@bike4mind/server-utils/utils/untrustedCompletionQuota';

const handler = nextRouteForContract(createMediumDescriptionContract).post(async (req, res) => {
  // The model reads the file's content with the key owner's access, so it is a files read.
  assertFilesReadScope(req);
  const { file_id: fileId, target, source_prompt: sourcePrompt } = req.validated;
  // A malformed id is a 404, not a CastError from deep in the query (CONVENTIONS.md status table).
  if (!isValidObjectId(fileId)) throw new NotFoundError('File not found');

  const file = await loadAccessibleFabFile(req, fileId);

  const quota = await admitRequestCompletion(req, { holdSlot: true });
  try {
    const draft = await describeForMedium(
      {
        file: {
          fileName: file.fileName,
          mimeType: file.mimeType,
          fileSize: file.fileSize,
          notes: file.notes,
          fileUrl: file.fileUrl,
        },
        target,
        sourcePrompt,
      },
      req
    );
    res.setHeader('Cache-Control', 'private, no-store');
    return res.json(draft);
  } catch (error) {
    if (error instanceof UnsupportedSourceError) throw new UnprocessableEntityError(error.message);
    if (error instanceof DescribeProviderUnavailableError) {
      req.logger.warn('Medium description provider not configured', error.cause ?? error);
      return res.status(503).json({
        error: 'No operations model is configured on this deployment.',
        errorCode: 'provider_not_configured',
      });
    }
    if (error instanceof DescribeFailedError) {
      req.logger.error('Medium description failed', error.cause ?? error);
      const status = error.cause instanceof Error ? getHttpStatus(error.cause) : undefined;
      if (status === 401 || status === 403) {
        return res.status(401).json({
          error: 'The description provider rejected the configured credential.',
          errorCode: 'provider_rejected',
        });
      }
      return res.status(502).json({ error: 'Medium description failed' });
    }
    throw error;
  } finally {
    await quota.release();
  }
});

export default handler;
