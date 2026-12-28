import { z } from 'zod';
import type { SlackAssistantToolName } from './userLink';

/**
 * The assistant's Slack read tools: one contract for the native tools, the coding-session route
 * (/api/ai/v1/tools) and the Desktop/CLI declarations. The backend behind it is swappable (SlackAssistantBackend),
 * so moving to another Slack transport changes only the implementation.
 *
 * Slack content these tools return is turn-scoped (TOOL_OUTPUT_RETENTION in
 * ../utils/toolOutputRetention.ts): it feeds the model for one turn and is never saved.
 */
export const SLACK_ASSISTANT_READ_TOOL_NAMES = [
  'search_messages',
  'read_message',
  'read_thread',
  'find_user',
] as const satisfies readonly SlackAssistantToolName[];

export type SlackAssistantReadToolName = (typeof SLACK_ASSISTANT_READ_TOOL_NAMES)[number];

const SLACK_READ_TOOL_SET: ReadonlySet<string> = new Set(SLACK_ASSISTANT_READ_TOOL_NAMES);

export function isSlackAssistantReadTool(name: string | undefined): name is SlackAssistantReadToolName {
  return name !== undefined && SLACK_READ_TOOL_SET.has(name);
}

export const SLACK_SEARCH_DEFAULT_LIMIT = 20;
export const SLACK_SEARCH_MAX_LIMIT = 50;
export const SLACK_THREAD_DEFAULT_LIMIT = 50;
export const SLACK_THREAD_MAX_LIMIT = 200;
export const SLACK_FIND_USER_DEFAULT_LIMIT = 5;
export const SLACK_FIND_USER_MAX_LIMIT = 20;

const permalinkField = z.string().trim().min(1).max(2000);

export const SearchMessagesInputSchema = z.object({
  query: z.string().trim().min(1).max(500),
  limit: z.number().int().min(1).max(SLACK_SEARCH_MAX_LIMIT).optional(),
});

export const ReadMessageInputSchema = z.object({
  permalink: permalinkField,
});

export const ReadThreadInputSchema = z.object({
  permalink: permalinkField,
  limit: z.number().int().min(1).max(SLACK_THREAD_MAX_LIMIT).optional(),
});

export const FindUserInputSchema = z.object({
  query: z.string().trim().min(1).max(200),
  limit: z.number().int().min(1).max(SLACK_FIND_USER_MAX_LIMIT).optional(),
});

type SlackToolParameters = {
  type: 'object';
  properties: Record<string, { type: 'string' | 'number'; description: string }>;
  required: string[];
};

/** Model-facing descriptions, shared by every surface that declares the tools. */
export const SLACK_ASSISTANT_TOOL_DESCRIPTIONS: Record<SlackAssistantReadToolName, string> = {
  search_messages:
    "Search the user's Slack messages (everything they can see). Returns text, author, channel and permalink, newest first.",
  read_message: 'Read one Slack message from its permalink.',
  read_thread: 'Read a Slack thread (root message and replies, oldest first) from a link to any message in it.',
  find_user: 'Find people in Slack by name, display name or user id. Returns ids usable in search, e.g. from:<@U123>.',
};

/** Model-facing JSON schemas; each mirrors the Zod schema of the same tool above. */
export const SLACK_ASSISTANT_TOOL_PARAMETERS = {
  search_messages: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description: 'Slack search syntax, e.g. "deploy in:#eng from:@sam after:2026-01-01".',
      },
      limit: { type: 'number', description: `Max results, newest first (default ${SLACK_SEARCH_DEFAULT_LIMIT}).` },
    },
    required: ['query'],
  },
  read_message: {
    type: 'object',
    properties: {
      permalink: { type: 'string', description: 'Slack message link (https://<workspace>.slack.com/archives/...).' },
    },
    required: ['permalink'],
  },
  read_thread: {
    type: 'object',
    properties: {
      permalink: { type: 'string', description: 'Link to any message in the thread.' },
      limit: { type: 'number', description: `Max messages (default ${SLACK_THREAD_DEFAULT_LIMIT}).` },
    },
    required: ['permalink'],
  },
  find_user: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Name, display name or user id (U...).' },
      limit: { type: 'number', description: `Max people (default ${SLACK_FIND_USER_DEFAULT_LIMIT}).` },
    },
    required: ['query'],
  },
} satisfies Record<SlackAssistantReadToolName, SlackToolParameters>;

export type SlackMessageRef = {
  channelId: string;
  /** The linked message's ts, e.g. `1712345678.123456`. */
  messageTs: string;
  /** The thread root's ts when the link points into a thread. */
  threadTs?: string;
};

const SLACK_TS = /^\d{10}\.\d{6}$/;
const CHANNEL_ID = /^[CDG][A-Z0-9]{2,}$/;

