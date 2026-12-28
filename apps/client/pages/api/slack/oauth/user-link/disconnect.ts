import { baseApi } from '@server/middlewares/baseApi';
import { SlackUserLinkDisconnectSchema } from '@bike4mind/common/slack/userLink';
import { disconnectSlackUserLink } from '@bike4mind/server-utils/integrations/slack/disconnectUserLink';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';

const limiter = rateLimit({ limit: 20, windowMs: 10 * 60_000, bucket: 'slack-user-link-disconnect' });

/**
 * POST /api/slack/oauth/user-link/disconnect  { withoutSlack? }
 *
 * Ends the signed-in user's Slack access with Slack and removes the link.
 * - 200 { disconnected: true, revoked }: the link is gone; `revoked` says whether Slack confirmed.
 * - 502 slack_unconfirmed: Slack did not confirm and the link is unchanged. `withoutSlack` removes it.
 * - 409 still_linked: a different link was made meanwhile and is unchanged.
 */
const handler = baseApi({ auth: 'jwtOnly' })
  .use(limiter)
  .post(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const result = await disconnectSlackUserLink(req.user.id, SlackUserLinkDisconnectSchema.parse(req.body ?? {}));
    if (result.status === 'unconfirmed') return res.status(502).json({ error: 'slack_unconfirmed' });
    if (result.status === 'still_linked') return res.status(409).json({ error: 'still_linked' });
    return res.json({ disconnected: true, revoked: result.revoked });
  });

export default handler;
