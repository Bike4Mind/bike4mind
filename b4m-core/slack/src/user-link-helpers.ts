import { createHash, timingSafeEqual } from 'crypto';
import { Logger } from '@bike4mind/observability';
import { ISlackDevWorkspaceDocument, SLACK_USER_SCOPES } from '@bike4mind/common';
import { getSlackDeps, getSlackDb } from './di/registry';
import type { BaseStatePayload } from './di/types';
import { selectSlackAppRow } from './slackAppSelection';

const logger = new Logger();

// Unique audience for user-link OAuth flow (prevents cross-flow attacks)
const USER_LINK_AUDIENCE = 'slack-user-link' as const;
const DESKTOP_USER_LINK_AUDIENCE = 'slack-user-link-desktop' as const;

/**
 * Shared utilities for Slack OAuth user linking flow
 *
 * These helpers are used by:
 * - /api/slack/oauth/user-link (index.ts) - Browser redirect initiation
 * - /api/slack/oauth/user-link/initiate - API-based initiation
 * - /api/slack/oauth/user-link/callback - OAuth callback handler
 */

export interface UserLinkStatePayload extends BaseStatePayload {
  userId: string;
  /** Slack app row the flow was started with; absent on states minted before the app was carried. */
  workspaceId?: string;
}

/** State of a link started from Desktop: bound to the app by `codeChallenge`, not to a browser cookie. */
export interface DesktopUserLinkStatePayload extends UserLinkStatePayload {
  workspaceId: string;
  /** Unique to this flow; Slack's code is sealed for it. */
  handle: string;
  /** Loopback port the app listens on for the answer. */
  port: number;
  codeChallenge: string;
}

export interface GetWorkspaceResult {
  success: true;
  workspace: ISlackDevWorkspaceDocument;
}

export interface GetWorkspaceError {
  success: false;
  error: 'no_oauth_configured' | 'workspace_not_found';
  message: string;
}

/**
 * Find the workspace whose OAuth credentials the flow uses: the active row named by `workspaceId`, or the
 * first active row with credentials when none is named. Used to get client_id and client_secret.
 *
 * Uses findAllActiveWithCredentials because slackClientId has select: false
 */
export async function getOAuthWorkspaceWithCredentials(
  workspaceId?: string
): Promise<GetWorkspaceResult | GetWorkspaceError> {
  const { slackDevWorkspaceRepository } = getSlackDb() as any;
  const allWorkspaces = await slackDevWorkspaceRepository.findAllActiveWithCredentials();
  const workspaceForCreds = selectSlackAppRow<{ id: string; slackClientId?: string; slackClientSecret?: string }>(
    allWorkspaces,
    workspaceId
  );

  if (!workspaceForCreds) {
    logger.error('🔐 No workspace with OAuth credentials found', { requestedWorkspaceId: workspaceId });
    return {
      success: false,
      error: 'no_oauth_configured',
      message: 'No OAuth configured. Please contact your administrator.',
    };
  }

  const workspace = await slackDevWorkspaceRepository.findByIdWithCredentials(workspaceForCreds.id);
  if (!workspace || !workspace.slackClientId) {
    logger.error('🔐 Failed to load workspace credentials', { workspaceId: workspaceForCreds.id });
    return {
      success: false,
      error: 'workspace_not_found',
      message: 'Failed to load workspace configuration',
    };
  }

  return { success: true, workspace };
}

/**
 * Build the redirect URI for the OAuth callback
 * Uses workspace's configured redirect URI or derives from request headers
 */
export function buildUserLinkRedirectUri(
  workspace: ISlackDevWorkspaceDocument,
  req: { headers: { 'x-forwarded-proto'?: string; host?: string } }
): string {
  let baseUrl: string;
  if (workspace.slackOAuthRedirectUri) {
    const workspaceRedirectUrl = new URL(workspace.slackOAuthRedirectUri);
    baseUrl = `${workspaceRedirectUrl.protocol}//${workspaceRedirectUrl.host}`;
  } else {
    baseUrl = `${req.headers['x-forwarded-proto'] || 'https'}://${req.headers.host}`;
  }
  return `${baseUrl}/api/slack/oauth/user-link/callback`;
}

