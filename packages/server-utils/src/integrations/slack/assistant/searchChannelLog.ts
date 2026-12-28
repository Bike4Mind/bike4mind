import {
  newestFirst,
  PERSON_ID,
  PERSON_SUBTYPES,
  searchAfterDate,
  searchNewest,
  SLACKBOT_ID,
  toChannel,
  toChannelMessage,
  type RecentSlackMessage,
  type SlackChannel,
} from './searchRecentChannelMessages';
import { isRecord, stringField } from './webApiBackend';

/** `userId` is always set for a person; a bot post may have none. */
export type SlackChannelLogMessage = Omit<RecentSlackMessage, 'userId'> & { userId?: string; isBot: boolean };

const MAX_LOG_MESSAGES = 20;
const DISCOVERY_WINDOW_MS = 30 * 24 * 60 * 60_000;

function toLogMessage(match: unknown): SlackChannelLogMessage | null {
  if (!isRecord(match)) return null;
  const subtype = stringField(match, 'subtype');
  if (subtype && subtype !== 'bot_message' && !PERSON_SUBTYPES.has(subtype)) return null;
  const message = toChannelMessage(match);
  if (!message) return null;

  const user = stringField(match, 'user');
  const userId = user && PERSON_ID.test(user) ? user : undefined;
  // Slack's search answers name an integration without a user id only by its `username`.
  const isBot =
    subtype === 'bot_message' ||
    stringField(match, 'bot_id') !== undefined ||
    userId === SLACKBOT_ID ||
    (!user && message.userName !== undefined);
  if (!userId && !isBot) return null;
  return { ...message, ...(userId ? { userId } : {}), isBot };
}

/**
 * The newest messages of one channel, whatever their age, in exactly one Slack call. `channel.name`
 * must already be checked as a channel name. Slack searches by name, so only the id decides what is
 * kept. Throws SlackAssistantError.
 */
export async function searchChannelLog({
  token,
  channel,
}: {
  token: string;
  channel: { id: string; name: string };
}): Promise<{ messages: SlackChannelLogMessage[]; more: boolean }> {
  const { matches, hasMore } = await searchNewest(token, `in:#${channel.name}`);
  const byTs = new Map<string, SlackChannelLogMessage>();
  for (const match of matches) {
    const message = toLogMessage(match);
    if (message?.channelId === channel.id) byTs.set(message.ts, message);
  }
  const messages = [...byTs.values()].sort(newestFirst);
  return {
    messages: messages.slice(0, MAX_LOG_MESSAGES),
    more: messages.length > MAX_LOG_MESSAGES || (messages.length > 0 && hasMore),
  };
}

/**
 * Channels with a message in the last 30 days, most recently active first, in exactly one Slack
 * call. `excludeNames` must already be checked as channel names. Throws SlackAssistantError.
 */
export async function searchActiveChannels({
  token,
  excludeNames,
  nowMs,
}: {
  token: string;
  excludeNames: readonly string[];
  nowMs: number;
}): Promise<SlackChannel[]> {
  const terms = [`after:${searchAfterDate(nowMs - DISCOVERY_WINDOW_MS)}`, ...excludeNames.map(name => `-in:#${name}`)];
  const { matches } = await searchNewest(token, terms.join(' '));
  const channels = new Map<string, SlackChannel>();
  for (const match of matches) {
    const channel = isRecord(match) ? toChannel(match) : null;
    if (channel && !excludeNames.includes(channel.name) && !channels.has(channel.id)) channels.set(channel.id, channel);
  }
  return [...channels.values()];
}
