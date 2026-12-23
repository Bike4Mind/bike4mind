import {
  SLACK_ASSISTANT_READ_TOOL_NAMES,
  isSlackAssistantReadTool,
  type AuthOrigin,
  type SlackAssistantBackend,
} from '@bike4mind/common';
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
 * A new run's resolved belt plus the Slack read tools, when the belt is a default selection
 * (`toolbeltIsDefaultSelection`) and the profile does not deny them. An explicit selection is left
 * exactly as chosen. Runs before the belt is persisted, so a continuation replays the same answer.
 */
export function withSlackAssistantEligibility(
  belt: string[],
  input: { beltIsDefault: boolean; deniedTools: readonly string[] | undefined }
): string[] {
  if (!input.beltIsDefault) return belt;
  const denied = new Set(input.deniedTools ?? []);
  return [...new Set([...belt, ...SLACK_ASSISTANT_READ_TOOL_NAMES.filter(name => !denied.has(name))])];
}

/** This invocation's toolbelt without the Slack read tools when no Slack backend resolved for it. */
export function withoutUnbackedSlackTools(toolNames: string[], slackAssistant: SlackAssistantBackend | null): string[] {
  if (slackAssistant) return toolNames;
  return toolNames.filter(name => !isSlackAssistantReadTool(name));
}
