/**
 * Which credential the hosted MCP endpoint (pages/api/mcp/index.ts) takes: an MCP key (`explicitScopeOnly`) sent as
 * `Authorization: Bearer b4m_...`, and nothing else. Each refusal says how to get one.
 */
import type { IncomingHttpHeaders } from 'node:http';
import { CreditHolderType } from '@bike4mind/common';

export const MCP_KEY_HELP = 'Create an MCP key under Profile > API Keys and send it as "Authorization: Bearer <key>".';

export const CREDENTIAL_MESSAGES = {
  missing: `This endpoint needs an MCP key. ${MCP_KEY_HELP}`,
  inUrl: `Send the key in the Authorization header, never in the URL. ${MCP_KEY_HELP}`,
  xApiKey: `This endpoint takes the key as a Bearer token, not in x-api-key. ${MCP_KEY_HELP}`,
  notMcpKey: `This endpoint accepts only an MCP key; sessions, OAuth tokens and other API keys are refused. ${MCP_KEY_HELP}`,
  expired: `This MCP key has expired. ${MCP_KEY_HELP}`,
  invalid: `This MCP key is not valid: it may be revoked, disabled or mistyped. ${MCP_KEY_HELP}`,
  refused: `This MCP key was refused. Check that the key and the account that owns it are active. ${MCP_KEY_HELP}`,
} as const;

// Query names a client might put a key under. Refused rather than ignored, so a key in a URL is never accepted.
const URL_KEY_PARAMS = ['api_key', 'apikey', 'key', 'token', 'access_token'];

const BEARER_KEY = /^Bearer\s+b4m_\w+$/i;

/** Refusal message for a request whose credential is not a Bearer API key, else null. Runs before any auth. */
export function screenCredential(req: {
  headers: IncomingHttpHeaders;
  query?: Record<string, unknown>;
}): string | null {
  if (URL_KEY_PARAMS.some(name => req.query?.[name] !== undefined)) return CREDENTIAL_MESSAGES.inUrl;
  if (req.headers['x-api-key'] !== undefined) return CREDENTIAL_MESSAGES.xApiKey;
  const authorization = req.headers.authorization;
  if (!authorization) return CREDENTIAL_MESSAGES.missing;
  return BEARER_KEY.test(authorization.trim()) ? null : CREDENTIAL_MESSAGES.notMcpKey;
}

interface KeyInfo {
  explicitScopeOnly?: boolean;
  oauthExchangeClientId?: string;
  organizationId?: string;
  billingOwnerType?: string;
}

/**
 * Refusal message for an authenticated key that is not a personal MCP key, else null. Mint already refuses an
 * org-owned or exchange MCP key; this holds the line if one ever exists.
 */
export function screenKey(info: KeyInfo | undefined): string | null {
  const personal = !info?.billingOwnerType || info.billingOwnerType === CreditHolderType.User;
  return info?.explicitScopeOnly && personal && !info.oauthExchangeClientId && !info.organizationId
    ? null
    : CREDENTIAL_MESSAGES.notMcpKey;
}

/**
 * The message the route answers a 401 from its auth chain with, keyed by the validation reason. The credential has
 * already passed screenCredential, so a 401 without a reason (e.g. the owner is banned) is about the key's account,
 * not its kind.
 */
export function chainRefusalMessage(reason: string | undefined): string {
  if (reason === 'expired') return CREDENTIAL_MESSAGES.expired;
  return reason ? CREDENTIAL_MESSAGES.invalid : CREDENTIAL_MESSAGES.refused;
}
