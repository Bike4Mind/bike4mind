import { initializeSlackPackage } from '@bike4mind/server-utils/integrations/slack/slackPackageInit';
initializeSlackPackage();

import { Logger } from '@bike4mind/observability';
import { baseApi } from '@server/middlewares/baseApi';
import { SLACK_DESKTOP_LOOPBACK_PATH, SLACK_DESKTOP_SEALED_CODE_PARAM } from '@bike4mind/common/slack/userLink';
import {
  getOAuthWorkspaceWithCredentials,
  buildUserLinkRedirectUri,
  isDesktopUserLinkState,
  verifyDesktopUserLinkStateToken,
  verifyUserLinkStateToken,
} from '@bike4mind/slack';
import { completeSlackUserLink } from '@bike4mind/server-utils/integrations/slack/completeUserLink';
import { sealSlackCode } from '@bike4mind/server-utils/integrations/slack/desktopLinkCode';
import { consumeStateNonce, NONCE_SLOT } from '@bike4mind/server-utils/auth/oauthFlowCookie';
import { IntegrationAuditLogger } from '@bike4mind/server-utils/integrations/integrationAuditLogger';
import { randomUUID } from 'crypto';

const logger = new Logger();

/**
 * Slack OAuth User Linking - Callback Handler
 *
 * Handles the OAuth callback from Slack after user grants permission.
 * Extracts the user's Slack ID and links it to their B4M account.
 *
 * GET /api/slack/oauth/user-link/callback?code=xxx&state=yyy
 * Redirects to: /profile?tab=integrations&slack_linked=true or /profile?tab=integrations&slack_error=xxx
 *
 * Flow:
 * 1. Verify state parameter (CSRF protection)
 * 2. Get the OAuth credentials the flow started with
 * 3. Exchange the code and store the link (completeSlackUserLink)
 * 4. Redirect to settings with result
 *
 * A Desktop link is redirected to http://127.0.0.1:<port>/slack/callback instead.
 */

const handler = baseApi({ auth: false }).get(async (req, res) => {
  const { code, state, error } = req.query;

  const auditLogger = IntegrationAuditLogger.create(
    {
      entityType: 'oauth',
      integrationName: 'slack',
      action: 'user_link_callback',
      requestId: randomUUID(),
    },
    req
  );

  logger.info('🔐 [OAuth Callback] Received callback', {
    hasCode: !!code,
    hasState: !!state,
    hasError: !!error,
    error: error || null,
  });

  // A link started from Desktop finishes there: this browser only carries Slack's answer to the app
  // listening on this computer, sealed so that only the flow it was given for can use it.
  if (typeof state === 'string' && isDesktopUserLinkState(state)) {
    const claims = verifyDesktopUserLinkStateToken(state);
    if (!claims) {
      auditLogger.failure('invalid_state');
      return res.redirect('/profile?tab=integrations&slack_error=invalid_state');
    }
    const loopback = new URL(`http://127.0.0.1:${claims.port}${SLACK_DESKTOP_LOOPBACK_PATH}`);
    loopback.searchParams.set('state', state);
    if (typeof code === 'string' && !error) {
      loopback.searchParams.set(SLACK_DESKTOP_SEALED_CODE_PARAM, sealSlackCode(code, claims.handle));
    } else loopback.searchParams.set('error', error === 'access_denied' ? 'access_denied' : 'oauth_error');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    return res.redirect(loopback.toString());
  }

  // Handle OAuth errors from Slack
  if (error) {
    logger.info('🔐 Slack user linking denied by user', { error });
    const errorCode = error === 'access_denied' ? 'access_denied' : 'oauth_error';
    auditLogger.failure(errorCode);
    return res.redirect(`/profile?tab=integrations&slack_error=${errorCode}`);
  }

  if (!code || !state) {
    logger.info('🔐 Slack user linking callback missing code or state');
    auditLogger.failure('invalid_params');
    return res.redirect('/profile?tab=integrations&slack_error=invalid_params');
  }

  // Enforce browser-binding: the state's nonce hash must match this browser's cookie.
  const nonceHash = consumeStateNonce(req, res, NONCE_SLOT.slackUserLink); // burn before verify, which can throw
  const stateResult = verifyUserLinkStateToken(state as string, nonceHash);
  if (!stateResult.valid) {
    auditLogger.failure(stateResult.error || 'invalid_state');
    return res.redirect(`/profile?tab=integrations&slack_error=${stateResult.error}`);
  }
  const { userId, workspaceId } = stateResult.payload;
  auditLogger.setUserId(userId);
  const codePrefix = (code as string).substring(0, 10) + '...'; // Truncated for security

  try {
    const workspaceResult = await getOAuthWorkspaceWithCredentials(workspaceId);
    if (!workspaceResult.success) {
      auditLogger.failure(workspaceResult.error || 'workspace_error');
      return res.redirect(`/profile?tab=integrations&slack_error=${workspaceResult.error}`);
    }
    const workspace = workspaceResult.workspace;

    const result = await completeSlackUserLink({
      userId,
      code: code as string,
      workspace,
      redirectUri: buildUserLinkRedirectUri(workspace, req),
      auditLogger,
    });
    return res.redirect(
      result.ok
        ? '/profile?tab=integrations&slack_linked=true'
        : `/profile?tab=integrations&slack_error=${result.error}`
    );
  } catch (err: unknown) {
    const error = err instanceof Error ? err : new Error(String(err));
    logger.error('❌ Slack user linking callback error', {
      error: error.message,
      stack: error.stack,
      userId,
      codePrefix, // Truncated OAuth code for tracing
    });
    auditLogger.failure('callback_error');
    return res.redirect('/profile?tab=integrations&slack_error=server_error');
  }
});

export default handler;
