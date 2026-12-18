import { WebClient } from '@slack/web-api';

/**
 * Whether the bot can see the channel and is a member, asked of Slack with the workspace's own token,
 * so a channel id from another workspace is refused rather than claimed here.
 */
export async function lookUpSlackChannel(
  botToken: string,
  channelId: string
): Promise<{ found: boolean; botIsMember: boolean }> {
  const client = new WebClient(botToken, { retryConfig: { retries: 0 }, timeout: 10_000 });
  try {
    const result = await client.conversations.info({ channel: channelId });
    return { found: true, botIsMember: result.channel?.is_member === true };
  } catch (error) {
    if ((error as { data?: { error?: string } }).data?.error === 'channel_not_found') {
      return { found: false, botIsMember: false };
    }
    throw error;
  }
}
