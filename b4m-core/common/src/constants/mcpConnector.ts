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

/**
 * Redirect targets a dynamically registered connector (RFC 7591, POST /api/oauth/register) is trusted with. A
 * registration whose every redirect URI matches is stored verified; any other https redirect is accepted but stored
 * unverified, and such a client is held to non-spending scopes and private publishing
 * (apps/client/server/auth/mcpConnector/authorize.ts and middlewares/connectorGrantAuth.ts).
 * https entries match the URI's canonical href: exactly, or a prefix followed by one id segment.
 */
export const MCP_DCR_VERIFIED_REDIRECTS = {
  httpsExact: [
    // ChatGPT's fixed callback, used when the server returns RFC 9207 `iss` (we do).
    'https://chatgpt.com/connector_platform_oauth_redirect',
    'https://vscode.dev/redirect',
    'https://insiders.vscode.dev/redirect',
  ],
  httpsIdPrefixes: ['https://chatgpt.com/connector/oauth/'],
  customSchemes: ['cursor:', 'vscode:', 'vscode-insiders:'],
} as const;

/** Why an unverified client is refused a spending scope, a billed route or a ceiling above private. */
export const MCP_DCR_UNVERIFIED_CLIENT_MESSAGE =
  'This app registered itself with a redirect address Bike4Mind has not verified, so it may not spend credits or ' +
  'publish beyond private.';

/** Lifetime of a registration no code exchange has used yet, in seconds; a used one does not expire. */
export const MCP_DCR_UNUSED_TTL_SECONDS = 24 * 60 * 60;
/** Registrations per client IP per hour. */
export const MCP_DCR_PER_IP_PER_HOUR = 10;
/** Registrations per hour across all IPs. */
export const MCP_DCR_GLOBAL_PER_HOUR = 300;

const DCR_LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);
const DCR_ID_SEGMENT = /^[A-Za-z0-9_-]{1,128}$/;
const DCR_MAX_REDIRECT_URI_LENGTH = 2048;

export type DcrRedirectClass = 'verified' | 'unverified' | 'invalid';

/**
 * Classifies a redirect URI offered at dynamic registration. `invalid` (refused): unparseable, too long, whitespace,
 * a fragment, credentials, a non-canonical scheme, http off loopback, or any scheme other than https, loopback http
 * and the allowlisted custom schemes. `verified`: on {@link MCP_DCR_VERIFIED_REDIRECTS} or loopback http.
 * `unverified`: any other https URI.
 */
export function classifyDcrRedirectUri(value: string): DcrRedirectClass {
  if (value.length > DCR_MAX_REDIRECT_URI_LENGTH || /\s/.test(value) || value.includes('#')) return 'invalid';
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return 'invalid';
  }
  // The stored string is matched exactly later, so the scheme must already be in its lower-case canonical form.
  if (!value.startsWith(url.protocol) || url.username || url.password) return 'invalid';

  if ((MCP_DCR_VERIFIED_REDIRECTS.customSchemes as readonly string[]).includes(url.protocol)) return 'verified';
  if (url.protocol === 'http:') return DCR_LOOPBACK_HOSTNAMES.has(url.hostname) ? 'verified' : 'invalid';
  if (url.protocol !== 'https:' || !url.hostname) return 'invalid';

  // href is the canonical form, so dot segments, a default port or an encoded host cannot pass as an allowed entry.
  if (url.href !== value) return 'unverified';
  if ((MCP_DCR_VERIFIED_REDIRECTS.httpsExact as readonly string[]).includes(value)) return 'verified';
  const isIdUnderPrefix = MCP_DCR_VERIFIED_REDIRECTS.httpsIdPrefixes.some(
    prefix => value.startsWith(prefix) && DCR_ID_SEGMENT.test(value.slice(prefix.length))
  );
  return isIdUnderPrefix ? 'verified' : 'unverified';
}
