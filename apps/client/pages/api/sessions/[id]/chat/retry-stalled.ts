import { requestStalledRetry } from '@bike4mind/server-utils/managers/sessionManager';
import { BadRequestError, NotFoundError } from '@bike4mind/server-utils/utils/errors';
import { isValidObjectId } from '@bike4mind/server-utils/utils/objectId';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { baseApi } from '@server/middlewares/baseApi';

/**
 * Retries a reply whose model stopped responding, inside the same turn (see requestStalledRetry).
 * Internal web route, not a public contract: it answers a stalled state only the chat UI can see,
 * so it takes the JWT path rather than the api-key one its `stop-reply` sibling leaves open.
 */
const handler = baseApi({ auth: 'jwtOnly' }).post(
  asyncHandler<{}, unknown, { questId?: unknown }, { id?: string }>(async (req, res) => {
    const { id: sessionId } = req.query;
    if (!sessionId) throw new NotFoundError('Session not found');
    const { questId } = req.body;
    if (typeof questId !== 'string' || !isValidObjectId(questId)) throw new BadRequestError('Invalid questId');

    const requested = await requestStalledRetry(sessionId, req.ability!, questId);
    return res.json({ requested });
  })
);

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
