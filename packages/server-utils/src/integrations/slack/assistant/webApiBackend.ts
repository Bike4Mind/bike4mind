import type { WebClient } from '@slack/web-api';
import {
  parseSlackPermalink,
  SlackAssistantError,
  type SlackAssistantBackend,
  type SlackAssistantMessage,
  type SlackAssistantUser,
  type SlackFindUserResult,
  type SlackMessageRef,
  type SlackReadThreadResult,
  type SlackSearchMessagesResult,
} from '@bike4mind/common/slack/assistantTools';
import { runAssistantSlackCall, type SlackAssistantBudgets } from './slackCallBudget';

/** users.list pages searched by find_user before it says it stopped early (200 members a page). */
export const FIND_USER_MAX_PAGES = 10;
const USERS_LIST_PAGE_SIZE = 200;
/** Distinct authors whose names one read resolves; the rest keep their user id only. */
const MAX_AUTHOR_LOOKUPS = 20;
/** Per-message text cap, so one huge paste cannot crowd out the rest of a result. */
export const MAX_MESSAGE_TEXT_CHARS = 4000;

const NOT_CONNECTED_ERRORS = new Set([
  'not_authed',
  'invalid_auth',
  'token_revoked',
  'token_expired',
  'account_inactive',
  'no_permission',
]);
const NOT_ACCESSIBLE_ERRORS = new Set(['channel_not_found', 'not_in_channel', 'access_denied', 'is_archived']);
const NOT_FOUND_ERRORS = new Set(['thread_not_found', 'message_not_found', 'user_not_found']);

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * Maps a WebClient rejection to a SlackAssistantError. Only Slack's error code survives, never the
 * request or response body, so nothing a user wrote in Slack can reach a log line or the model
 * through an error.
 */
export function toSlackAssistantError(error: unknown): SlackAssistantError {
  if (error instanceof SlackAssistantError) return error;
  if (!isRecord(error)) return new SlackAssistantError('unavailable');

  if (error.code === 'slack_webapi_rate_limited_error') {
    const retryAfter = typeof error.retryAfter === 'number' ? error.retryAfter : undefined;
    return new SlackAssistantError('rate_limited', { retryAfterSeconds: retryAfter });
  }
  // The client's answer to a 429 without a readable Retry-After header, which carries no code.
  if (error instanceof Error && error.message.startsWith('Retry header did not contain a valid timeout')) {
    return new SlackAssistantError('rate_limited');
  }
  if (error.code !== 'slack_webapi_platform_error') return new SlackAssistantError('unavailable');

  const slackError = isRecord(error.data) ? stringField(error.data, 'error') : undefined;
  if (!slackError) return new SlackAssistantError('unavailable');
  if (slackError === 'ratelimited') return new SlackAssistantError('rate_limited');
  if (NOT_CONNECTED_ERRORS.has(slackError)) return new SlackAssistantError('not_connected');
  if (slackError === 'missing_scope') return new SlackAssistantError('missing_scope');
  if (NOT_ACCESSIBLE_ERRORS.has(slackError)) return new SlackAssistantError('not_accessible');
  if (NOT_FOUND_ERRORS.has(slackError)) return new SlackAssistantError('not_found');
  return new SlackAssistantError('unavailable', { slackError });
}

export function capText(text: string): string {
  if (text.length <= MAX_MESSAGE_TEXT_CHARS) return text;
  return `${text.slice(0, MAX_MESSAGE_TEXT_CHARS)} [message cut at ${MAX_MESSAGE_TEXT_CHARS} characters]`;
}

/**
 * A message's readable text. Integration posts and file shares often carry no `text`, so fall back
 * to attachment fallbacks and file names rather than reading as an empty message.
 */
export function messageText(raw: Record<string, unknown>): string {
  if (typeof raw.text === 'string' && raw.text.trim().length > 0) return raw.text;
  const attachments = Array.isArray(raw.attachments) ? raw.attachments : [];
  const fallbacks = attachments.flatMap(item => {
    if (!isRecord(item)) return [];
    const text = stringField(item, 'fallback') ?? stringField(item, 'text');
    return text ? [text] : [];
  });
  const files = Array.isArray(raw.files) ? raw.files : [];
  const fileNames = files.flatMap(item => {
    const name = isRecord(item) ? (stringField(item, 'title') ?? stringField(item, 'name')) : undefined;
    return name ? [`[file: ${name}]`] : [];
  });
  return [...fallbacks, ...fileNames].join('\n');
}

function toMessage(raw: unknown, channelId: string): SlackAssistantMessage | null {
  if (!isRecord(raw)) return null;
  const ts = stringField(raw, 'ts');
  if (!ts) return null;
  const threadTs = stringField(raw, 'thread_ts');
  const replyCount = typeof raw.reply_count === 'number' ? raw.reply_count : undefined;
  return {
    channelId,
    userId: stringField(raw, 'user') ?? stringField(raw, 'bot_id'),
    userName: stringField(raw, 'username'),
    ts,
    ...(threadTs ? { threadTs } : {}),
    ...(replyCount !== undefined ? { replyCount } : {}),
    text: capText(messageText(raw)),
  };
}

