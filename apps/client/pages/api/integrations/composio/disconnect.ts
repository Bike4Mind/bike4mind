import { baseApi } from '@server/middlewares/baseApi';
import { getComposioConfig } from '@bike4mind/server-utils/integrations/composio/composioConfig';
import {
  COMPOSIO_ACCOUNT_ID_PATTERN,
  ComposioClient,
} from '@bike4mind/server-utils/integrations/composio/composioClient';

/**
 * DELETE /api/integrations/composio/disconnect  { connectedAccountId }
 *
 * Deletes one of the signed-in user's Composio accounts and revokes it at the provider.
 */
const handler = baseApi({ auth: 'jwtOnly' }).delete(async (req, res) => {
  const config = await getComposioConfig();
  if (!config) return res.status(404).json({ error: 'Not found' });

  const connectedAccountId = (req.body as { connectedAccountId?: unknown } | undefined)?.connectedAccountId;
  if (typeof connectedAccountId !== 'string' || !COMPOSIO_ACCOUNT_ID_PATTERN.test(connectedAccountId)) {
    return res.status(400).json({ error: 'connectedAccountId is required' });
  }

  const removed = await new ComposioClient(config.apiKey).disconnect(req.user.id, connectedAccountId);
  if (!removed) return res.status(404).json({ error: 'Not found' });

  req.logger.info('Composio account disconnected', { userId: req.user.id });
  return res.json({ success: true });
});

export default handler;
