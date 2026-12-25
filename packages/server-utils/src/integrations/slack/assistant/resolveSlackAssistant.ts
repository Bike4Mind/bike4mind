import type { AuthOrigin } from '@bike4mind/common';
import type { SlackAssistantBackend } from '@bike4mind/common/slack/assistantTools';
import { decryptToken } from '../../../security/tokenEncryption';
import { loadSlackUserLink } from './slackUserLink';

const SLACK_ASSISTANT_TIMEOUT_MS = 10_000;

/**
 * The host seam behind ToolContext.slackAssistant: the signed-in user's Slack read backend, or
 * null when the turn must not get one. Only a `session` turn qualifies (a person driving their own
 * chat or agent run); Slack-bot, embed, scheduled and deep-agent turns are `internal`, and an API
 * key acts for an integration rather than the person, so neither may read the person's Slack.
 */
export async function resolveSlackAssistant(params: {
  userId: string;
  authOrigin: AuthOrigin;
  /** A cheap pre-check from the already-loaded user, so unlinked users cost no query. */
  slackUserId?: string;
}): Promise<SlackAssistantBackend | null> {
  if (params.authOrigin !== 'session' || !params.slackUserId) return null;

  const link = await loadSlackUserLink(params.userId);
  if (link.status !== 'connected') return null;
  const token = decryptToken(link.encryptedUserToken);
  if (!token) return null;

  // Loaded only for linked users, keeping the Slack SDK off every other turn's import graph.
  const [{ WebClient }, { SlackWebApiAssistantBackend }] = await Promise.all([
    import('@slack/web-api'),
    import('./webApiBackend'),
  ]);
  const client = new WebClient(token, {
    retryConfig: { retries: 0 },
    rejectRateLimitedCalls: true,
    timeout: SLACK_ASSISTANT_TIMEOUT_MS,
  });
  return new SlackWebApiAssistantBackend(client);
}
