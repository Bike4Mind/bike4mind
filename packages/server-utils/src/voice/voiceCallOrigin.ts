import { z } from 'zod';
import { CLIENT_SURFACES } from '@bike4mind/common';
import { cacheRepository } from '@bike4mind/database/models/infra/ops/CacheModel';
import type { Logger } from '@bike4mind/observability';
import type { RequestOrigin } from '../generationJobs/requestOrigin';
import { REALTIME_VOICE_HOLD_SECONDS } from './voiceSessionLimits';

// Outlives the hold so a closing frame sent at the very end of a call still finds its origin.
const ORIGIN_TTL_MS = (REALTIME_VOICE_HOLD_SECONDS + 10 * 60) * 1000;

const originSchema = z.object({ client: z.enum(CLIENT_SURFACES).optional(), impersonated: z.boolean().optional() });

const originKey = (sessionId: string) => `voice-call-origin:${sessionId}`;

/**
 * Keeps where an OpenAI realtime call was started for apps/client/server/websocket/voiceSessionEnded.ts, whose
 * socket frames do not say which client sent them. Never throws: a lost entry only leaves the client unknown.
 */
export async function rememberVoiceCallOrigin(sessionId: string, origin: RequestOrigin, logger: Logger): Promise<void> {
  try {
    await cacheRepository.createOrUpdate({
      key: originKey(sessionId),
      result: origin,
      expiresAt: new Date(Date.now() + ORIGIN_TTL_MS),
    });
  } catch (error) {
    logger.warn('failed to store the voice call origin', { error });
  }
}

/** The origin stored for the session's call; empty when there is none. Never throws. */
export async function readVoiceCallOrigin(sessionId: string, logger: Logger): Promise<RequestOrigin> {
  try {
    const entry = await cacheRepository.findByKey(originKey(sessionId));
    return originSchema.safeParse(entry?.result).data ?? {};
  } catch (error) {
    logger.warn('failed to read the voice call origin', { error });
    return {};
  }
}
