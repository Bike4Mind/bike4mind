/**
 * Opaque MCP connector access tokens. A connector's grant is an OAuth refresh-token family (OAuthRefreshTokenModel)
 * bound to the MCP resource; the family stores the sha256 of its one live access token, so the access token resolves
 * server-side to (user, client, scopes) and dies with the family. Format: `b4mc_<familyId>.<secret>`.
 *
 * Loaded by baseApi on every route (middlewares/connectorGrantAuth.ts), so it imports models by subpath only.
 * Minting lives with the token endpoint (tokenEndpoint.ts).
 */
import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import {
  MCP_CONNECTOR_ACCESS_TOKEN_TTL_SECONDS,
  MCP_CONNECTOR_TOKEN_PREFIX,
  type ApiKeyExposureCeiling,
  type IUserDocument,
} from '@bike4mind/common';
import { isTokenVersionCurrent } from '@bike4mind/auth/tokens';
import {
  oauthRefreshTokenRepository,
  type ConnectorAccessToken,
} from '@bike4mind/database/models/auth/OAuthRefreshTokenModel';
import { oauthGrantRepository } from '@bike4mind/database/models/auth/OAuthGrantModel';
import { userRepository } from '@bike4mind/database/models/auth/UserModel';
import { grantCovers } from '@server/auth/oauthConsent';
import { mcpResourceUrl } from './resource';

export const isConnectorAccessToken = (token: string): boolean => token.startsWith(MCP_CONNECTOR_TOKEN_PREFIX);

const sha256Hex = (value: string) => createHash('sha256').update(value).digest('hex');

/** A new access token for `familyId`, and what the family stores of it. */
export function newConnectorAccessToken(
  familyId: string,
  now = new Date()
): { token: string; stored: ConnectorAccessToken } {
  // base64url has no '.', so the `<familyId>.<secret>` split stays unambiguous.
  const secret = randomBytes(32).toString('base64url');
  return {
    token: `${MCP_CONNECTOR_TOKEN_PREFIX}${familyId}.${secret}`,
    stored: {
      hash: sha256Hex(secret),
      expiresAt: new Date(now.getTime() + MCP_CONNECTOR_ACCESS_TOKEN_TTL_SECONDS * 1000),
    },
  };
}

function parseConnectorAccessToken(token: string): { familyId: string; secret: string } | null {
  if (!isConnectorAccessToken(token)) return null;
  const parts = token.slice(MCP_CONNECTOR_TOKEN_PREFIX.length).split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  return { familyId: parts[0], secret: parts[1] };
}

/** What a live connector access token stands for. `grantId` keys the per-grant limits. */
export type ConnectorGrant = {
  user: IUserDocument;
  clientId: string;
  scopes: string[];
  familyId: string;
  grantId: string;
  grantCreatedAt?: Date;
  /** The ceiling the user picked at consent; a grant from before consent stored one is private. */
  exposureCeiling: ApiKeyExposureCeiling;
  /** Consent was given to a dynamically registered client off the redirect allowlist (register.ts). */
  clientUnverified: boolean;
};

export type ConnectorTokenRefusal = 'malformed' | 'unknown' | 'expired' | 'revoked';

export type ConnectorTokenResolution =
  { ok: true; grant: ConnectorGrant } | { ok: false; reason: ConnectorTokenRefusal };

const hashesEqual = (a: string, b: string) => {
  const left = Buffer.from(a, 'hex');
  const right = Buffer.from(b, 'hex');
  return left.length === right.length && left.length > 0 && timingSafeEqual(left, right);
};

/**
 * Resolves a presented connector access token. Checked on every request: the token's family is live, bound to the MCP
 * resource and holds this token unexpired; the user's tokenVersion has not moved since issue; and the user's grant
 * for the client is not revoked and still covers the family's scopes.
 */
export async function resolveConnectorAccessToken(token: string): Promise<ConnectorTokenResolution> {
  const parsed = parseConnectorAccessToken(token);
  if (!parsed) return { ok: false, reason: 'malformed' };

  const family = await oauthRefreshTokenRepository.findByFamilyId(parsed.familyId);
  if (
    !family ||
    family.resource !== mcpResourceUrl() ||
    !family.accessTokenHash ||
    !hashesEqual(sha256Hex(parsed.secret), family.accessTokenHash)
  ) {
    return { ok: false, reason: 'unknown' };
  }
  if (family.revokedAt) return { ok: false, reason: 'revoked' };
  const now = new Date();
  if (!family.accessExpiresAt || family.accessExpiresAt <= now || family.expiresAt <= now) {
    return { ok: false, reason: 'expired' };
  }

  const user = await userRepository.findById(family.userId);
  if (!user || !isTokenVersionCurrent(family.tokenVersion, user.tokenVersion)) return { ok: false, reason: 'revoked' };
  const grant = await oauthGrantRepository.findGrant(user.id, family.clientId);
  if (!grant || !grantCovers(grant.scopes, family.scopes)) return { ok: false, reason: 'revoked' };

  return {
    ok: true,
    grant: {
      user,
      clientId: family.clientId,
      scopes: family.scopes,
      familyId: family.familyId,
      grantId: grant.id,
      grantCreatedAt: grant.createdAt,
      exposureCeiling: grant.exposureCeiling ?? 'private',
      clientUnverified: grant.clientUnverified === true,
    },
  };
}
