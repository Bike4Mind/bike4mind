import { initializeSlackPackage } from '@bike4mind/server-utils/integrations/slack/slackPackageInit';
initializeSlackPackage();

import { randomUUID } from 'crypto';
import { baseApi } from '@server/middlewares/baseApi';
import { SlackDesktopLinkCompleteSchema } from '@bike4mind/common/slack/userLink';
import {
  buildUserLinkRedirectUri,
  desktopVerifierMatches,
  getOAuthWorkspaceWithCredentials,
  verifyDesktopUserLinkStateToken,
} from '@bike4mind/slack';
import { completeSlackUserLink } from '@bike4mind/server-utils/integrations/slack/completeUserLink';
import { openSlackCode } from '@bike4mind/server-utils/integrations/slack/desktopLinkCode';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import { IntegrationAuditLogger } from '@bike4mind/server-utils/integrations/integrationAuditLogger';

/**
 * POST /api/slack/oauth/user-link/desktop/complete  { sealedCode, state, codeVerifier }
 *
 * Makes the link once the caller shows it is the app and the user that started the flow, with the code
 * the callback sealed for that flow. The Slack token is exchanged and stored here and is not in the answer.
 */
const limiter = rateLimit({ limit: 10, windowMs: 10 * 60_000, bucket: 'slack-desktop-link-complete' });

const handler = baseApi({ auth: 'jwtOnly' })
  .use(limiter)
  .post(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const { sealedCode, state, codeVerifier } = SlackDesktopLinkCompleteSchema.parse(req.body);

    const auditLogger = IntegrationAuditLogger.create(
      { entityType: 'oauth', integrationName: 'slack', action: 'user_link_desktop_complete', requestId: randomUUID() },
      req
    );
    auditLogger.setUserId(req.user.id);

    const claims = verifyDesktopUserLinkStateToken(state);
    if (!claims || claims.userId !== req.user.id || !desktopVerifierMatches(claims, codeVerifier)) {
      auditLogger.failure('invalid_state');
      return res.status(400).json({ error: 'invalid_state' });
    }

    const code = openSlackCode(sealedCode, claims.handle);
    if (!code) {
      auditLogger.failure('invalid_code');
      return res.status(400).json({ error: 'invalid_code' });
    }

    const found = await getOAuthWorkspaceWithCredentials(claims.workspaceId);
    if (!found.success) {
      auditLogger.failure(found.error);
      return res.status(400).json({ error: found.error });
    }

    const result = await completeSlackUserLink({
      userId: req.user.id,
      code,
      workspace: found.workspace,
      redirectUri: buildUserLinkRedirectUri(found.workspace, req),
      auditLogger,
    });
    if (!result.ok) return res.status(400).json({ error: result.error });
    return res.json({ linked: true });
  });

export default handler;
