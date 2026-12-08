import { connectDB, mongoose } from '@bike4mind/database';
import { Logger } from '@bike4mind/observability';
import { Config } from '@bike4mind/server-utils/utils/config';
import { flattenHeaders } from '@bike4mind/server-utils/utils/flattenHeaders';
import { serializeError } from '@bike4mind/server-utils/utils/serializeError';
import { handleVoiceLlmProxyTurn, type VoiceTurnResponse } from '@server/voice/llmProxyTurn';
import express, { type Express, type Request, type Response } from 'express';
import { bodyParserErrorHandler, requestIdFrom } from './preStreamErrors';

// ElevenLabs appends /chat/completions to the agent's Custom LLM URL (<host>/api/voice/v2/llm-proxy).
export const VOICE_LLM_PROXY_ENDPOINT = '/api/voice/v2/llm-proxy/chat/completions';

/**
 * The voice v2 Custom LLM endpoint ElevenLabs calls on every turn of a call. It runs here rather
 * than in the Next server so each turn streams as it is generated, with no cold start and no
 * function timeout. Anonymous: the signed session token in the body is the auth.
 */
export function registerVoiceLlmProxyRoutes(app: Express, track: (p: Promise<void>) => void): void {
  app.post(VOICE_LLM_PROXY_ENDPOINT, express.json({ limit: '256kb' }), (req: Request, res: Response) => {
    // Track the whole turn, not the response: its cleanup runs after the reply has ended.
    track(runTurn(req, res));
  });
  app.use(
    VOICE_LLM_PROXY_ENDPOINT,
    bodyParserErrorHandler({ endpoint: VOICE_LLM_PROXY_ENDPOINT, logTag: '[voice-v2/llm-proxy]' })
  );
}

async function runTurn(req: Request, res: Response): Promise<void> {
  const requestId = requestIdFrom(flattenHeaders(req.headers));
  const logger = new Logger({
    metadata: { service: 'chatCompletion', endpoint: VOICE_LLM_PROXY_ENDPOINT, requestId },
  });

  try {
    if (mongoose.connection.readyState !== 1) {
      await connectDB(Config.MONGODB_URI.replace('%STAGE%', Config.STAGE), logger);
    }
    await handleVoiceLlmProxyTurn({ body: req.body, res: res as unknown as VoiceTurnResponse, logger, requestId });
  } catch (err) {
    logger.error('[voice-v2/llm-proxy] turn failed before it could answer', { error: serializeError(err) });
    if (!res.headersSent) res.status(503).json({ error: 'Service temporarily unavailable', request_id: requestId });
    else if (!res.writableEnded) res.end();
  }
}
