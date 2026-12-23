import { z } from 'zod';
import { SLACK_ASSISTANT_READ_TOOL_NAMES } from './assistantTools';

/**
 * User-token scopes requested by the Slack user-link OAuth flow. The single source for both the
 * authorize URL (buildSlackOAuthUrl in b4m-core/slack) and the app manifest's `oauth_config.scopes.user`
 * (getControlledScopes in ../slackManifestTemplate.ts), so the two cannot drift.
 *
 * identity.* scopes are deliberately absent: Slack rejects them alongside any other user scope.
 */
export const SLACK_USER_SCOPES = [
  'reminders:write',
  'search:read',
  'channels:history',
  'groups:history',
  'im:history',
  'mpim:history',
  'users:read',
  'chat:write',
] as const;

export type SlackUserScope = (typeof SLACK_USER_SCOPES)[number];

/** The assistant's Slack tool contract. Names follow Slack's hosted MCP tools where they overlap. */
export const SLACK_ASSISTANT_TOOL_NAMES = [
  'search_messages',
  'read_message',
  'read_thread',
  'send_message',
  'find_user',
] as const;

export type SlackAssistantToolName = (typeof SLACK_ASSISTANT_TOOL_NAMES)[number];

/** Contract tools the assistant is offered today; the connection-status API reports this count. */
export const OFFERED_SLACK_ASSISTANT_TOOLS: readonly SlackAssistantToolName[] = SLACK_ASSISTANT_READ_TOOL_NAMES;

export const SlackConnectionStatusSchema = z.enum([
  'not_connected',
  'connected',
  'needs_reconnect',
  'workspace_not_installed',
]);

export type SlackConnectionStatus = z.infer<typeof SlackConnectionStatusSchema>;

export const SlackConnectionStatusResponseSchema = z.object({
  status: SlackConnectionStatusSchema,
  workspaceName: z.string().nullable(),
  toolCount: z.number().int().nonnegative(),
});

export type SlackConnectionStatusResponse = z.infer<typeof SlackConnectionStatusResponseSchema>;

export function getMissingSlackUserScopes(grantedScopes: readonly string[] | undefined): SlackUserScope[] {
  const granted = new Set(grantedScopes ?? []);
  return SLACK_USER_SCOPES.filter(scope => !granted.has(scope));
}

export type SlackUserLinkState = {
  slackUserId?: string;
  slackTeamId?: string;
  hasUserToken: boolean;
  grantedScopes?: readonly string[];
  /** Whether the user's Slack team has an active Bike4Mind app install. */
  workspaceInstalled: boolean;
};

/**
 * A link with no team id or no stored token predates the OAuth flow writing them, so a reconnect
 * fixes it. Otherwise the install is checked before scopes, since reconnecting cannot fix a missing
 * install.
 */
export function resolveSlackConnectionStatus(link: SlackUserLinkState): SlackConnectionStatus {
  if (!link.slackUserId) return 'not_connected';
  if (!link.slackTeamId) return 'needs_reconnect';
  if (!link.workspaceInstalled) return 'workspace_not_installed';
  if (!link.hasUserToken) return 'needs_reconnect';
  if (getMissingSlackUserScopes(link.grantedScopes).length > 0) return 'needs_reconnect';
  return 'connected';
}
