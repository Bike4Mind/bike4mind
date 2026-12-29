import { userRepository } from '@bike4mind/database';
import type { Logger } from '@bike4mind/observability';
import {
  SLACK_ASSISTANT_READ_TOOL_NAMES,
  type SlackAssistantBackend,
  type SlackAssistantReadToolName,
} from '@bike4mind/common/slack/assistantTools';
import type { ServerToolExecutor } from '@bike4mind/services';
import { runSlackReadTool } from '@bike4mind/services/llm/tools/implementation/slackAssistant';
import { resolveSlackAssistant } from './resolveSlackAssistant';

/**
 * The Slack read tools for coding sessions (POST /api/ai/v1/tools). Each call resolves the
 * authenticated caller's own Slack link afresh, so a disconnect applies to the next call; a caller
 * without a connected link gets the plain "not connected" sentence, never another credential.
 *
 * Wire this only into a transport that authenticates a person's session: a caller holding an API
 * key acts for an integration and must not read the person's Slack (see resolveSlackAssistant).
 *
 * Slack content goes back in the response and nowhere else. The host persists whatever this throws
 * to the tool audit log, so an unexpected failure is rethrown as a fixed sentence and only its class is logged.
 */
export function buildSlackToolExecutors(
  logger: Pick<Logger, 'error'>
): Record<SlackAssistantReadToolName, ServerToolExecutor> {
  const executorFor =
    (name: SlackAssistantReadToolName): ServerToolExecutor =>
    async request => {
      try {
        return await runSlackReadTool(name, await resolveCallerSlack(request.userId), request.input);
      } catch (error) {
        logger.error(
          `[slack-tools] ${name} failed unexpectedly: ${error instanceof Error ? error.name : 'unknown error'}`
        );
        throw new Error('The Slack request failed unexpectedly. Try again shortly.');
      }
    };
  return Object.fromEntries(SLACK_ASSISTANT_READ_TOOL_NAMES.map(name => [name, executorFor(name)])) as Record<
    SlackAssistantReadToolName,
    ServerToolExecutor
  >;
}

async function resolveCallerSlack(userId: string): Promise<SlackAssistantBackend | null> {
  const user = await userRepository.findById(userId);
  return resolveSlackAssistant({ userId, authOrigin: 'session', slackUserId: user?.slackSettings?.slackUserId });
}
