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
import { IntegrationAuditLogger } from '@bike4mind/server-utils/integrations/integrationAuditLogger';

/**
 * POST /api/slack/oauth/user-link/desktop/complete  { code, state, codeVerifier }
 *
 * Makes the link once the caller shows it is the app and the user that started the flow. The Slack
 * token is exchanged and stored here and is not in the answer.
 */
const handler = baseApi({ auth: 'jwtOnly' }).post(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const { code, state, codeVerifier } = SlackDesktopLinkCompleteSchema.parse(req.body);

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
