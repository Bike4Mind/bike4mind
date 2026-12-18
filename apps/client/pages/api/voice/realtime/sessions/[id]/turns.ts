/**
 * POST /api/voice/realtime/sessions/{id}/turns - persist one exchange of a realtime voice call as a
 * chat message in the call's notebook. The browser holds the transcript (the audio never touches
 * us), so it reports each turn here; re-posting a turn id updates its row. Not a published endpoint.
 */
import { adminSettingsRepository } from '@bike4mind/database/models/infra/ops/AdminSettingsModel';
import { questRepository } from '@bike4mind/database/models/content/QuestModel';
import { sessionRepository } from '@bike4mind/database/models/auth/SessionModel';
import { chatMessageResponseSchema } from '@bike4mind/common';
import { getSettingsMap, getSettingsValue } from '@bike4mind/utils/settings';
import { baseApi } from '@server/middlewares/baseApi';
import { BadRequestError, ForbiddenError, NotFoundError } from '@bike4mind/server-utils/utils/errors';
import { isValidObjectId } from '@bike4mind/server-utils/utils/objectId';
import { respond } from '@server/utils/respond';
import { Request } from 'express';
import { z } from 'zod';

const MAX_TEXT_LENGTH = 20000;

const bodySchema = z.object({
  turnId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  prompt: z.string().max(MAX_TEXT_LENGTH),
  reply: z.string().max(MAX_TEXT_LENGTH),
});

const responseSchema = z.object({ quest: chatMessageResponseSchema });

// Browser only, like the session start route: the transcript comes from a call the browser runs.
const handler = baseApi({ auth: 'jwtOnly', allowedMethods: ['POST'] }).post<
  Request<unknown, unknown, unknown, { id: string }>
>(async (req, res) => {
  const { id } = req.query;
  if (!isValidObjectId(id)) throw new NotFoundError('Session not found');

  const settings = await getSettingsMap(
    { adminSettings: adminSettingsRepository },
    {
      names: ['voiceRealtimeEnabled'],
      skipCache: true,
    }
  );
  if (!getSettingsValue('voiceRealtimeEnabled', settings)) {
    throw new ForbiddenError('Realtime voice is not enabled');
  }

  // Owner-scoped: a turn is written only into the caller's own notebook.
  const session = await sessionRepository.findByIdAndUserId(id, req.user!.id);
  if (!session) throw new NotFoundError('Session not found');

  const parsed = bodySchema.safeParse(req.body ?? {});
  if (!parsed.success) throw new BadRequestError('Invalid request body');
  const prompt = parsed.data.prompt.trim();
  const reply = parsed.data.reply.trim();
  if (!prompt && !reply) throw new BadRequestError('A turn needs a prompt or a reply');

  const quest = await questRepository.upsertRealtimeVoiceTurn(session.id, parsed.data.turnId, req.user!.id, {
    prompt,
    reply,
  });
  if (!quest) throw new Error('Failed to save voice turn');

  return respond(res, responseSchema, { quest: quest.toJSON() });
});

export default handler;
