import { ForbiddenError, getComposioIntegration } from '@bike4mind/common';
import { baseApi } from '@server/middlewares/baseApi';
import { Config } from '@bike4mind/server-utils/utils/config';
import { issueStateNonce, NONCE_SLOT } from '@bike4mind/server-utils/auth/oauthFlowCookie';
import { composioCallbackUrl, getComposioConfig } from '@bike4mind/server-utils/integrations/composio/composioConfig';
import { ComposioClient } from '@bike4mind/server-utils/integrations/composio/composioClient';
import { isComposioBlockedByOrgPolicy } from '@bike4mind/server-utils/integrations/composio/composioToolHost';
import { resolveCustomMcpContext } from '@bike4mind/server-utils/mcpConnections/customMcpAccess';
import { signComposioState } from '@bike4mind/server-utils/integrations/composio/composioState';

/**
 * POST /api/integrations/composio/connect  { integration: "<catalog id>" }
 *
 * Returns a Composio Connect Link for the signed-in user. The toolkit comes from the catalog entry,
 * and the callback state is signed and bound to this browser.
 */
const handler = baseApi({ auth: 'jwtOnly' }).post(async (req, res) => {
  const config = await getComposioConfig();
  if (!config) return res.status(404).json({ error: 'Not found' });

  const requested = getComposioIntegration((req.body as { integration?: unknown } | undefined)?.integration);
  const integration = config.enabledIntegrations.find(candidate => candidate.id === requested?.id);
  if (!integration) return res.status(400).json({ error: 'This app cannot be connected' });

  const userId = req.user.id;
  const context = await resolveCustomMcpContext(userId);
  if (isComposioBlockedByOrgPolicy(context)) {
    throw new ForbiddenError(
      'Connected apps are disabled by organization policy',
      context.disabledReason ? { code: 'policy_blocked', reason: context.disabledReason } : undefined
    );
  }

  const secret = Config.JWT_SECRET;
  if (!secret) throw new Error('JWT_SECRET environment variable is required');

  const nh = issueStateNonce(res, NONCE_SLOT.composioConnect);
  const state = signComposioState({ userId, integration: integration.id, ts: Date.now(), nh }, secret);
  const { redirectUrl } = await new ComposioClient(config.apiKey).createConnectLink(
    userId,
    integration.composio.toolkit,
    composioCallbackUrl(state)
  );
  return res.json({ redirectUrl });
});

export default handler;
