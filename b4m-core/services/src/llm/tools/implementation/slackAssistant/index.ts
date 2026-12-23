import {
  FindUserInputSchema,
  parseSlackPermalink,
  ReadMessageInputSchema,
  ReadThreadInputSchema,
  SearchMessagesInputSchema,
  SLACK_ASSISTANT_TOOL_PARAMETERS,
  SLACK_FIND_USER_DEFAULT_LIMIT,
  SLACK_SEARCH_DEFAULT_LIMIT,
  SLACK_THREAD_DEFAULT_LIMIT,
  SlackAssistantError,
  type SlackAssistantBackend,
  type SlackAssistantReadToolName,
} from '@bike4mind/common';
import type { ToolContext, ToolDefinition } from '../../base/types';

const NOT_A_PERMALINK =
  'That is not a Slack message link. Use a link like https://<workspace>.slack.com/archives/<channel>/p<timestamp>.';

type SlackToolRun = (backend: SlackAssistantBackend, input: unknown) => Promise<string>;

/**
 * One Slack read tool. Slack failures come back as plain-words results (not connected, missing
 * permission, not accessible, throttled) that carry no Slack content; anything else is a bug and
 * throws.
 */
function slackReadTool(name: SlackAssistantReadToolName, description: string, run: SlackToolRun): ToolDefinition {
  return {
    name,
    implementation: (context: Omit<ToolContext, 'config'>) => ({
      toolFn: async (value: unknown) => {
        const backend = context.slackAssistant;
        if (!backend) return new SlackAssistantError('not_connected').message;
        try {
          return await run(backend, value);
        } catch (error) {
          if (error instanceof SlackAssistantError) return error.message;
          throw error;
        }
      },
      toolSchema: { name, description, parameters: SLACK_ASSISTANT_TOOL_PARAMETERS[name] },
    }),
  };
}

function shownNote(shown: number, total: number, noun: string, order: string): string | undefined {
  return shown < total ? `Showing the ${order} ${shown} of ${total} ${noun}.` : undefined;
}

export const searchMessagesTool = slackReadTool(
  'search_messages',
  "Search the user's Slack messages (everything they can see). Returns text, author, channel and permalink, newest first.",
  async (backend, value) => {
    const { query, limit = SLACK_SEARCH_DEFAULT_LIMIT } = SearchMessagesInputSchema.parse(value);
    const { messages, total } = await backend.searchMessages({ query, limit });
    if (messages.length === 0) return `No Slack messages match "${query}".`;
    return JSON.stringify({
      note: shownNote(messages.length, total, 'matching messages', 'latest'),
      messages,
    });
  }
);

export const readMessageTool = slackReadTool(
  'read_message',
  'Read one Slack message from its permalink.',
  async (backend, value) => {
    const { permalink } = ReadMessageInputSchema.parse(value);
    const ref = parseSlackPermalink(permalink);
    if (!ref) return NOT_A_PERMALINK;
    const message = await backend.readMessage(ref);
    if (!message) return new SlackAssistantError('not_found').message;
    return JSON.stringify({ message: { ...message, permalink } });
  }
);

export const readThreadTool = slackReadTool(
  'read_thread',
  'Read a Slack thread (root message and replies, oldest first) from a link to any message in it.',
  async (backend, value) => {
    const { permalink, limit = SLACK_THREAD_DEFAULT_LIMIT } = ReadThreadInputSchema.parse(value);
    const ref = parseSlackPermalink(permalink);
    if (!ref) return NOT_A_PERMALINK;
    const { messages, total } = await backend.readThread({ ref, limit });
    if (messages.length === 0) return new SlackAssistantError('not_found').message;
    return JSON.stringify({
      note: shownNote(messages.length, total, 'messages in this thread', 'first'),
      messages,
    });
  }
);

export const findUserTool = slackReadTool(
  'find_user',
  'Find people in Slack by name, display name or user id. Returns ids usable in search, e.g. from:<@U123>.',
  async (backend, value) => {
    const { query, limit = SLACK_FIND_USER_DEFAULT_LIMIT } = FindUserInputSchema.parse(value);
    const { users, searchedAllMembers } = await backend.findUser({ query, limit });
    const partial = searchedAllMembers
      ? undefined
      : 'The workspace is large and only part of its member list was searched; try a more exact name or the user id.';
    if (users.length === 0) return partial ?? `No Slack member matches "${query}".`;
    return JSON.stringify({ note: partial, users });
  }
);

export const slackAssistantTools = {
  search_messages: searchMessagesTool,
  read_message: readMessageTool,
  read_thread: readThreadTool,
  find_user: findUserTool,
} satisfies Record<SlackAssistantReadToolName, ToolDefinition>;
