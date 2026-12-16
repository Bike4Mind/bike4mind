import { ApiKeyScope, MCP_API_KEY_SCOPES, MCP_API_KEY_RATE_LIMIT_DEFAULTS } from '../types/entities/UserApiKeyTypes';

/**
 * OAuth connector authorization for the hosted MCP endpoint: an MCP host (claude.ai, Claude Desktop) signs the user
 * in through /oauth/authorize instead of pasting an MCP key. Server side lives in
 * apps/client/server/auth/mcpConnector/.
 */

/** Path of the MCP endpoint; the protected resource is the app origin plus this path (RFC 8707 `resource`). */
export const MCP_RESOURCE_PATH = '/mcp';

/** RFC 9728 protected-resource metadata for the MCP endpoint (the path-suffixed form of section 3.1). */
export const MCP_PROTECTED_RESOURCE_METADATA_PATH = '/.well-known/oauth-protected-resource/mcp';

/** RFC 8414 authorization-server metadata. */
export const OAUTH_AUTHORIZATION_SERVER_METADATA_PATH = '/.well-known/oauth-authorization-server';

/**
 * Prefix of a connector access token. Deliberately not `b4m_`, so the API-key extractor never mistakes one for a key.
 */
export const MCP_CONNECTOR_TOKEN_PREFIX = 'b4mc_';

/** The OAuthGrant `source` a connector consent is recorded under; Settings lists those grants as Connected apps. */
export const MCP_CONNECTOR_GRANT_SOURCE = 'mcp-connector';

/** Lifetime of a connector access token, in seconds. */
export const MCP_CONNECTOR_ACCESS_TOKEN_TTL_SECONDS = 3600;

/**
 * Scopes a connector may request: the MCP key preset plus the write and agent scopes later toolsets use. An
 * allowlist, so a scope added to ApiKeyScope later stays unrequestable until it is added here on purpose.
 */
export const MCP_CONNECTOR_REQUESTABLE_SCOPES: readonly ApiKeyScope[] = [
  ...MCP_API_KEY_SCOPES,
  ApiKeyScope.READ_AGENTS,
  ApiKeyScope.BOB_READ,
  ApiKeyScope.BOB_RUN,
];

/**
 * Scopes a connector may never request. Asserted disjoint from {@link MCP_CONNECTOR_REQUESTABLE_SCOPES}; the OIDC
 * identity scopes are here because a connector token is not a sign-in to the client.
 */
export const MCP_CONNECTOR_FORBIDDEN_SCOPES: readonly string[] = [
  ApiKeyScope.ADMIN,
  ApiKeyScope.API_KEYS_MANAGE,
  ApiKeyScope.PERSONAS_MINT,
  ApiKeyScope.DATALAKE_SHARE,
  'openid',
  'email',
  'profile',
  'offline_access',
];

/**
 * Requestable scopes that spend credits. The consent screen leaves each one unchecked until the user opts in and
 * sets the grant's monthly spend cap (billing/keyMonthlySpendCap.ts meters and caps a connector grant like a key);
 * a host that requests every advertised scope (Claude Code does) therefore gets none of these on a bare Allow.
 * Other granted scopes may still reach credit-billed routes; those are not capped by this list.
 */
export const MCP_CONNECTOR_SPENDING_SCOPES: readonly ApiKeyScope[] = [
  ApiKeyScope.AI_CHAT,
  ApiKeyScope.AI_GENERATE,
  ApiKeyScope.BOB_RUN,
];

export const isMcpConnectorSpendingScope = (scope: string): boolean =>
  (MCP_CONNECTOR_SPENDING_SCOPES as readonly string[]).includes(scope);

export const isMcpConnectorRequestableScope = (scope: string): boolean =>
  (MCP_CONNECTOR_REQUESTABLE_SCOPES as readonly string[]).includes(scope);

/** Per-grant limit: the same as an MCP key's default. */
export const MCP_CONNECTOR_RATE_LIMIT = MCP_API_KEY_RATE_LIMIT_DEFAULTS;
