/**
 * GET /api/admin/voice-realtime/agent-voices - the realtime call agent's supported voices, for the
 * admin live call voice list (app/components/admin/RealtimeVoicesSetting.tsx). Read through the same
 * cached agent check a call uses, so it shows what users are offered.
 */
import { adminSettingsRepository } from '@bike4mind/database/models/infra/ops/AdminSettingsModel';
import { getSettingsMap, getSettingsValue } from '@bike4mind/utils/settings';
import { adminApi } from '@server/middlewares/adminApi';
import { assertRealtimeAgentReady, type RealtimeAgentVoice } from '@server/voice/realtimeVoiceAgent';

export interface RealtimeAgentVoicesResponse {
  voiceOverride: boolean;
  supported: RealtimeAgentVoice[];
  error?: 'agent_unavailable' | 'not_configured';
}

const unavailable = (error: NonNullable<RealtimeAgentVoicesResponse['error']>): RealtimeAgentVoicesResponse => ({
  voiceOverride: false,
  supported: [],
  error,
});

const handler = adminApi({
  auth: 'jwtOnly',
  adminPermissions: { GET: 'settings:manage' },
}).get(async (req, res) => {
  const settings = await getSettingsMap(
    { adminSettings: adminSettingsRepository },
    { names: ['voiceRealtimeAgentId', 'elevenLabsServerApiKey'] }
  );
  const apiKey = getSettingsValue('elevenLabsServerApiKey', settings);
  const agentId = getSettingsValue('voiceRealtimeAgentId', settings);
  if (!apiKey || !agentId) {
    return res.status(200).json(unavailable('not_configured'));
  }

  try {
    const agent = await assertRealtimeAgentReady(apiKey, agentId);
    return res.status(200).json({
      voiceOverride: agent.voiceOverride,
      supported: agent.supportedVoices,
    } satisfies RealtimeAgentVoicesResponse);
  } catch (error) {
    // The editor still loads; the provider's message stays in the log.
    req.logger.error('[admin/voice-realtime/agent-voices] agent check failed', {
      err: error instanceof Error ? error.message : String(error),
    });
    return res.status(200).json(unavailable('agent_unavailable'));
  }
});

export default handler;
