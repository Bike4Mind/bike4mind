import { addMessageToSession, getMessagesFromSession } from '@bike4mind/server-utils/managers/sessionManager';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { baseApi } from '@server/middlewares/baseApi';
import { assertApiKeyScope } from '@bike4mind/server-utils/middlewares/apiKeyScopeGate';
import { NotFoundError } from '@bike4mind/server-utils/utils/errors';
import { withSpaceReach } from '@bike4mind/server-utils/auth/spaceReach';
import { z } from 'zod';
import qs from 'qs';
import { secureParameters } from '@bike4mind/utils';
import { ApiKeyScope, chatMessageResponseSchema, queryBool } from '@bike4mind/common';
import { respond } from '@server/utils/respond';

const searchSchema = z.object({
  search: z.string().optional(),
  pagination: z
    .object({
      limit: z.coerce.number().positive().int().prefault(10),
      page: z.coerce.number().positive().int().prefault(1),
    })
    .optional(),
  all: queryBool,
  sort: z.enum(['asc', 'desc']).prefault('asc'),
});

const chatMessagePageResponseSchema = z.object({
  data: z.array(chatMessageResponseSchema),
  hasMore: z.boolean(),
});

// Door admits either notebook scope or admin:*; POST narrows to notebooks:write (or admin:*) below.
// Both admit legacy keys until the legacy window ends: the route was open to every key before.
const handler = baseApi({
  requiredScopes: [ApiKeyScope.READ_NOTEBOOKS, ApiKeyScope.WRITE_NOTEBOOKS, ApiKeyScope.ADMIN],
  grandfatherLegacyKeys: true,
})
  .get(
    asyncHandler<{}, unknown, unknown, { id?: string }>(async (req, res) => {
      const { id: sessionId } = req.query;
      const { search, ...options } = secureParameters(qs.parse(req.query), searchSchema);

      const result = await getMessagesFromSession(await withSpaceReach(req.user!), sessionId!, search, options);
      return respond(res, chatMessagePageResponseSchema, result);
    })
  )
  .post(
    asyncHandler<{}, unknown, unknown, { id?: string }>(async (req, res) => {
      assertApiKeyScope(
        req,
        [ApiKeyScope.WRITE_NOTEBOOKS, ApiKeyScope.ADMIN],
        'This API key is read-only for notebooks; notebooks:write is required',
        { grandfatherLegacyKeys: true }
      );
      const { id: sessionId } = req.query ?? {};
      // TODO: zod parse req.body from IChatHistoryItem
      const message = z
        .object({
          timestamp: z.coerce.date(),
          type: z.enum(['system', 'message', 'error'] as const),
          prompt: z.string(),
          reply: z.string().optional(),
          replies: z.array(z.string()).optional(),
        })
        .parse(req.body);

      if (!sessionId || !message) {
        throw new NotFoundError('Session not found');
      }

      const userId = req.user?.id;
      const result = await addMessageToSession(userId, sessionId, message, req.ability!);
      return respond(res, chatMessageResponseSchema, result.toJSON());
    })
  );

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