/**
 * Generate a JWT state token for CSRF protection
 * Uses shared jwtStateStore utilities with algorithm pinning and OIDC claims
 * Token expires in 10 minutes
 */
export function generateUserLinkStateToken(userId: string, nonceHash?: string, workspaceId?: string): string {
  const { jwtStateStore } = getSlackDeps();
  return jwtStateStore.createStateToken<{ userId: string; workspaceId?: string }>(
    { audience: USER_LINK_AUDIENCE, expiresIn: '10m' },
    { userId, ...(workspaceId ? { workspaceId } : {}) },
    nonceHash
  );
}

export interface VerifyStateResult {
  valid: true;
  payload: UserLinkStatePayload;
}

export interface VerifyStateError {
  valid: false;
  error: 'invalid_state' | 'server_error';
  message: string;
}

/**
 * Verify and decode a JWT state token
 * Uses shared jwtStateStore utilities with audience validation
 */
export function verifyUserLinkStateToken(
  state: string,
  expectedNonceHash?: string | null
): VerifyStateResult | VerifyStateError {
  const { jwtStateStore } = getSlackDeps();
  const result = jwtStateStore.verifyStateToken<UserLinkStatePayload>(
    state,
    { audience: USER_LINK_AUDIENCE },
    expectedNonceHash
  );

  if (result.valid) {
    return { valid: true, payload: result.payload };
  }

  // Map jwtStateStore errors to user-link error format
  logger.warn('🔐 Invalid or expired state token', { reason: result.reason });
  return {
    valid: false,
    error: 'invalid_state',
    message: result.message,
  };
}

export function generateDesktopUserLinkStateToken(claims: {
  userId: string;
  workspaceId: string;
  port: number;
  codeChallenge: string;
}): string {
  const { jwtStateStore } = getSlackDeps();
  return jwtStateStore.createStateToken({ audience: DESKTOP_USER_LINK_AUDIENCE, expiresIn: '10m' }, { ...claims });
}

/** Whether a state names the Desktop flow. Unverified: it only picks which verifier the state must pass. */
export function isDesktopUserLinkState(state: string): boolean {
  try {
    const claims: unknown = JSON.parse(Buffer.from(state.split('.')[1] ?? '', 'base64url').toString('utf8'));
    return (claims as { aud?: unknown } | null)?.aud === DESKTOP_USER_LINK_AUDIENCE;
  } catch {
    return false;
  }
}

/** The payload of a valid Desktop state, or null. Holding one is not enough to link: `complete` also asks for the verifier and the sealed code. */
export function verifyDesktopUserLinkStateToken(state: string): DesktopUserLinkStatePayload | null {
  const { jwtStateStore } = getSlackDeps();
  const result = jwtStateStore.verifyStateToken<DesktopUserLinkStatePayload>(state, {
    audience: DESKTOP_USER_LINK_AUDIENCE,
  });
  return result.valid ? result.payload : null;
}

export function desktopVerifierMatches(payload: DesktopUserLinkStatePayload, codeVerifier: string): boolean {
  const actual = Buffer.from(createHash('sha256').update(codeVerifier).digest('base64url'));
  const expected = Buffer.from(payload.codeChallenge);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/**
 * OAuth scopes requested from users. Defined in @bike4mind/common so the app manifest and the
 * authorize URL share one list. The Slack user ID comes from authed_user.id in the OAuth response.
 */
export { SLACK_USER_SCOPES };

/**
 * Build the Slack OAuth authorization URL
 */
export function buildSlackOAuthUrl(clientId: string, redirectUri: string, state: string, teamId?: string): string {
  const slackAuthUrl = new URL('https://slack.com/oauth/v2/authorize');
  slackAuthUrl.searchParams.set('client_id', clientId);
  slackAuthUrl.searchParams.set('user_scope', SLACK_USER_SCOPES.join(','));
  slackAuthUrl.searchParams.set('redirect_uri', redirectUri);
  slackAuthUrl.searchParams.set('state', state);
  // Pre-select workspace so user skips the workspace picker
  if (teamId) {
    slackAuthUrl.searchParams.set('team', teamId);
  }
  return slackAuthUrl.toString();
}
