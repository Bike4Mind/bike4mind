import { adminSettingsRepository } from '@bike4mind/database';
import { getSettingsMap, getSettingsValue } from '@bike4mind/utils';
import { fetchElevenLabsVoices } from '@bike4mind/voice';
import { adminApi } from '@server/middlewares/adminApi';
import { BadGatewayError, HTTPError } from '@bike4mind/server-utils/utils/errors';

const handler = adminApi({ auth: 'jwtOnly', adminPermissions: { GET: 'support:read' } }).get(async (req, res) => {
  const settings = await getSettingsMap(
    { adminSettings: adminSettingsRepository },
    { names: ['elevenLabsServerApiKey'] }
  );
  const apiKey = getSettingsValue('elevenLabsServerApiKey', settings);
  if (!apiKey) {
    throw new HTTPError(503, 'ElevenLabs server API key must be configured in admin settings', {
      errorCode: 'provider_not_configured',
    });
  }

  try {
    const voices = await fetchElevenLabsVoices(apiKey);
    return res.status(200).json({ voices });
  } catch (error) {
    req.logger.error({ err: error }, '[admin/voice-agents/voices] failed to fetch ElevenLabs voices');
    throw new BadGatewayError('Failed to fetch ElevenLabs voices');
  }
});

export default handler;
