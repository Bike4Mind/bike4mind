import { fabFileRepository } from '@bike4mind/database';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { baseApi } from '@server/middlewares/baseApi';
import { consumeFileUploadBudget } from '@server/files/fileUploadBudget';
import { resolveReprocessableFabFile } from '@server/files/resolveReprocessableFabFile';
import { BadRequestError, NotFoundError, parseOrBadRequest } from '@bike4mind/server-utils/utils/errors';
import { sendToQueue } from '@bike4mind/server-utils/utils/sqs';
import { sendToClient } from '@bike4mind/server-utils/websocket/utils';
import { getSourceQueueUrl } from '@bike4mind/server-utils/utils/dlqRegistry';
import { FILES_WRITE_SCOPES } from '@bike4mind/server-utils/files/fileScopes';
import { Request } from 'express';
import { Resource } from 'sst';
import { z } from 'zod';

const ReprocessInput = z.object({
  fabFileId: z.string().min(1),
  dataLakeId: z.string().min(1).optional(),
});
type ReprocessBody = z.infer<typeof ReprocessInput>;

/**
 * POST /api/files/reprocess  { fabFileId, dataLakeId? }
 *
 * Re-runs chunking + vectorization for an existing fabFile. Unlike /api/files/chunk
 * (which requires a chunkSize and doesn't reset state), this resets the processing
 * flags and clears the "no extractable text" note so re-extraction starts clean -
 * useful for files that landed with 0 chunks (failed/partial extraction).
 *
 * `dataLakeId` is optional and names the lake whose manage rights the caller is invoking, for a
 * member file they do not own - see `resolveReprocessableFabFile` for why it is required to be
 * explicit.
 */
const handler = baseApi({ requiredScopes: FILES_WRITE_SCOPES }).post(
  asyncHandler(async (req: Request<unknown, unknown, ReprocessBody>, res) => {
    // Zod, not a hand-written `!fabFileId` check, for the same reason the whole-lake sibling
    // parses with `RechunkInput`: `dataLakeId` now flows straight into `assertLakeRebuildAccess`'s
    // id-or-slug lookup, and an untyped JSON body is not what that gate's `string` contract expects.
    const { fabFileId, dataLakeId } = parseOrBadRequest(ReprocessInput, req.body);

    const fabFile = await resolveReprocessableFabFile(req, fabFileId, dataLakeId);
    if (!fabFile) throw new NotFoundError('FabFile not found');
    if (fabFile.isChunking) throw new BadRequestError('FabFile is currently being chunked');
    await consumeFileUploadBudget(req, 1);

    // Shared with the bulk "Rebuild passages" wave so the two reset paths cannot drift on which
    // fields they clear - notably `error`, which this route previously left set: a file that chunked
    // then failed vectorization stayed invisible to both the lake's under-chunked detection and the
    // rescue sweep after a reprocess.
    // The check above is a read; this is the write that actually decides. A worker can claim the
    // file in between, in which case the reset skips it and returns nothing - carry on and we would
    // report 'ongoing' and hand back a messageId for a delivery that loses the worker CAS and
    // re-chunks nothing, leaving the user with no signal at all.
    const [reset] = await fabFileRepository.resetChunkStateByIds([fabFileId]);
    if (!reset) throw new BadRequestError('FabFile is currently being chunked');

    // To the CALLER, who is the one watching this file's row - not necessarily its owner, now that a
    // lake manager can reach this route for someone else's file.
    await sendToClient(req.user.id, Resource.websocket.managementEndpoint, {
      action: 'update_file_chunk_vector_status',
      fabFileId,
      chunkStatus: 'ongoing',
    });

    const queueUrl = getSourceQueueUrl('fabFileChunkQueue');
    if (!queueUrl) throw new Error('Chunk queue URL not found');

    // `fabFile.userId`, deliberately not the caller: the re-chunk runs under the file OWNER's
    // identity so its chunk policy and spend attribution are unchanged by who asked for the repair.
    const messageId = await sendToQueue(queueUrl, { fabFileId: fabFile.id, userId: fabFile.userId });

    return res.json({ messageId });
  })
);

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
