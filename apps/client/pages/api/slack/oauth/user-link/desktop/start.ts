import { initializeSlackPackage } from '@bike4mind/server-utils/integrations/slack/slackPackageInit';
initializeSlackPackage();

import { baseApi } from '@server/middlewares/baseApi';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import { SlackDesktopLinkStartSchema } from '@bike4mind/common/slack/userLink';
import {
  buildSlackOAuthUrl,
  buildUserLinkRedirectUri,
  generateDesktopUserLinkStateToken,
  getOAuthWorkspaceWithCredentials,
} from '@bike4mind/slack';

/**
 * POST /api/slack/oauth/user-link/desktop/start  { port, codeChallenge }
 *
 * The Slack authorization page for the signed-in Desktop user to open in their browser. The link is
 * made only by the matching `complete` call; see SLACK_DESKTOP_LOOPBACK_PATH for the whole flow.
 */
const limiter = rateLimit({ limit: 20, windowMs: 10 * 60_000, bucket: 'slack-desktop-link-start' });

const handler = baseApi({ auth: 'jwtOnly' })
  .use(limiter)
  .post(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const { port, codeChallenge } = SlackDesktopLinkStartSchema.parse(req.body);

    const found = await getOAuthWorkspaceWithCredentials();
    if (!found.success) {
      return res.status(found.error === 'no_oauth_configured' ? 400 : 500).json({ error: found.error });
    }
    const { workspace } = found;
    const state = generateDesktopUserLinkStateToken({
      userId: req.user.id,
      workspaceId: workspace.id,
      port,
      codeChallenge,
    });
    return res.json({
      redirectUrl: buildSlackOAuthUrl(
        workspace.slackClientId!,
        buildUserLinkRedirectUri(workspace, req),
        state,
        workspace.slackTeamId
      ),
    });
  });

export default handler;
