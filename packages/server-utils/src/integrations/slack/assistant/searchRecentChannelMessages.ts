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

export type SlackChannel = { id: string; name: string; isPrivate: boolean };

/** search.messages allows at most 100 results a page. */
const SEARCH_PAGE_SIZE = 100;
const HOUR_MS = 60 * 60 * 1000;
const SLACK_TS = /^\d{10}\.\d{6}$/;
export const PERSON_ID = /^[UW][A-Z0-9]{2,}$/;
export const SLACKBOT_ID = 'USLACKBOT';
/** Subtypes a person still wrote; every other subtype is a bot post, a join or another notice. */
export const PERSON_SUBTYPES = new Set(['thread_broadcast', 'file_share', 'me_message']);

/**
 * `after:` takes a whole day in the searcher's time zone and leaves that day out. The westernmost
 * zone is 12 hours behind UTC, so the day before the window's start there is early enough anywhere.
 */
export function searchAfterDate(windowStartMs: number): string {
  return new Date(windowStartMs - 36 * HOUR_MS).toISOString().slice(0, 10);
}

/**
 * The conversation as a channel, or null unless Slack's own fields say it is one. Direct and group
 * messages are never returned, and a missing or unexpected field counts as "not a channel".
 */
export function toChannel(match: Record<string, unknown>): SlackChannel | null {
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

/** What a match says apart from who wrote it, or null unless it is a message in a channel. */
export function toChannelMessage(match: Record<string, unknown>): Omit<RecentSlackMessage, 'userId'> | null {
  const channel = toChannel(match);
  const ts = stringField(match, 'ts');
  if (!channel || !ts || !SLACK_TS.test(ts)) return null;

  const permalink = stringField(match, 'permalink');
  const threadTs = stringField(match, 'thread_ts') ?? (permalink && parseSlackPermalink(permalink)?.threadTs);
  const userName = stringField(match, 'username');
  return {
    ts,
    ...(threadTs ? { threadTs } : {}),
    channelId: channel.id,
    channelName: channel.name,
    isPrivate: channel.isPrivate,
    ...(userName ? { userName } : {}),
    text: capText(messageText(match)),
  };
}

function toRecentMessage(match: unknown): RecentSlackMessage | null {
  if (!isRecord(match)) return null;
  const userId = stringField(match, 'user');
  if (!userId || !PERSON_ID.test(userId) || userId === SLACKBOT_ID || stringField(match, 'bot_id')) return null;
  const subtype = stringField(match, 'subtype');
  if (subtype && !PERSON_SUBTYPES.has(subtype)) return null;
  const message = toChannelMessage(match);
  return message && { ...message, userId };
}

export function newestFirst(a: { ts: string }, b: { ts: string }): number {
  return a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : 0;
}

/**
 * One page of the newest matches, in exactly one Slack call. The only place that knows which Slack
 * method answers this, so the method can be swapped here. Throws SlackAssistantError, which holds
 * no Slack content.
 */
export async function searchNewest(token: string, query: string): Promise<{ matches: unknown[]; hasMore: boolean }> {
  let found: { matches?: unknown; total?: number; paging?: { total?: number } } | undefined;
  try {
    const response = await createSlackUserClient(token).search.messages({
      query,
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
  const total = found?.total ?? found?.paging?.total;
  return {
    matches,
    hasMore: typeof total === 'number' ? total > matches.length : matches.length >= SEARCH_PAGE_SIZE,
  };
}

/**
 * The channel messages a person can see since `windowStartMs`, in exactly one Slack call on their
 * own token. Throws SlackAssistantError, which holds no Slack content.
 */
export async function searchRecentChannelMessages({
  token,
  windowStartMs,
}: {
  token: string;
  windowStartMs: number;
}): Promise<RecentChannelMessages> {
  const { matches, hasMore } = await searchNewest(token, `after:${searchAfterDate(windowStartMs)}`);

  const inWindow = (ts: unknown) => typeof ts === 'string' && SLACK_TS.test(ts) && Number(ts) * 1000 >= windowStartMs;
  const messages = new Map<string, RecentSlackMessage>();
  for (const match of matches) {
    const message = toRecentMessage(match);
    if (message && inWindow(message.ts)) messages.set(`${message.channelId}:${message.ts}`, message);
  }

  const reachedWindowStart = matches.some(
    match => isRecord(match) && typeof match.ts === 'string' && SLACK_TS.test(match.ts) && !inWindow(match.ts)
  );
  return {
    messages: [...messages.values()].sort(newestFirst),
    truncated: hasMore && !reachedWindowStart,
  };
}
