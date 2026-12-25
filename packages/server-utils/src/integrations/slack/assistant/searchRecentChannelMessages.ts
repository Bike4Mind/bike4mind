import { parseSlackPermalink } from '@bike4mind/common/slack/assistantTools';
import { createSlackUserClient } from './slackUserClient';
import { capText, isRecord, messageText, stringField, toSlackAssistantError } from './webApiBackend';

export type RecentSlackMessage = {
  ts: string;
  threadTs?: string;
  channelId: string;
  channelName: string;
  isPrivate: boolean;
  userId: string;
  userName?: string;
  text: string;
};

export type RecentChannelMessages = {
  /** Newest first. */
  messages: RecentSlackMessage[];
  /** Whether the window held more messages than one call returns. */
  truncated: boolean;
};

/** search.messages allows at most 100 results a page. */
const SEARCH_PAGE_SIZE = 100;
const HOUR_MS = 60 * 60 * 1000;
const SLACK_TS = /^\d{10}\.\d{6}$/;
const PERSON_ID = /^[UW][A-Z0-9]{2,}$/;
const SLACKBOT_ID = 'USLACKBOT';
/** Subtypes a person still wrote; every other subtype is a bot post, a join or another notice. */
const PERSON_SUBTYPES = new Set(['thread_broadcast', 'file_share', 'me_message']);

/**
 * `after:` takes a whole day in the searcher's time zone and leaves that day out. The westernmost
 * zone is 12 hours behind UTC, so the day before the window's start there is early enough anywhere.
 */
function searchAfterDate(windowStartMs: number): string {
  return new Date(windowStartMs - 36 * HOUR_MS).toISOString().slice(0, 10);
}

/**
 * The conversation as a channel, or null unless Slack's own fields say it is one. Direct and group
 * messages are never returned, and a missing or unexpected field counts as "not a channel".
 */
function toChannel(match: Record<string, unknown>): { id: string; name: string; isPrivate: boolean } | null {
  const channel = match.channel;
  if (!isRecord(channel)) return null;
  const id = stringField(channel, 'id');
  const name = stringField(channel, 'name');
  if (!id || !name) return null;

  if (channel.is_mpim !== false || typeof channel.is_private !== 'boolean') return null;
  // C is a channel; G is an older private channel or group message, so it must also say it is no DM.
  const isChannelId = /^C[A-Z0-9]{2,}$/.test(id);
  const isOlderPrivateId = /^G[A-Z0-9]{2,}$/.test(id) && channel.is_private;
  if (!isChannelId && !isOlderPrivateId) return null;
  if (channel.is_im !== false && !(channel.is_im === undefined && isChannelId)) return null;
  if (channel.is_channel === false && channel.is_group !== true) return null;

  if (match.type === 'im' || match.type === 'mpim') return null;
  if (match.is_im === true || match.is_mpim === true) return null;
  // A direct message names the other person instead of a channel; a group one is named mpdm-...
  if (channel.user !== undefined || PERSON_ID.test(name) || name.startsWith('mpdm-')) return null;

  return { id, name, isPrivate: channel.is_private };
}

function toRecentMessage(match: unknown): RecentSlackMessage | null {
  if (!isRecord(match)) return null;
  const channel = toChannel(match);
  const ts = stringField(match, 'ts');
  const userId = stringField(match, 'user');
  if (!channel || !ts || !SLACK_TS.test(ts)) return null;

  if (!userId || !PERSON_ID.test(userId) || userId === SLACKBOT_ID || stringField(match, 'bot_id')) return null;
  const subtype = stringField(match, 'subtype');
  if (subtype && !PERSON_SUBTYPES.has(subtype)) return null;

  const permalink = stringField(match, 'permalink');
  const threadTs = stringField(match, 'thread_ts') ?? (permalink && parseSlackPermalink(permalink)?.threadTs);
  const userName = stringField(match, 'username');
  return {
    ts,
    ...(threadTs ? { threadTs } : {}),
    channelId: channel.id,
    channelName: channel.name,
    isPrivate: channel.isPrivate,
    userId,
    ...(userName ? { userName } : {}),
    text: capText(messageText(match)),
  };
}

/**
 * The channel messages a person can see since `windowStartMs`, in exactly one Slack call on their
 * own token. The only place that knows which Slack method answers this, so the method can be
 * swapped here. Throws SlackAssistantError, which holds no Slack content.
 */
export async function searchRecentChannelMessages({
  token,
  windowStartMs,
}: {
  token: string;
  windowStartMs: number;
}): Promise<RecentChannelMessages> {
  let found: { matches?: unknown; total?: number; paging?: { total?: number } } | undefined;
  try {
    const response = await createSlackUserClient(token).search.messages({
      query: `after:${searchAfterDate(windowStartMs)}`,
      count: SEARCH_PAGE_SIZE,
      sort: 'timestamp',
      sort_dir: 'desc',
    });
    found = response.messages;
  } catch (error) {
    throw toSlackAssistantError(error);
  }
  const matches: unknown = found?.matches;
  // An answer without a result list is not the same as no messages.
  if (!Array.isArray(matches)) throw toSlackAssistantError(undefined);

  const inWindow = (ts: unknown) => typeof ts === 'string' && SLACK_TS.test(ts) && Number(ts) * 1000 >= windowStartMs;
  const messages = new Map<string, RecentSlackMessage>();
  for (const match of matches) {
    const message = toRecentMessage(match);
    if (message && inWindow(message.ts)) messages.set(`${message.channelId}:${message.ts}`, message);
  }

  const total = found?.total ?? found?.paging?.total;
  const hasMore = typeof total === 'number' ? total > matches.length : matches.length >= SEARCH_PAGE_SIZE;
  const reachedWindowStart = matches.some(
    match => isRecord(match) && typeof match.ts === 'string' && SLACK_TS.test(match.ts) && !inWindow(match.ts)
  );
  return {
    messages: [...messages.values()].sort((a, b) => (a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : 0)),
    truncated: hasMore && !reachedWindowStart,
  };
}
