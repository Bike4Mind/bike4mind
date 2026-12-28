import { getComposioIntegration } from '@bike4mind/common';
import { baseApi } from '@server/middlewares/baseApi';
import { Config } from '@bike4mind/server-utils/utils/config';
import { consumeStateNonce, NONCE_SLOT } from '@bike4mind/server-utils/auth/oauthFlowCookie';
import { getComposioConfig } from '@bike4mind/server-utils/integrations/composio/composioConfig';
import { ComposioClient } from '@bike4mind/server-utils/integrations/composio/composioClient';
import { verifyComposioState } from '@bike4mind/server-utils/integrations/composio/composioState';

const DONE = '/profile?tab=integrations';

/**
 * GET /api/integrations/composio/callback?state=...&status=...&connected_account_id=...
 *
 * Composio's query params are only a hint: the account counts as connected when Composio lists it
 * as ACTIVE for the user named in our signed state, in the toolkit that state names.
 */
const handler = baseApi({ auth: false }).get(async (req, res) => {
  const nonceHash = consumeStateNonce(req, res, NONCE_SLOT.composioConnect);
  const config = await getComposioConfig();
  if (!config) return res.status(404).json({ error: 'Not found' });

  const fail = (reason: string) => {
    req.logger.warn('Composio connect not completed', { reason });
    return res.redirect(`${DONE}&composio=error`);
  };

  const secret = Config.JWT_SECRET;
  if (!secret) return fail('missing_jwt_secret');
  const state = verifyComposioState(req.query.state, secret, nonceHash);
  if (!state) return fail('invalid_state');
  const integration = getComposioIntegration(state.integration);
  if (!integration) return fail('unknown_integration');
  if (req.query.status === 'failed') return fail('provider_failed');
  const connectedAccountId = req.query.connected_account_id;
  if (typeof connectedAccountId !== 'string') return fail('missing_account');

  const account = await new ComposioClient(config.apiKey).findUserAccount(state.userId, connectedAccountId, {
    toolkit: integration.composio.toolkit,
    statuses: ['ACTIVE'],
  });
  if (!account) return fail('account_not_verified');

  req.logger.info('Composio account connected', { userId: state.userId, integration: integration.id });
  return res.redirect(`${DONE}&composio=connected&app=${encodeURIComponent(integration.id)}`);
});

export default handler;
