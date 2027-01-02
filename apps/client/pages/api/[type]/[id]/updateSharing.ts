import { asyncHandler } from '@server/middlewares/asyncHandler';
import { baseApi } from '@server/middlewares/baseApi';
import { NotFoundError } from '@bike4mind/server-utils/utils/errors';
import { sharingService } from '@bike4mind/services';
import { sessionRepository, fabFileRepository, organizationRepository } from '@bike4mind/database';
import { browserFileStorage } from '@bike4mind/server-utils/files/browserFileSigner';
import { z } from 'zod';
import { redactSessionForClient, type ISession } from '@bike4mind/common';

interface SharingParams {
  id?: string;
  type?: string;
}

const UpdateSharingRequestSchema = z.object({
  isGlobalRead: z.boolean(),
  isGlobalWrite: z.boolean(),
});

// This endpoint is dispatched at different paths depending on the document type.
const handler = baseApi().put(
  asyncHandler<{}, unknown, unknown, SharingParams>(async (req, res) => {
    const { type, id } = req.query;
    const { isGlobalRead, isGlobalWrite } = UpdateSharingRequestSchema.parse(req.body);

    if (!id) {
      throw new NotFoundError(`${type || 'Document'} not found`);
    }
    if (type !== 'files' && type !== 'sessions') {
      throw new NotFoundError(`Unrecognized type ${type}`);
    }

    // Authorization lives in the service: share access, plus update access to change isGlobalWrite.
    const updatedDocument = await sharingService.updateDocumentSharing(
      req.user,
      { id, type, isGlobalRead, isGlobalWrite },
      {
        db: { sessions: sessionRepository, fabFiles: fabFileRepository, organizations: organizationRepository },
        storage: browserFileStorage(),
      }
    );

    return res.json(
      type === 'sessions' ? redactSessionForClient(updatedDocument as unknown as ISession) : updatedDocument
    );
  })
);

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
