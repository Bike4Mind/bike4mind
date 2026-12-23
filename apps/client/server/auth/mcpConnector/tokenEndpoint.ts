/**
 * The MCP connector branch of POST /api/oauth/token (pages/api/oauth/token.ts). A connector gets only opaque,
 * resource-bound tokens from here: never a session, a JWT or an id_token. Both grant types require the RFC 8707
 * `resource` to name the MCP endpoint exactly (a refresh may omit it, since the family is already bound).
 */
import type { Request, Response } from 'express';
import { MCP_CONNECTOR_ACCESS_TOKEN_TTL_SECONDS } from '@bike4mind/common';
import { randomBytes } from 'crypto';
import { authSessionService } from '@bike4mind/services';
import {
  oauthAuthorizationCodeRepository,
  oauthClientRepository,
  oauthGrantRepository,
  oauthRefreshTokenRepository,
  userRepository,
} from '@bike4mind/database';
import { assertAccountStateUsable } from '@bike4mind/server-utils/auth/assertAccountStateUsable';
import { verifyPkce } from '@server/auth/oauthServer';
import { grantCovers } from '@server/auth/oauthConsent';
import { redeemRefreshFamily } from '@server/auth/oauthRefreshRedeem';
import { refreshFamilyExpiresAt } from '@server/auth/oauthRefreshToken';
import { requireNonSystemUser } from '@server/auth/requireNonSystemUser';
import { newConnectorAccessToken } from './accessToken';
import { mcpResourceUrl } from './resource';

type LogError = (error: string, status: number) => void;

const invalidTarget = {
  error: 'invalid_target',
  error_description: 'resource must name the MCP endpoint',
};

const invalidCode = { error: 'invalid_grant', error_description: 'Invalid or expired authorization code' };

/** Starts a connector family bound to the MCP resource; returns its first access and refresh tokens. */
export async function mintConnectorTokens(params: {
  userId: string;
  clientId: string;
  scopes: string[];
  tokenVersion: number;
}): Promise<{ accessToken: string; refreshToken: string }> {
  // base64url has no '.', so the `<familyId>.<secret>` split stays unambiguous.
  const familyId = randomBytes(16).toString('base64url');
  const refreshSecret = authSessionService.generateRefreshSecret();
  const now = new Date();
  const access = newConnectorAccessToken(familyId, now);
  await oauthRefreshTokenRepository.create({
    ...params,
    familyId,
    tokenHash: authSessionService.hashRefreshSecret(refreshSecret),
    expiresAt: refreshFamilyExpiresAt(now, now),
    resource: mcpResourceUrl(),
    accessTokenHash: access.stored.hash,
    accessExpiresAt: access.stored.expiresAt,
  });
  return { accessToken: access.token, refreshToken: authSessionService.buildRefreshToken(familyId, refreshSecret) };
}

function sendTokens(res: Response, tokens: { accessToken: string; refreshToken: string }, scopes: string[]) {
  res.setHeader('Cache-Control', 'no-store');
  return res.json({
    access_token: tokens.accessToken,
    refresh_token: tokens.refreshToken,
    token_type: 'Bearer',
    expires_in: MCP_CONNECTOR_ACCESS_TOKEN_TTL_SECONDS,
    scope: scopes.join(' '),
  });
}

export async function exchangeConnectorCode(
  res: Response,
  params: { code: string; redirect_uri: string; client_id: string; code_verifier?: string; resource?: string },
  logError: LogError
) {
  const { code, redirect_uri, client_id, code_verifier, resource } = params;
  if (resource !== mcpResourceUrl()) {
    logError('invalid_target', 400);
    return res.status(400).json(invalidTarget);
  }

  // Read without consuming, so a failed check below leaves the code for a corrected retry (as in token.ts).
  const authCode = await oauthAuthorizationCodeRepository.findValidCode(code);
  if (
    !authCode ||
    authCode.clientId !== client_id ||
    authCode.redirectUri !== redirect_uri ||
    authCode.resource !== resource
  ) {
    logError('invalid_grant', 400);
    return res.status(400).json(invalidCode);
  }
  // A connector is a public client: PKCE is mandatory, with no secret to fall back on.
  if (!authCode.codeChallenge || !code_verifier || !verifyPkce(code_verifier, authCode.codeChallenge)) {
    logError('invalid_grant', 400);
    return res
      .status(400)
      .json({ error: 'invalid_grant', error_description: 'code_verifier does not match code_challenge' });
  }

  // An unused dynamic registration is deleted when its TTL passes, which would orphan these tokens. Clearing the expiry
  // before the code is spent means a failed write fails the exchange with the code still usable. A row the TTL reaped
  // after the client lookup matches nothing and is not detected here. A no-op for any other client.
  await oauthClientRepository.markRegistrationUsed(client_id);

  const consumed = await oauthAuthorizationCodeRepository.consumeValidCode(code);
  if (!consumed) {
    logError('invalid_grant', 400);
    return res.status(400).json(invalidCode);
  }

  const user = await userRepository.findById(authCode.userId);
  try {
    if (!user) throw new Error('user not found');
    requireNonSystemUser(user);
    assertAccountStateUsable(user);
  } catch {
    logError('invalid_grant', 400);
    return res.status(400).json(invalidCode);
  }

  const grant = await oauthGrantRepository.findGrant(user.id, client_id);
  if (!grant || !grantCovers(grant.scopes, authCode.scopes)) {
    logError('access_denied', 400);
    return res.status(400).json({ error: 'access_denied', error_description: 'User consent required' });
  }

  const tokens = await mintConnectorTokens({
    userId: user.id,
    clientId: client_id,
    scopes: authCode.scopes,
    tokenVersion: user.tokenVersion ?? 0,
  });
  return sendTokens(res, tokens, authCode.scopes);
}

export async function refreshConnectorToken(
  req: Request,
  res: Response,
  params: { refresh_token: string; client_id: string; scope?: string; resource?: string },
  logError: LogError
) {
  const { refresh_token, client_id, scope, resource } = params;
  if (resource !== undefined && resource !== mcpResourceUrl()) {
    logError('invalid_target', 400);
    return res.status(400).json(invalidTarget);
  }

  const presented = authSessionService.parseRefreshToken(refresh_token);
  if (!presented) {
    logError('invalid_grant', 400);
    return res.status(400).json({ error: 'invalid_grant', error_description: 'Invalid refresh token' });
  }
  const access = newConnectorAccessToken(presented.sid);
  const redeemed = await redeemRefreshFamily(req, {
    refreshToken: refresh_token,
    clientId: client_id,
    scope,
    allowNarrowing: false,
    resource: mcpResourceUrl(),
    nextAccess: access.stored,
  });
  if (!redeemed.ok) {
    logError(redeemed.body.error, redeemed.status);
    return res.status(redeemed.status).json(redeemed.body);
  }
  return sendTokens(res, { accessToken: access.token, refreshToken: redeemed.refreshToken }, redeemed.scopes);
}
