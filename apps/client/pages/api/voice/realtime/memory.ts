/**
 * POST /api/voice/realtime/memory - what the caller has saved about themselves, for the agent on
 * a realtime voice call: with no query the facts worth knowing up front, with one the facts that
 * match it. Reads the caller's own memory only. Not a published endpoint.
 */
import { adminSettingsRepository } from '@bike4mind/database/models/infra/ops/AdminSettingsModel';
import { sessionRepository } from '@bike4mind/database/models/auth/SessionModel';
import { isExperimentalFeatureEnabled, isTemporarySession } from '@bike4mind/common';
import { assertAiAccessAllowed } from '@bike4mind/server-utils/auth/assertAiAccessAllowed';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import { BadRequestError, ForbiddenError, NotFoundError } from '@bike4mind/server-utils/utils/errors';
import { isValidObjectId } from '@bike4mind/server-utils/utils/objectId';
import { getSettingsMap, getSettingsValue } from '@bike4mind/utils/settings';
import { baseApi } from '@server/middlewares/baseApi';
import { callerMemoryFacts } from '@server/voice/realtimeCallerMemory';
import { Request } from 'express';
import { z } from 'zod';

const bodySchema = z.object({
  query: z.string().max(500).optional(),
  /** The notebook the call runs in, when it has one yet. */
  sessionId: z.string().optional(),
});

// Browser only, like the session start route: the facts go to a call the browser runs.
const handler = baseApi({ auth: 'jwtOnly', allowedMethods: ['POST'] })
  // One request opens a call and one more runs per lookup; each lookup embeds its query.
  .use(rateLimit({ limit: 240, windowMs: 60 * 60 * 1000, bucket: 'voice-realtime-memory' }))
  .post<Request>(async (req, res) => {
    const user = req.user!;
    assertAiAccessAllowed(user);

    const parsed = bodySchema.safeParse(req.body ?? {});
    if (!parsed.success) throw new BadRequestError('Invalid request body');
    const query = parsed.data.query?.trim() || undefined;
    const { sessionId } = parsed.data;
    if (sessionId !== undefined && !isValidObjectId(sessionId)) throw new NotFoundError('Session not found');

    const [settings, session] = await Promise.all([
      getSettingsMap(
        { adminSettings: adminSettingsRepository },
        { names: ['voiceRealtimeEnabled', 'EnableMementos'], skipCache: true }
      ),
      sessionId ? sessionRepository.findByIdAndUserId(sessionId, user.id) : null,
    ]);
    if (!getSettingsValue('voiceRealtimeEnabled', settings)) {
      throw new ForbiddenError('Realtime voice is not enabled');
    }
    if (sessionId && !session) throw new NotFoundError('Session not found');

    // Chat's rule (resolveMementoGates): the older memory needs the admin setting and the caller's
    // own switch, the newer one the caller's opt-in. A temporary notebook never uses memory.
    const memoryOn =
      (Boolean(getSettingsValue('EnableMementos', settings)) && isExperimentalFeatureEnabled(user, 'enableMementos')) ||
      isExperimentalFeatureEnabled(user, 'enableMementosV2');
    if (!memoryOn || isTemporarySession(session)) return res.status(200).json({ facts: [] });

    return res.status(200).json({ facts: await callerMemoryFacts(user.id, query) });
  });

export default handler;
