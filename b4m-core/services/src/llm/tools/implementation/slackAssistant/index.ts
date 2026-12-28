import {
  FindUserInputSchema,
  parseSlackPermalink,
  ReadMessageInputSchema,
  ReadThreadInputSchema,
  SearchMessagesInputSchema,
  SLACK_ASSISTANT_TOOL_DESCRIPTIONS,
  SLACK_ASSISTANT_TOOL_PARAMETERS,
  SLACK_FIND_USER_DEFAULT_LIMIT,
  SLACK_FIND_USER_MAX_LIMIT,
  SLACK_SEARCH_DEFAULT_LIMIT,
  SLACK_SEARCH_MAX_LIMIT,
  SLACK_THREAD_DEFAULT_LIMIT,
  SLACK_THREAD_MAX_LIMIT,
  SlackAssistantError,
  type SlackAssistantBackend,
  type SlackAssistantReadToolName,
} from '@bike4mind/common';
import { ZodError } from 'zod';
import type { ToolContext, ToolDefinition } from '../../base/types';

/** Upper bound on one tool result, so a long thread cannot crowd the rest of the turn out. */
export const MAX_SLACK_RESULT_CHARS = 60_000;

const NOT_A_PERMALINK =
  'That is not a Slack message link. Use a link like https://<workspace>.slack.com/archives/<channel>/p<timestamp>.';

type SlackToolRun = (backend: SlackAssistantBackend, input: unknown) => Promise<string>;

/**
 * Runs one Slack read tool, for the native tools below and the coding-session route's executor.
 * Slack failures come back as plain-words results (not connected, missing permission, not
 * accessible, throttled) that carry no Slack content; anything else is a bug and throws.
 */
export async function runSlackReadTool(
  name: SlackAssistantReadToolName,
  backend: SlackAssistantBackend | null | undefined,
  input: unknown
): Promise<string> {
  if (!backend) return new SlackAssistantError('not_connected').message;
  try {
    return await SLACK_TOOL_RUNS[name](backend, input);
  } catch (error) {
    if (error instanceof SlackAssistantError) return error.message;
    if (error instanceof ZodError) return invalidInputMessage(name, error);
    throw error;
  }
}

function slackReadTool(name: SlackAssistantReadToolName): ToolDefinition {
  return {
    name,
    implementation: (context: Omit<ToolContext, 'config'>) => ({
      toolFn: (value: unknown) => runSlackReadTool(name, context.slackAssistant, value),
      toolSchema: {
        name,
        description: SLACK_ASSISTANT_TOOL_DESCRIPTIONS[name],
        parameters: SLACK_ASSISTANT_TOOL_PARAMETERS[name],
      },
    }),
  };
}

/** Names the fields that failed and the accepted limits; never echoes the values. */
function invalidInputMessage(name: SlackAssistantReadToolName, error: ZodError): string {
  const fields = [...new Set(error.issues.map(issue => issue.path.join('.') || 'input'))].join(', ');
  return `Invalid ${name} input (${fields}). Limits: search_messages up to ${SLACK_SEARCH_MAX_LIMIT}, read_thread up to ${SLACK_THREAD_MAX_LIMIT}, find_user up to ${SLACK_FIND_USER_MAX_LIMIT}.`;
}

function shownNote(shown: number, total: number, noun: string, order: string): string | undefined {
  return shown < total ? `Showing the ${order} ${shown} of ${total} ${noun}.` : undefined;
}

/**
 * Serializes `{ note, [key]: items }`, dropping items from the end until it fits
 * MAX_SLACK_RESULT_CHARS, and says so when that cut anything.
 */
function fitResult<T>(key: string, items: T[], total: number, noun: string, order: string): string {
  let kept = items.length;
  for (;;) {
    const shown = items.slice(0, kept);
    const sizeNote = kept < items.length ? ' The rest did not fit in one result.' : '';
    const note = shownNote(kept, total, noun, order);
    const output = JSON.stringify({ note: note ? `${note}${sizeNote}` : undefined, [key]: shown });
    if (output.length <= MAX_SLACK_RESULT_CHARS || kept <= 1) return output;
    kept = Math.max(1, Math.floor(kept * 0.75));
  }
}

const SLACK_TOOL_RUNS: Record<SlackAssistantReadToolName, SlackToolRun> = {
  search_messages: async (backend, value) => {
    const { query, limit = SLACK_SEARCH_DEFAULT_LIMIT } = SearchMessagesInputSchema.parse(value);
    const { messages, total } = await backend.searchMessages({ query, limit });
    if (messages.length === 0) return `No Slack messages match "${query}".`;
    return fitResult('messages', messages, total, 'matching messages', 'latest');
  },
  read_message: async (backend, value) => {
    const { permalink } = ReadMessageInputSchema.parse(value);
    const ref = parseSlackPermalink(permalink);
    if (!ref) return NOT_A_PERMALINK;
    const message = await backend.readMessage(ref);
    if (!message) return new SlackAssistantError('not_found').message;
    return JSON.stringify({ message: { ...message, permalink } });
  },
  read_thread: async (backend, value) => {
    const { permalink, limit = SLACK_THREAD_DEFAULT_LIMIT } = ReadThreadInputSchema.parse(value);
    const ref = parseSlackPermalink(permalink);
    if (!ref) return NOT_A_PERMALINK;
    const { messages, total } = await backend.readThread({ ref, limit });
    if (messages.length === 0) return new SlackAssistantError('not_found').message;
    return fitResult('messages', messages, total, 'messages in this thread', 'first');
  },
  find_user: async (backend, value) => {
    const { query, limit = SLACK_FIND_USER_DEFAULT_LIMIT } = FindUserInputSchema.parse(value);
    const { users, total, searchedAllMembers } = await backend.findUser({ query, limit });
    const partial = searchedAllMembers
      ? undefined
      : 'The workspace is large and only part of its member list was searched; try a more exact name or the user id.';
    if (users.length === 0) return [`No Slack member matches "${query}".`, partial].filter(Boolean).join(' ');
    const note = [shownNote(users.length, total, 'matching people', 'best'), partial].filter(Boolean).join(' ');
    return JSON.stringify({ note: note || undefined, users });
  },
};

export const searchMessagesTool = slackReadTool('search_messages');
export const readMessageTool = slackReadTool('read_message');
export const readThreadTool = slackReadTool('read_thread');
export const findUserTool = slackReadTool('find_user');

export const slackAssistantTools = {
  search_messages: searchMessagesTool,
  read_message: readMessageTool,
  read_thread: readThreadTool,
  find_user: findUserTool,
} satisfies Record<SlackAssistantReadToolName, ToolDefinition>;
