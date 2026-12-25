import { baseApi } from '@server/middlewares/baseApi';
import { disconnectSlackUserLink } from '@bike4mind/server-utils/integrations/slack/disconnectUserLink';

/**
 * POST /api/slack/oauth/user-link/disconnect
 *
 * Revokes the signed-in user's Slack token with Slack and removes the link. 502 when Slack could not
 * revoke it; the link is then unchanged.
 */
const handler = baseApi({ auth: 'jwtOnly' }).post(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!(await disconnectSlackUserLink(req.user.id))) return res.status(502).json({ error: 'slack_unavailable' });
  return res.json({ disconnected: true });
});

export default handler;
