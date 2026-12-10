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
