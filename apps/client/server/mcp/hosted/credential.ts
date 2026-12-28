/**
 * Which credential the hosted MCP endpoint (pages/api/mcp/index.ts) takes: an MCP key (`explicitScopeOnly`) or a
 * personal key confined to one admitted scope family, sent as `Authorization: Bearer b4m_...`, or a connector access
 * token from OAuth sign-in (`Bearer b4mc_...`, server/auth/mcpConnector), and nothing else. Each refusal says how to get one. A request with no credential at
 * all may still discover the server and call the `about` tools (isKeylessRequest).
 */
import type { IncomingHttpHeaders } from 'node:http';
import { CreditHolderType, isMcpRouteConfinedScopeSet } from '@bike4mind/common';

export const MCP_KEY_HELP = 'Create an MCP key under Profile > API Keys and send it as "Authorization: Bearer <key>".';

export const CREDENTIAL_MESSAGES = {
  missing: `This endpoint needs an MCP key. ${MCP_KEY_HELP}`,
  inUrl: `Send the key in the Authorization header, never in the URL. ${MCP_KEY_HELP}`,
  xApiKey: `This endpoint takes the key as a Bearer token, not in x-api-key. ${MCP_KEY_HELP}`,
  notMcpKey: `This endpoint accepts only an MCP key or a personal API key holding only email-campaigns:write; sessions, OAuth tokens and other API keys are refused. ${MCP_KEY_HELP}`,
  expired: `This MCP key has expired. ${MCP_KEY_HELP}`,
  invalid: `This MCP key is not valid: it may be revoked, disabled or mistyped. ${MCP_KEY_HELP}`,
  refused: `This MCP key was refused. Check that the key and the account that owns it are active. ${MCP_KEY_HELP}`,
  connectorToken: 'This Bike4Mind sign-in has expired or was revoked. Reconnect Bike4Mind in your MCP client.',
  keylessToolCall: (baseUrl: string) =>
    'This tool needs you to sign in to Bike4Mind, or a Bike4Mind MCP key. To use a key, create one under Profile > ' +
    'API Keys, set it as B4M_API_KEY, then add the ' +
    `server, e.g. for Claude Code: claude mcp add --transport http bike4mind ${baseUrl}/mcp --scope user ` +
    "--header 'Authorization: Bearer ${B4M_API_KEY}'.",
} as const;

// Query names a client might put a key under. Refused rather than ignored, so a key in a URL is never accepted.
const URL_KEY_PARAMS = ['api_key', 'apikey', 'key', 'token', 'access_token'];

const BEARER_KEY = /^Bearer\s+(?:b4m_\w+|b4mc_[\w-]+\.[\w-]+)$/i;

/** Prefix of `req.apiKeyFailureReason` for a refused connector token (middlewares/connectorGrantAuth.ts). */
export const CONNECTOR_TOKEN_FAILURE_PREFIX = 'connector_token:';

type CredentialCarrier = { headers: IncomingHttpHeaders; query?: Record<string, unknown> };

// tools/call is keyless too: the route serves the `about` tools and answers every other tool with key guidance.
// server/discover is the 2026-07-28 handshake. tasks/* is not here: a keyless poll gets the 401 challenge.
const KEYLESS_METHODS = new Set([
  'initialize',
  'server/discover',
  'ping',
  'tools/list',
  'prompts/list',
  'resources/list',
  'tools/call',
]);

type ClientInfo = { clientInfo?: { name?: unknown } };
type RpcBody = {
  method?: unknown;
  id?: unknown;
  params?: ClientInfo & { _meta?: Record<string, { name?: unknown } | undefined> };
};
const rpcBody = (body: unknown): RpcBody =>
  body && typeof body === 'object' && !Array.isArray(body) ? (body as RpcBody) : {};

/** A JSON-RPC message the endpoint answers without a credential: the allowlist above, or any notification. */
export function isKeylessMethod(body: unknown): boolean {
  const { method, id } = rpcBody(body);
  if (typeof method !== 'string') return false;
  return KEYLESS_METHODS.has(method) || (method.startsWith('notifications/') && id === undefined);
}