function toUser(raw: unknown): SlackAssistantUser | null {
  if (!isRecord(raw)) return null;
  const id = stringField(raw, 'id');
  const name = stringField(raw, 'name');
  if (!id || !name) return null;
  const profile = isRecord(raw.profile) ? raw.profile : {};
  return {
    id,
    name,
    realName: stringField(raw, 'real_name') ?? stringField(profile, 'real_name'),
    displayName: stringField(profile, 'display_name'),
    title: stringField(profile, 'title'),
    isBot: raw.is_bot === true,
    deleted: raw.deleted === true,
  };
}

/** Exact name matches rank before partial ones; -1 means no match. */
function userMatchRank(user: SlackAssistantUser, needle: string): number {
  const fields = [user.name, user.realName, user.displayName].filter((f): f is string => Boolean(f));
  const lowered = fields.map(field => field.toLowerCase());
  if (lowered.includes(needle)) return 0;
  if (lowered.some(field => field.startsWith(needle))) return 1;
  if (lowered.some(field => field.includes(needle))) return 2;
  return -1;
}

// Slack member ids: U or W, then 8+ uppercase letters and digits with at least one digit, so an
// all-caps name such as WILL is searched by name instead.
const USER_ID = /^[UW](?=[A-Z0-9]*\d)[A-Z0-9]{8,}$/;

/**
 * SlackAssistantBackend over the Slack Web API, acting as one user through their user token. The
 * client must not retry or sleep on rate limits (rejectRateLimitedCalls, retries 0): a throttled
 * read fails fast with a plain-words note instead of stalling the turn.
 */
export class SlackWebApiAssistantBackend implements SlackAssistantBackend {
  constructor(
    private readonly client: WebClient,
    /** The workspace's shared call budgets; calls are uncounted without them. */
    private readonly budgets?: SlackAssistantBudgets
  ) {}

  private async call<T>(request: () => Promise<T>): Promise<T> {
    try {
      return await request();
    } catch (error) {
      throw toSlackAssistantError(error);
    }
  }

  /** A call to a budgeted method. Each request to Slack goes through here once, so each is counted once. */
  private async countedCall<T>(method: keyof SlackAssistantBudgets, request: () => Promise<T>): Promise<T> {
    const call = () => this.call(request);
    return this.budgets ? runAssistantSlackCall(this.budgets[method], call) : call();
  }

  async searchMessages({ query, limit }: { query: string; limit: number }): Promise<SlackSearchMessagesResult> {
    const response = await this.countedCall('search', () =>
      this.client.search.messages({ query, count: limit, sort: 'timestamp', sort_dir: 'desc' })
    );
    const matches: unknown[] = response.messages?.matches ?? [];
    const messages = matches.flatMap(match => {
      if (!isRecord(match)) return [];
      const channel = isRecord(match.channel) ? match.channel : {};
      const channelId = stringField(channel, 'id');
      if (!channelId) return [];
      const message = toMessage(match, channelId);
      if (!message) return [];
      const permalink = stringField(match, 'permalink');
      const threadTs = permalink ? parseSlackPermalink(permalink)?.threadTs : undefined;
      return [
        {
          ...message,
          channelName: stringField(channel, 'name'),
          ...(permalink ? { permalink } : {}),
          ...(threadTs && !message.threadTs ? { threadTs } : {}),
        },
      ];
    });
    const total = response.messages?.total ?? response.messages?.paging?.total ?? messages.length;
    return { messages: messages.slice(0, limit), total: Math.max(total, messages.length) };
  }

  async readMessage(ref: SlackMessageRef): Promise<SlackAssistantMessage | null> {
    const message = ref.threadTs
      ? await this.findInReplies(ref.channelId, ref.threadTs, ref.messageTs)
      : ((await this.findInHistory(ref.channelId, ref.messageTs)) ??
        // A reply linked without its thread_ts is not in channel history.
        (await this.findInReplies(ref.channelId, ref.messageTs, ref.messageTs)));
    if (!message) return null;
    const [named] = await this.withAuthorNames([message]);
    return named;
  }

