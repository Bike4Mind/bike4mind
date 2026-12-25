import { COMPOSIO_INTEGRATIONS } from '@bike4mind/common';
import { baseApi } from '@server/middlewares/baseApi';
import { getComposioConfig } from '@bike4mind/server-utils/integrations/composio/composioConfig';
import { ComposioClient } from '@bike4mind/server-utils/integrations/composio/composioClient';

/** GET /api/integrations/composio/status: the signed-in user's Composio accounts for catalog apps, and the apps an admin enabled. */
const handler = baseApi({ auth: 'jwtOnly' }).get(async (req, res) => {
  const config = await getComposioConfig();
  if (!config) return res.status(404).json({ error: 'Not found' });

  const accounts = await new ComposioClient(config.apiKey).listConnectedAccounts(req.user.id, {
    toolkits: COMPOSIO_INTEGRATIONS.map(i => i.composio.toolkit),
  });
  const connections = accounts.flatMap(account => {
    const integration = COMPOSIO_INTEGRATIONS.find(i => i.composio.toolkit === account.toolkit);
    return integration ? [{ integration: integration.id, connectedAccountId: account.id, status: account.status }] : [];
  });
  return res.json({ connections, enabledApps: config.enabledIntegrations.map(i => i.id) });
});

export default handler;
