import { SLACK_ASSISTANT_READ_TOOL_NAMES, type AuthOrigin, type SlackAssistantBackend } from '@bike4mind/common';
import type { Logger } from '@bike4mind/observability';
import { executionTurnAuth } from '@bike4mind/server-utils/auth/turnAuth';
import { resolveSlackAssistant } from '@bike4mind/server-utils/integrations/slack/assistant/resolveSlackAssistant';

/**
 * This invocation's Slack backend for the Slack read tools, or null. Re-resolved on every
 * invocation (a continuation included), so a link revoked mid-run takes the tools away and nothing
 * Slack-bound rides the checkpoint. Never rejects: a failed lookup costs the tools, not the run.
 */
export async function resolveRunSlackAssistant(args: {
  execution: { userId: string; authOrigin?: AuthOrigin; apiKeyId?: string };
  slackUserId: string | undefined;
  /** session.disableUserIntegrations: a curated or MCP-key run gets only its server-owned tools. */
  userIntegrationsDisabled: boolean;
  logger: Logger;
  resolve?: typeof resolveSlackAssistant;
}): Promise<SlackAssistantBackend | null> {
  const { execution, slackUserId, userIntegrationsDisabled, logger, resolve = resolveSlackAssistant } = args;
  if (userIntegrationsDisabled) return null;
  try {
    return await resolve({
      userId: execution.userId,
      authOrigin: executionTurnAuth(execution).authOrigin,
      slackUserId,
    });
  } catch (error) {
    logger.warn('[SlackAssistant] Could not resolve the Slack link; Slack tools are off for this invocation', {
      error: error instanceof Error ? error.name : 'unknown',
    });
    return null;
  }
}

/**
 * The run's toolbelt names with the Slack read tools added when a backend resolved. Added before
 * the session tool policy, so a session or profile that denies them still wins.
 */
export function withSlackAssistantTools(toolNames: string[], slackAssistant: SlackAssistantBackend | null): string[] {
  return slackAssistant ? [...new Set([...toolNames, ...SLACK_ASSISTANT_READ_TOOL_NAMES])] : toolNames;
}
