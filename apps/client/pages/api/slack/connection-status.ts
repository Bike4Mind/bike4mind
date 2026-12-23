import { baseApi } from '@server/middlewares/baseApi';
import { loadSlackUserLink } from '@bike4mind/server-utils/integrations/slack/assistant/slackUserLink';
import { OFFERED_SLACK_ASSISTANT_TOOLS, type SlackConnectionStatusResponse } from '@bike4mind/common/slack/userLink';

/**
 * GET /api/slack/connection-status
 *
 * The caller's Slack user-link state, read by the web integrations card, the Desktop Customize
 * tab and the in-chat connect card. Accepts the signed-in user's bearer JWT (web and Desktop);
 * API keys are refused because the answer is about the person, not an integration.
 */
const handler = baseApi({ auth: 'jwtOnly' }).get(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');

  const { status, workspaceName } = await loadSlackUserLink(req.user.id);

  const body: SlackConnectionStatusResponse = {
    status,
    workspaceName,
    toolCount: status === 'connected' ? OFFERED_SLACK_ASSISTANT_TOOLS.length : 0,
  };
  return res.status(200).json(body);
});

export default handler;