  async readThread({ ref, limit }: { ref: SlackMessageRef; limit: number }): Promise<SlackReadThreadResult> {
    let rootTs = ref.threadTs ?? ref.messageTs;
    let raw = await this.fetchReplies(ref.channelId, rootTs, limit);
    // A link to a reply that carries no thread_ts returns only that reply; follow it to its root.
    const first = raw[0] ? toMessage(raw[0], ref.channelId) : null;
    if (first?.threadTs && first.threadTs !== rootTs) {
      rootTs = first.threadTs;
      raw = await this.fetchReplies(ref.channelId, rootTs, limit);
    }
    const messages = raw
      .map(item => toMessage(item, ref.channelId))
      .filter((m): m is SlackAssistantMessage => m !== null);
    const root = messages.find(m => m.ts === rootTs);
    const total = root?.replyCount !== undefined ? root.replyCount + 1 : messages.length;
    return { messages: await this.withAuthorNames(messages), total: Math.max(total, messages.length) };
  }

  async findUser({ query, limit }: { query: string; limit: number }): Promise<SlackFindUserResult> {
    const trimmed = query.trim().replace(/^@/, '');
    if (USER_ID.test(trimmed)) {
      try {
        const response = await this.call(() => this.client.users.info({ user: trimmed }));
        const user = toUser(response.user);
        return { users: user ? [user] : [], total: user ? 1 : 0, searchedAllMembers: true };
      } catch (error) {
        if (error instanceof SlackAssistantError && error.code === 'not_found') {
          return { users: [], total: 0, searchedAllMembers: true };
        }
        throw error;
      }
    }

    const needle = trimmed.toLowerCase();
    const ranked = new Map<string, { user: SlackAssistantUser; rank: number }>();
    let cursor: string | undefined;
    let pages = 0;
    do {
      const response = await this.call(() => this.client.users.list({ limit: USERS_LIST_PAGE_SIZE, cursor }));
      for (const raw of response.members ?? []) {
        const user = toUser(raw);
        if (!user) continue;
        const rank = userMatchRank(user, needle);
        if (rank >= 0) ranked.set(user.id, { user, rank });
      }
      cursor = response.response_metadata?.next_cursor || undefined;
      pages += 1;
    } while (cursor && pages < FIND_USER_MAX_PAGES);

    // Active people first, then by match quality.
    const sorted = [...ranked.values()].sort(
      (a, b) => Number(a.user.deleted) - Number(b.user.deleted) || a.rank - b.rank
    );
    return {
      users: sorted.slice(0, limit).map(entry => entry.user),
      total: sorted.length,
      searchedAllMembers: !cursor,
    };
  }

  private async findInHistory(channelId: string, ts: string): Promise<SlackAssistantMessage | null> {
    const response = await this.countedCall('history', () =>
      this.client.conversations.history({ channel: channelId, oldest: ts, latest: ts, inclusive: true, limit: 1 })
    );
    return this.exactMatch(response.messages ?? [], channelId, ts);
  }

  private async findInReplies(channelId: string, threadTs: string, ts: string): Promise<SlackAssistantMessage | null> {
    let raw: unknown[];
    try {
      // conversations.replies puts the thread root first whatever the window, so the exact ts is
      // matched below rather than trusting the first element.
      raw = await this.fetchReplies(channelId, threadTs, 2, { oldest: ts, latest: ts });
    } catch (error) {
      if (error instanceof SlackAssistantError && error.code === 'not_found') return null;
      throw error;
    }
    return this.exactMatch(raw, channelId, ts);
  }

  private async fetchReplies(
    channelId: string,
    threadTs: string,
    limit: number,
    window?: { oldest: string; latest: string }
  ): Promise<unknown[]> {
    const response = await this.countedCall('replies', () =>
      this.client.conversations.replies({
        channel: channelId,
        ts: threadTs,
        limit,
        ...(window ? { ...window, inclusive: true } : {}),
      })
    );
    return (response.messages ?? []).slice(0, limit);
  }

  private exactMatch(raw: unknown[], channelId: string, ts: string): SlackAssistantMessage | null {
    for (const item of raw) {
      const message = toMessage(item, channelId);
      if (message?.ts === ts) return message;
    }
    return null;
  }

  /**
   * Fills userName from users.info for up to MAX_AUTHOR_LOOKUPS distinct authors. A failed lookup
   * leaves that author as a user id: the messages are the result, a name is a nicety.
   */
  private async withAuthorNames(messages: SlackAssistantMessage[]): Promise<SlackAssistantMessage[]> {
    const ids = [
      ...new Set(
        messages.filter(m => !m.userName && m.userId !== undefined && /^[UW]/.test(m.userId)).map(m => m.userId)
      ),
    ]
      .filter((id): id is string => Boolean(id))
      .slice(0, MAX_AUTHOR_LOOKUPS);
    if (ids.length === 0) return messages;
    const names = new Map<string, string>();
    await Promise.all(
      ids.map(async id => {
        try {
          const user = toUser((await this.client.users.info({ user: id })).user);
          if (user) names.set(id, user.displayName || user.realName || user.name);
        } catch {
          // Name lookup is best-effort; the message keeps its user id.
        }
      })
    );
    return messages.map(m => (m.userId && names.has(m.userId) ? { ...m, userName: names.get(m.userId) } : m));
  }
}
