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

/**
 * The fields after `toolCount` have defaults so a newer client can still read a server that predates
 * them.
 */
export const SlackConnectionStatusResponseSchema = z.object({
  status: SlackConnectionStatusSchema,
  workspaceName: z.string().nullable(),
  toolCount: z.number().int().nonnegative(),
  /** Names of the tools `toolCount` counts. */
  tools: z.array(z.string()).default([]),
  /** The `acme` of `acme.slack.com`; null for a link made before it was recorded. */
  workspaceDomain: z.string().nullable().default(null),
  displayName: z.string().nullable().default(null),
  connectedAt: z.iso.datetime().nullable().default(null),
  /** False when this server has no Slack app to connect through. */
  connectable: z.boolean().default(true),
});

export type SlackConnectionStatusResponse = z.infer<typeof SlackConnectionStatusResponseSchema>;

/** Everything a Slack user link stores. Whatever ends the link removes all of it. */
export const SLACK_USER_LINK_PATHS = [
  'slackSettings.slackUserId',
  'slackSettings.slackTeamId',
  'slackSettings.slackUserToken',
  'slackSettings.slackUserScopes',
  'slackSettings.slackTeamDomain',
  'slackSettings.slackDisplayName',
  'slackSettings.slackLinkedAt',
] as const;

/**
 * Desktop's link flow. The browser that approves in Slack is not the client that asked, so the flow is
 * bound to the app: `codeChallenge` is the base64url SHA-256 of a verifier only the app holds. The
 * callback encrypts Slack's one-time code for that one flow and sends the browser to the app's loopback
 * port with it. The app completes the link with the sealed code, the verifier and the session of the
 * user who started it; the server opens the code only for the flow it was sealed for.
 */
export const SLACK_DESKTOP_LOOPBACK_PATH = '/slack/callback';
/** Query parameter of the loopback address that carries the sealed code. */
export const SLACK_DESKTOP_SEALED_CODE_PARAM = 'sealed_code';

export const SlackDesktopLinkStartSchema = z.object({
  port: z.number().int().min(1024).max(65535),
  codeChallenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});

export const SlackDesktopLinkCompleteSchema = z.object({
  sealedCode: z
    .string()
    .max(4096)
    .regex(/^v2:[a-f0-9]{32}:[a-f0-9]{32}:[a-f0-9]+$/),
  state: z.string().min(1).max(4096),
  codeVerifier: z.string().regex(/^[A-Za-z0-9_-]{43,128}$/),
});

/** `withoutSlack` removes the link although Slack did not confirm that it ended the access. */
export const SlackUserLinkDisconnectSchema = z.object({ withoutSlack: z.boolean().default(false) });

export type SlackUserLinkDisconnect = z.infer<typeof SlackUserLinkDisconnectSchema>;
export type SlackDesktopLinkStart = z.infer<typeof SlackDesktopLinkStartSchema>;
export type SlackDesktopLinkComplete = z.infer<typeof SlackDesktopLinkCompleteSchema>;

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
