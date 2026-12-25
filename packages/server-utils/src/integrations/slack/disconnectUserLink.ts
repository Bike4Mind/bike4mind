import { User } from '@bike4mind/database/auth';
import { Logger } from '@bike4mind/observability';
import { decryptToken } from '../../security/tokenEncryption';

const logger = new Logger();
const REVOKE_TIMEOUT_MS = 10_000;

/** Slack's answers for a token that no longer works, so there is nothing left to revoke. */
const ALREADY_DEAD = new Set([
  'token_revoked',
  'token_expired',
  'invalid_auth',
  'not_authed',
  'account_inactive',
  'user_removed_from_team',
]);

/** True once Slack no longer honours the token. */
async function revokeWithSlack(token: string): Promise<boolean> {
  try {
    const response = await fetch('https://slack.com/api/auth.revoke', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(REVOKE_TIMEOUT_MS),
    });
    const body = await response.json();
    if (body?.ok || ALREADY_DEAD.has(body?.error)) return true;
    logger.warn('Slack did not revoke a user token', { status: response.status, error: body?.error ?? null });
  } catch (error) {
    logger.warn('Slack could not be reached to revoke a user token', {
      error: error instanceof Error ? error.name : 'unknown',
    });
  }
  return false;
}

/**
 * Revokes the user's Slack token with Slack, then removes the link. False when Slack could not revoke
 * it: the link is kept, so the user can try again. Other Slack preferences stay, ready for a reconnect.
 */
export async function disconnectSlackUserLink(userId: string): Promise<boolean> {
  const user = await User.findById(userId).select('slackSettings.slackUserId +slackSettings.slackUserToken');
  const stored = user?.slackSettings?.slackUserToken;
  if (stored) {
    let token: string | null = null;
    try {
      token = decryptToken(stored);
    } catch {
      logger.warn('Stored Slack user token is unreadable; removing the link without revoking it', { userId });
    }
    if (token && !(await revokeWithSlack(token))) return false;
  }

  // Matched on the token just revoked, so a link made meanwhile in another window is left alone.
  await User.updateOne(
    { _id: userId, 'slackSettings.slackUserToken': stored ?? null },
    {
      $unset: {
        'slackSettings.slackUserId': 1,
        'slackSettings.slackTeamId': 1,
        'slackSettings.slackUserToken': 1,
        'slackSettings.slackUserScopes': 1,
        'slackSettings.slackTeamDomain': 1,
        'slackSettings.slackDisplayName': 1,
        'slackSettings.slackLinkedAt': 1,
      },
    },
    { runValidators: true }
  );
  return true;
}