/** `p1712345678123456` -> `1712345678.123456`. */
function permalinkTsToSlackTs(segment: string): string | null {
  const match = /^p(\d{10})(\d{6})$/.exec(segment);
  return match ? `${match[1]}.${match[2]}` : null;
}

/**
 * Parses `https://<workspace>.slack.com/archives/<channel>/p<ts>[?thread_ts=<ts>]`. Returns null for
 * anything else, including a link to another host, so a crafted URL cannot pass as a Slack message.
 */
export function parseSlackPermalink(permalink: string): SlackMessageRef | null {
  let url: URL;
  try {
    url = new URL(permalink.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  if (url.hostname !== 'slack.com' && !url.hostname.endsWith('.slack.com')) return null;

  const [archives, channelId, tsSegment, ...rest] = url.pathname.split('/').filter(Boolean);
  if (archives !== 'archives' || rest.length > 0 || !channelId || !tsSegment) return null;
  if (!CHANNEL_ID.test(channelId)) return null;

  const messageTs = permalinkTsToSlackTs(tsSegment);
  if (!messageTs) return null;

  const threadTs = url.searchParams.get('thread_ts');
  if (threadTs !== null && !SLACK_TS.test(threadTs)) return null;

  return threadTs && threadTs !== messageTs ? { channelId, messageTs, threadTs } : { channelId, messageTs };
}

export type SlackAssistantMessage = {
  channelId: string;
  channelName?: string;
  userId?: string;
  userName?: string;
  ts: string;
  threadTs?: string;
  replyCount?: number;
  text: string;
  permalink?: string;
};

export type SlackAssistantUser = {
  id: string;
  name: string;
  realName?: string;
  displayName?: string;
  title?: string;
  isBot: boolean;
  deleted: boolean;
};

export type SlackSearchMessagesResult = { messages: SlackAssistantMessage[]; total: number };
export type SlackReadThreadResult = { messages: SlackAssistantMessage[]; total: number };
export type SlackFindUserResult = {
  users: SlackAssistantUser[];
  /** Members matched before the cut to the limit. */
  total: number;
  /** False when the member directory was larger than the backend searched through. */
  searchedAllMembers: boolean;
};

/**
 * One Slack identity's read access, bound to that user's credential. Implementations throw
 * SlackAssistantError for every failure, with a message that holds no Slack content.
 */
export interface SlackAssistantBackend {
  searchMessages(params: { query: string; limit: number }): Promise<SlackSearchMessagesResult>;
  /** The message at `ref`, or null when Slack has no message at exactly that ts. */
  readMessage(ref: SlackMessageRef): Promise<SlackAssistantMessage | null>;
  /** The thread containing `ref`, oldest first, root included. */
  readThread(params: { ref: SlackMessageRef; limit: number }): Promise<SlackReadThreadResult>;
  findUser(params: { query: string; limit: number }): Promise<SlackFindUserResult>;
}

export type SlackAssistantErrorCode =
  'not_connected' | 'missing_scope' | 'not_accessible' | 'not_found' | 'rate_limited' | 'unavailable';

const SLACK_ASSISTANT_ERROR_MESSAGES: Record<SlackAssistantErrorCode, string> = {
  not_connected: 'Slack is not connected, or the connection has expired. Reconnect Slack in Settings > Integrations.',
  missing_scope: 'The Slack connection is missing a permission this needs. Reconnect Slack in Settings > Integrations.',
  not_accessible: 'That Slack conversation is not accessible to you, or it does not exist.',
  not_found: 'Slack has no message at that link.',
  rate_limited: 'Slack is limiting requests right now. Try again in a minute.',
  unavailable: 'Slack could not be reached. Try again shortly.',
};

/** A Slack read failure whose message is safe to show the model and to log: it holds no Slack content. */
export class SlackAssistantError extends Error {
  readonly code: SlackAssistantErrorCode;
  /** Slack's own Retry-After, when it sent one with a `rate_limited` answer. */
  readonly retryAfterSeconds?: number;

  constructor(code: SlackAssistantErrorCode, options?: { retryAfterSeconds?: number; slackError?: string }) {
    const base = SLACK_ASSISTANT_ERROR_MESSAGES[code];
    const retryHint =
      code === 'rate_limited' && options?.retryAfterSeconds
        ? ` Slack asked to wait ${options.retryAfterSeconds} seconds.`
        : '';
    // Slack error codes are short snake_case tokens; anything else is dropped rather than echoed.
    const slackError = options?.slackError && /^[a-z_]{1,64}$/.test(options.slackError) ? options.slackError : null;
    const slackHint = code === 'unavailable' && slackError ? ` (Slack error: ${slackError})` : '';
    super(`${base}${retryHint}${slackHint}`);
    this.name = 'SlackAssistantError';
    this.code = code;
    this.retryAfterSeconds = code === 'rate_limited' ? options?.retryAfterSeconds : undefined;
  }
}
