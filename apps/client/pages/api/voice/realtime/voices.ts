/**
 * GET /api/voice/realtime/voices - the voices a realtime call offers this user: the agent's own, then
 * each voice enabled in the voiceRealtimeVoices setting that the agent can speak in. Gated like
 * ./sessions.ts. Not a published endpoint.
 */
import { adminSettingsRepository } from '@bike4mind/database/models/infra/ops/AdminSettingsModel';
import { buildRealtimeVoiceOptions, DEFAULT_REALTIME_VOICES_SETTING } from '@bike4mind/common';
import type { RealtimeAgentVoiceSupport } from '@bike4mind/common';
import { getSettingsMap, getSettingsValue } from '@bike4mind/utils/settings';
import { baseApi } from '@server/middlewares/baseApi';
import { ForbiddenError, HTTPError } from '@bike4mind/server-utils/utils/errors';
import { assertRealtimeAgentReady } from '@server/voice/realtimeVoiceAgent';
import { Request } from 'express';

// Same as ./sessions.ts, so a call and its voice list fail the same way.
const notConfiguredError = () =>
  new HTTPError(503, 'Realtime voice is not configured. Ask an admin to check Voice settings.', {
    errorCode: 'provider_not_configured',
  });

const handler = baseApi({ auth: 'jwtOnly' }).get<Request>(async (req, res) => {
  const settings = await getSettingsMap(
    { adminSettings: adminSettingsRepository },
    { names: ['voiceRealtimeEnabled', 'voiceRealtimeAgentId', 'elevenLabsServerApiKey', 'voiceRealtimeVoices'] }
  );
  if (!getSettingsValue('voiceRealtimeEnabled', settings)) {
    throw new ForbiddenError('Realtime voice is not enabled');
  }
  const apiKey = getSettingsValue('elevenLabsServerApiKey', settings);
  const agentId = getSettingsValue('voiceRealtimeAgentId', settings);
  if (!apiKey || !agentId) throw notConfiguredError();

  const setting = getSettingsValue('voiceRealtimeVoices', settings, DEFAULT_REALTIME_VOICES_SETTING);
  // Unknown support offers the agent's own voice only: a voice the agent cannot speak in would fail mid-call.
  let agent: RealtimeAgentVoiceSupport = { voiceOverride: false, liveVoiceLabels: [] };
  try {
    agent = await assertRealtimeAgentReady(apiKey, agentId);
  } catch (error) {
    req.logger.error('[voice-realtime/voices] agent check failed', {
      err: error instanceof Error ? error.message : String(error),
    });
  }

  return res.status(200).json({ voices: buildRealtimeVoiceOptions(setting, agent) });
});

export default handler;
