import { MCP_PROTECTED_RESOURCE_METADATA_PATH, MCP_RESOURCE_PATH, requireEnv } from '@bike4mind/common';

/** The authorization server's issuer, which is also the origin the MCP endpoint is served on. */
export const oauthIssuer = (): string => requireEnv('APP_URL', process.env.APP_URL);

/** The one RFC 8707 resource a connector may ask for; matched exactly, never normalized. */
export const mcpResourceUrl = (): string => `${oauthIssuer()}${MCP_RESOURCE_PATH}`;

export const mcpProtectedResourceMetadataUrl = (): string => `${oauthIssuer()}${MCP_PROTECTED_RESOURCE_METADATA_PATH}`;

/**
 * The challenge a 401 from the MCP endpoint carries, pointing the client at the RFC 9728 metadata. Built while the
 * status line is written, so it never throws: with no APP_URL it is the bare scheme.
 */
export const mcpAuthChallenge = (): string =>
  process.env.APP_URL ? `Bearer resource_metadata="${mcpProtectedResourceMetadataUrl()}"` : 'Bearer';

/**
 * The host a metadata-document client_id lives on, which the consent screen and Connected apps show ahead of the
 * name the client gives itself. Null for a registered client whose id is not a URL.
 */
export const connectorClientHost = (clientId: string): string | null => {
  try {
    return new URL(clientId).host || null;
  } catch {
    return null;
  }
};

/**
 * Where a registered connector's code goes, for the consent screen: a dynamic registration names itself, so this is
 * what the user can check. `scheme://authority` for a custom scheme (cursor://, vscode://), the host otherwise, without
 * a loopback port, which changes per sign-in.
 */
export const redirectUriHost = (redirectUri: string): string | null => {
  try {
    const url = new URL(redirectUri);
    if (url.protocol === 'https:') return url.host || null;
    if (url.protocol === 'http:') return url.hostname || null;
    return url.host ? `${url.protocol}//${url.host}` : null;
  } catch {
    return null;
  }
};

/**
 * The challenge a 403 from the MCP endpoint carries when a connector's grant lacks a tool's scope. `scopes` is the
 * full set to ask for, so the client's step-up authorization requests everything it needs at once.
 */
export const mcpInsufficientScopeChallenge = (scopes: readonly string[]): string => {
  const metadata = process.env.APP_URL ? `, resource_metadata="${mcpProtectedResourceMetadataUrl()}"` : '';
  return `Bearer error="insufficient_scope", scope="${scopes.join(' ')}"${metadata}`;
};
