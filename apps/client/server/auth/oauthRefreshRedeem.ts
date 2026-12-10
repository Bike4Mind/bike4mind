import type { Request } from 'express';
import type { IUserDocument } from '@bike4mind/common';
import { isTokenVersionCurrent, authSessionService } from '@bike4mind/services';
import {
  oauthGrantRepository,
  oauthRefreshTokenRepository,
  userRepository,
  type ConnectorAccessToken,
  type IOAuthRefreshTokenDocument,
} from '@bike4mind/database';
import { assertAccountStateUsable } from '@bike4mind/server-utils/auth/assertAccountStateUsable';
import { grantCovers } from '@server/auth/oauthConsent';
import { refreshFamilyExpiresAt } from '@server/auth/oauthRefreshToken';
import { requireNonSystemUser } from '@server/auth/requireNonSystemUser';
import { logAuthAudit } from '@server/utils/authAudit';

/**
 * Redeems and rotates a refresh-token family at /api/oauth/token, for both relying parties and MCP connectors. The one
 * place the family rules live: reuse of a superseded secret, or two concurrent rotations, revokes the whole family
 * (RFC 9700 2.2.2), and every precondition is checked before the rotate so a refused request does not consume it.
 */
export type RefreshRedemption =
  | { ok: true; family: IOAuthRefreshTokenDocument; user: IUserDocument; scopes: string[]; refreshToken: string }
  | { ok: false; status: number; body: { error: string; error_description?: string } };

const invalidGrant = {
  ok: false,
  status: 400,
  body: { error: 'invalid_grant', error_description: 'Invalid refresh token' },
} as const;

export async function redeemRefreshFamily(
  req: Request,
  params: {
    refreshToken: string;
    clientId: string;
    /** RFC 6749 6: may narrow (never widen) the family's scopes for this response only. */
    scope?: string;
    /**
     * False for a connector, whose stored access token always carries the family's scopes: a `scope` must then name
     * exactly those, so the response never claims a narrower token than the one issued.
     */
    allowNarrowing?: boolean;
    /** The resource the family must be bound to: null for a relying party, the MCP URL for a connector. */
    resource: string | null;
    /** A connector's next access token, stored by the same compare-and-swap that rotates the refresh secret. */
    nextAccess?: ConnectorAccessToken;
  }
): Promise<RefreshRedemption> {
  const { clientId } = params;
  const presented = authSessionService.parseRefreshToken(params.refreshToken);
  const family = presented ? await oauthRefreshTokenRepository.findByFamilyId(presented.sid) : null;
  // A wrong client_id or resource is rejected WITHOUT revoking, so another client cannot kill this family.
  if (
    !presented ||
    !family ||
    family.revokedAt ||
    family.expiresAt <= new Date() ||
    family.clientId !== clientId ||
    (family.resource ?? null) !== params.resource
  ) {
    return invalidGrant;
  }

  const revokeForReuse = async (concurrent: boolean) => {
    await oauthRefreshTokenRepository.revokeFamily(family.familyId);
    await logAuthAudit(req, {
      userId: family.userId,
      event: 'oauth_refresh_reuse_revoked',
      metadata: { clientId, familyId: family.familyId, ...(concurrent ? { concurrent: true } : {}) },
    });
  };

  // A superseded secret on a live family means the chain leaked or was replayed, so the whole family dies, including
  // the holder of the newest token.
  const presentedHash = authSessionService.hashRefreshSecret(presented.secret);
  if (presentedHash !== family.tokenHash) {
    await revokeForReuse(false);
    return invalidGrant;
  }

  const user = await userRepository.findById(family.userId);
  if (!user || !isTokenVersionCurrent(family.tokenVersion, user.tokenVersion)) return invalidGrant;
  try {
    requireNonSystemUser(user);
    assertAccountStateUsable(user);
  } catch {
    return invalidGrant;
  }
  const grant = await oauthGrantRepository.findGrant(user.id, clientId);
  if (!grant || !grantCovers(grant.scopes, family.scopes)) return invalidGrant;

  const scopes = params.scope ? params.scope.split(' ').filter(Boolean) : family.scopes;
  const narrowed = !family.scopes.every(s => scopes.includes(s));
  if (!scopes.every(s => family.scopes.includes(s)) || (params.allowNarrowing === false && narrowed)) {
    return {
      ok: false,
      status: 400,
      body: { error: 'invalid_scope', error_description: 'scope exceeds the original grant' },
    };
  }

  const nextSecret = authSessionService.generateRefreshSecret();
  const rotated = await oauthRefreshTokenRepository.rotate(family.familyId, {
    expectedHash: presentedHash,
    nextHash: authSessionService.hashRefreshSecret(nextSecret),
    newExpiresAt: refreshFamilyExpiresAt(family.createdAt),
    ...(params.nextAccess ? { nextAccess: params.nextAccess } : {}),
  });
  if (!rotated) {
    // A concurrent request rotated first: the same token was used twice, which is reuse.
    await revokeForReuse(true);
    return invalidGrant;
  }

  return {
    ok: true,
    family,
    user,
    scopes,
    refreshToken: authSessionService.buildRefreshToken(family.familyId, nextSecret),
  };
}