/**
 * Lower-cased client name of MCP clients that must see a 401 on a keyless handshake (`initialize`, or 2026-07-28
 * `server/discover`), because they do not start sign-in when a later keyless `tools/call` is refused. Every other
 * client keeps keyless discovery.
 */
export const KEYLESS_INITIALIZE_REFUSED_CLIENTS: ReadonlySet<string> = new Set();

// The SDK's CLIENT_INFO_META_KEY: 2026-07-28 carries client identity per request in params._meta.
const CLIENT_INFO_META_KEY = 'io.modelcontextprotocol/clientInfo';

export function refusesKeylessInitialize(body: unknown): boolean {
  const { method, params } = rpcBody(body);
  const name =
    method === 'initialize'
      ? params?.clientInfo?.name
      : method === 'server/discover'
        ? params?._meta?.[CLIENT_INFO_META_KEY]?.name
        : undefined;
  return typeof name === 'string' && KEYLESS_INITIALIZE_REFUSED_CLIENTS.has(name.trim().toLowerCase());
}

/**
 * True for a request the keyless handler serves: no credential in any form (so a bad one is always screened), a
 * keyless method, and not a refused client.
 */
export function isKeylessRequest(req: CredentialCarrier & { body?: unknown }): boolean {
  return (
    screenCredential(req) === CREDENTIAL_MESSAGES.missing &&
    isKeylessMethod(req.body) &&
    !refusesKeylessInitialize(req.body)
  );
}

/** Refusal message for a request whose credential is not a Bearer API key, else null. Runs before any auth. */
export function screenCredential(req: CredentialCarrier): string | null {
  if (URL_KEY_PARAMS.some(name => req.query?.[name] !== undefined)) return CREDENTIAL_MESSAGES.inUrl;
  if (req.headers['x-api-key'] !== undefined) return CREDENTIAL_MESSAGES.xApiKey;
  const authorization = req.headers.authorization;
  if (!authorization) return CREDENTIAL_MESSAGES.missing;
  return BEARER_KEY.test(authorization.trim()) ? null : CREDENTIAL_MESSAGES.notMcpKey;
}

interface KeyInfo {
  scopes?: readonly string[];
  explicitScopeOnly?: boolean;
  oauthExchangeClientId?: string;
  organizationId?: string;
  billingOwnerType?: string;
}

/**
 * Refusal message for an authenticated key the hosted endpoint does not take, else null. It takes personal MCP keys,
 * and personal keys whose scopes lie inside one MCP_ROUTE_CONFINED_SCOPE_FAMILIES family (the scope gate already
 * confines those to routes that name the scope, as `explicitScopeOnly` does). Mint refuses an org-owned or exchange
 * MCP key, but an org admin can mint one billed to the org, and this refuses it here.
 */
export function screenKey(info: KeyInfo | undefined): string | null {
  const personal = !info?.billingOwnerType || info.billingOwnerType === CreditHolderType.User;
  const confined = info?.explicitScopeOnly || isMcpRouteConfinedScopeSet(info?.scopes ?? []);
  return info && confined && personal && !info.oauthExchangeClientId && !info.organizationId
    ? null
    : CREDENTIAL_MESSAGES.notMcpKey;
}

/**
 * Whether a request was authenticated by an MCP key of any billing owner, on any transport (hosted or a stdio client
 * over HTTP). Deliberately not screenKey: the /api/chat guards must also cover an org-billed MCP key.
 */
export const isMcpKey = (info: KeyInfo | undefined): boolean =>
  !!info?.explicitScopeOnly && !info.oauthExchangeClientId;

/**
 * The message the route answers a 401 from its auth chain with, keyed by the validation reason. The credential has
 * already passed screenCredential, so a 401 without a reason (e.g. the owner is banned) is about the key's account,
 * not its kind.
 */
export function chainRefusalMessage(reason: string | undefined): string {
  if (reason?.startsWith(CONNECTOR_TOKEN_FAILURE_PREFIX)) return CREDENTIAL_MESSAGES.connectorToken;
  if (reason === 'expired') return CREDENTIAL_MESSAGES.expired;
  return reason ? CREDENTIAL_MESSAGES.invalid : CREDENTIAL_MESSAGES.refused;
}
