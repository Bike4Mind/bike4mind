import { hasChunkContent } from '@bike4mind/common';
import { fabFileRepository } from '@bike4mind/database';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { baseApi } from '@server/middlewares/baseApi';
import { consumeFileUploadBudget } from '@server/files/fileUploadBudget';
import { resolveReprocessableFabFile } from '@server/files/resolveReprocessableFabFile';
import { BadRequestError, NotFoundError, parseOrBadRequest } from '@bike4mind/server-utils/utils/errors';
import { sendToQueue } from '@bike4mind/server-utils/utils/sqs';
import { getSourceQueueUrl } from '@bike4mind/server-utils/utils/dlqRegistry';
import { FILES_WRITE_SCOPES } from '@bike4mind/server-utils/files/fileScopes';
import { Request } from 'express';
import { z } from 'zod';

const RetryVectorizeInput = z.object({
  fabFileId: z.string().min(1),
  dataLakeId: z.string().min(1).optional(),
});

/**
 * POST /api/files/retry-vectorize  { fabFileId, dataLakeId? }
 *
 * Embeds only the chunks still missing vectors (no re-chunk) and gives the file a fresh set of
 * automatic tries. Free, unless the file was refused for lack of credits and so was never paid for.
 */
const handler = baseApi({ auth: 'jwtOnly', requiredScopes: FILES_WRITE_SCOPES }).post(
  asyncHandler(async (req: Request<unknown, unknown, z.infer<typeof RetryVectorizeInput>>, res) => {
    const { fabFileId, dataLakeId } = parseOrBadRequest(RetryVectorizeInput, req.body);

    const fabFile = await resolveReprocessableFabFile(req, fabFileId, dataLakeId);
    if (!fabFile) throw new NotFoundError('FabFile not found');
    if (fabFile.isChunking) throw new BadRequestError('FabFile is currently being chunked');
    if (!hasChunkContent(fabFile) || fabFile.vectorized) throw new BadRequestError('FabFile has nothing to retry');

    const queueUrl = getSourceQueueUrl('fabFileChunkQueue');
    if (!queueUrl) throw new Error('Chunk queue URL not found');

    const attemptedAt = new Date();
    const previous = await fabFileRepository.claimVectorizeRetry(fabFileId, attemptedAt);
    if (!previous) throw new BadRequestError('FabFile has nothing to retry yet or is already being retried');

    let messageId: string | undefined;
    try {
      // Spent after the claim, so a refused click does not use up an hourly slot.
      await consumeFileUploadBudget(req, 1);
      messageId = await sendToQueue(queueUrl, {
        fabFileId,
        userId: fabFile.userId,
        // Only a file refused for lack of credits is charged. One refused for access or a spend
        // limit is free but still has to fit the owner's embedding window.
        repair: previous.vectorizeFailureCause !== 'credits',
        enforceSpendWindow: previous.vectorizeFailureCause === 'access',
        retryAttemptedAt: attemptedAt.getTime(),
      });
    } catch (err) {
      await fabFileRepository.restoreVectorizeRetry(fabFileId, attemptedAt, previous);
      throw err;
    }

    return res.json({ messageId });
  })
);

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
