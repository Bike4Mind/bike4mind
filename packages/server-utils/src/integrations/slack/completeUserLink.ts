import type { ISlackDevWorkspaceDocument } from '@bike4mind/common';
import { User, userRepository } from '@bike4mind/database/auth';
import { orgSlackWorkspaceRepository, slackDevWorkspaceRepository } from '@bike4mind/database/infra';
import { Logger } from '@bike4mind/observability';
import { encryptToken } from '../../security/tokenEncryption';
import { revokeSlackUserToken } from './revokeUserToken';
import type { IntegrationAuditLogger } from '../integrationAuditLogger';

const logger = new Logger();

/** The names are a nicety on the settings row, so a slow lookup must not hold up the link (ms). */
const IDENTITY_TIMEOUT_MS = 4000;

export type CompleteUserLinkResult = { ok: true } | { ok: false; error: string };

type SlackIdentity = { domain: string | null; displayName: string | null };

type SlackAnswer = {
  ok?: boolean;
  url?: string;
  user?: string | { real_name?: string; profile?: { display_name?: string; real_name?: string } };
};

/** One Slack Web API read on the user's token. Null on any failure: the caller has a fallback. */
async function readSlack(method: string, token: string, params: Record<string, string>): Promise<SlackAnswer | null> {
  try {
    const response = await fetch(`https://slack.com/api/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: `Bearer ${token}` },
      body: new URLSearchParams(params),
      signal: AbortSignal.timeout(IDENTITY_TIMEOUT_MS),
    });
    const body = (await response.json()) as SlackAnswer | null;
    return body?.ok ? body : null;
  } catch {
    return null;
  }
}

function subdomainOf(workspaceUrl: unknown): string | null {
  if (typeof workspaceUrl !== 'string' || !URL.canParse(workspaceUrl)) return null;
  return /^(.+)\.slack\.com$/.exec(new URL(workspaceUrl).hostname)?.[1] ?? null;
}

async function readSlackIdentity(token: string, slackUserId: string): Promise<SlackIdentity> {
  const [auth, info] = await Promise.all([
    readSlack('auth.test', token, {}),
    readSlack('users.info', token, { user: slackUserId }),
  ]);
  const member = typeof info?.user === 'object' ? info.user : undefined;
  const names = [member?.profile?.display_name, member?.profile?.real_name, member?.real_name, auth?.user];
  return {
    domain: subdomainOf(auth?.url),
    displayName: names.find((name): name is string => typeof name === 'string' && name.trim() !== '') ?? null,
  };
}

/**
 * Exchanges Slack's one-time code and stores the link on `userId`. The caller has already proven that
 * `userId` started this flow. Shared by the browser callback and the Desktop completion.
 */
export async function completeSlackUserLink({
  userId,
  code,
  workspace,
  redirectUri,
  auditLogger,
}: {
  userId: string;
  code: string;
  workspace: ISlackDevWorkspaceDocument;
  /** Must be the one the authorization request carried. */
  redirectUri: string;
  auditLogger: IntegrationAuditLogger;
}): Promise<CompleteUserLinkResult> {
  const fail = (error: string, audit = error): CompleteUserLinkResult => {
    auditLogger.failure(audit);
    return { ok: false, error };
  };

  if (!workspace.slackClientId || !workspace.slackClientSecret) {
    logger.error('Slack workspace is missing its client secret');
    return fail('workspace_not_found', 'missing_client_secret');
  }

  const tokenResponse = await fetch('https://slack.com/api/oauth.v2.access', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: workspace.slackClientId,
      client_secret: workspace.slackClientSecret,
      code,
      redirect_uri: redirectUri,
    }),
  });

  if (!tokenResponse.ok) {
    logger.error('Slack API HTTP error during user link', { status: tokenResponse.status, userId });
    return fail('slack_unavailable');
  }

  const tokenData = await tokenResponse.json();
  logger.info('Slack user link token exchange response', {
    ok: tokenData.ok,
    error: tokenData.error || null,
    hasAccessToken: !!tokenData.authed_user?.access_token,
    scopes: tokenData.authed_user?.scope || 'none',
    teamId: tokenData.team?.id,
  });
  if (!tokenData.ok) return fail(tokenData.error || 'token_exchange_failed');

  const slackUserId = tokenData.authed_user?.id;
  const slackTeamId = tokenData.team?.id;
  if (!slackUserId || !slackTeamId) {
    logger.error('Slack OAuth response is missing a verified identity', {
      hasSlackUserId: !!slackUserId,
      hasSlackTeamId: !!slackTeamId,
    });
    return fail('no_user_id');
  }

  const installed =
    (await slackDevWorkspaceRepository.findBySlackTeamIdWithToken(slackTeamId)) ??
    (await orgSlackWorkspaceRepository.findBySlackTeamId(slackTeamId));
  if (!installed) {
    logger.info('User authenticated with unconfigured Slack workspace', { slackTeamId, userId });
    // Nobody can use the access just granted. Slack may give the same token to every approval by one
    // person, so it is ended only while no account here has a link to that person.
    const grantedToken = tokenData.authed_user?.access_token;
    if (grantedToken && !(await User.exists({ 'slackSettings.slackUserId': slackUserId }))) {
      await revokeSlackUserToken(grantedToken);
    }
    return fail('workspace_not_connected');
  }

  const existingUser = await userRepository.findBySlackUserId(slackUserId);
  if (existingUser && existingUser.id !== userId) {
    logger.info('Slack ID already linked to another user', { slackUserId, requestingUserId: userId });
    // The access just granted is left alone: it can be the token the other account's link works with.
    return fail('already_linked');
  }

  const userAccessToken = tokenData.authed_user?.access_token;
  const grantedScopes: string[] = tokenData.authed_user?.scope?.split(',') || [];
  const identity = userAccessToken
    ? await readSlackIdentity(userAccessToken, slackUserId)
    : { domain: null, displayName: null };

  await User.findByIdAndUpdate(
    userId,
    {
      $set: {
        'slackSettings.slackUserId': slackUserId,
        'slackSettings.slackTeamId': slackTeamId,
        'slackSettings.slackUserScopes': grantedScopes,
        'slackSettings.slackTeamDomain': identity.domain,
        'slackSettings.slackDisplayName': identity.displayName,
        'slackSettings.slackLinkedAt': new Date(),
        ...(userAccessToken ? { 'slackSettings.slackUserToken': encryptToken(userAccessToken) } : {}),
      },
    },
    { runValidators: true }
  );

  logger.info('Slack user linking successful', { userId, slackUserId, slackTeamId, scopesGranted: grantedScopes });
  auditLogger.setWorkspaceId(slackTeamId);
  auditLogger.success({ slackUserId, slackTeamId, scopesGranted: grantedScopes });
  return { ok: true };
}
