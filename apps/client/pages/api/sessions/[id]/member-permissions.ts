import { z } from 'zod';
import { Permission, redactSessionForClient } from '@bike4mind/common';
import {
  fabFileRepository,
  organizationRepository,
  sessionRepository,
  userRepository,
  withTransaction,
} from '@bike4mind/database';
import { sharingService } from '@bike4mind/services';
import { baseApi } from '@server/middlewares/baseApi';
import { BadRequestError } from '@bike4mind/server-utils/utils/errors';
import { Request } from 'express';

const bodySchema = z.object({
  userId: z.string().min(1),
  permissions: z.array(z.enum(Permission)).min(1),
});

/**
 * PATCH /api/sessions/[id]/member-permissions - the session's owner replaces the permissions on one
 * member's direct share (`{ userId, permissions }`). Internal web route, not a public contract.
 */
const handler = baseApi({ auth: 'jwtOnly' }).patch(async (req: Request<{}, {}, unknown, { id?: string }>, res) => {
  const id = req.query.id;
  if (typeof id !== 'string' || !id) throw new BadRequestError('Invalid session id');
  const body = bodySchema.parse(req.body);

  // One transaction, as revoke: the session row and the rows on its knowledge files change together.
  const session = await withTransaction(() =>
    sharingService.setSessionMemberPermissions(
      req.user.id,
      { ...body, id },
      {
        db: {
          sessions: sessionRepository,
          fabFiles: fabFileRepository,
          users: userRepository,
          organizations: organizationRepository,
        },
      }
    )
  );

  return res.json(redactSessionForClient(session));
});

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
