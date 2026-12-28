import { Logger } from '@bike4mind/observability';

const logger = new Logger();
const REVOKE_TIMEOUT_MS = 10_000;

/** Slack's answers that say this token itself no longer works. */
const ALREADY_ENDED = new Set(['token_revoked', 'token_expired', 'account_inactive', 'user_removed_from_team']);

/** Ends a Slack user token. True only when Slack confirmed that it no longer works. */
export async function revokeSlackUserToken(token: string): Promise<boolean> {
  try {
    const response = await fetch('https://slack.com/api/auth.revoke', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(REVOKE_TIMEOUT_MS),
    });
    const body = await response.json();
    // `revoked` is false for a test call, which ends nothing.
    if ((body?.ok && body.revoked !== false) || ALREADY_ENDED.has(body?.error)) return true;
    logger.warn('Slack did not confirm revoking a user token', {
      status: response.status,
      error: body?.error ?? null,
    });
  } catch (error) {
    logger.warn('Slack could not be reached to revoke a user token', {
      error: error instanceof Error ? error.name : 'unknown',
    });
  }
  return false;
}
