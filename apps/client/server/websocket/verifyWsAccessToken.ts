import { User, authSessionRepository } from '@bike4mind/database';
import { isAuthSessionActive } from '@bike4mind/common';
import { secretRotationRepository } from '@bike4mind/database/infra';
import { isTokenTypeAcceptable, isTokenVersionCurrent } from '@bike4mind/services';
import { isRotatedSecretWithinGraceWindow } from '@bike4mind/server-utils/auth/secretRotationGrace';
import { decryptAtRest } from '@bike4mind/utils/security';
import { authTokenGenerator } from '@server/auth/tokenGenerator';
import { resolveRoleAdminPermissions } from '@bike4mind/server-utils/auth/adminRoles';
import { assertAccountStateUsable } from '@bike4mind/server-utils/auth/assertAccountStateUsable';
import { assertNoPendingDeletion } from '@bike4mind/server-utils/auth/deletionPendingGate';
import { isMfaEnrollmentOwed, MFA_ENROLLMENT_REQUIRED_MESSAGE } from '@bike4mind/server-utils/auth/mfaEnforcement';
import { ForbiddenError, NotFoundError, UnauthorizedError } from '@bike4mind/server-utils/utils/errors';
import jwt from 'jsonwebtoken';

/**
 * Rotation-aware access-token verification for the data subscribe/unsubscribe WS actions.
 *
 * Applies eight gates: signature (with the rotation grace window), the `typ` claim, the OAuth `kind`
 * refusal, the `mfaPending` refusal, the tokenVersion kill switch, AuthSession liveness for a token
 * carrying a sid, assertAccountStateUsable, and the MFA enrollment gate (isMfaEnrollmentOwed, shared
 * with auth.ts and cli/auth.ts). Signature, `typ`, tokenVersion, session liveness and account state
 * match the REST strategy (auth/verifyJwtPayload.ts), the CLI verifier (cli/auth.ts verifyJwtToken)
 * and connect.ts. The `kind` and `mfaPending` refusals
 * match the CLI verifier and connect.ts; REST instead surfaces both on the user for oauthRouteGate
 * and the mfaPending block in auth.ts. MUST stay in sync with those paths so a credential refused
 * there cannot ride the socket instead.
 *
 * Unsubscribe shares this verifier, so a blocked account cannot unsubscribe either; disconnect.ts
 * removes its subscribers when the socket closes.
 */
export async function verifyWsAccessToken(accessToken: string | undefined) {
  return (await verifyWsAccessTokenClaims(accessToken)).user;
}

/**
 * verifyWsAccessToken plus the user's role-held admin permissions, for the one WS action that
 * builds an ability from the user (dataSubscribeRequest). Reauth and unsubscribe stay on the
 * plain verifier so a role lookup failure cannot fail them.
 */
export async function verifyWsSubscriberToken(accessToken: string | undefined) {
  const user = await verifyWsAccessToken(accessToken);
  await resolveRoleAdminPermissions(user);
  return user;
}

/**
 * verifyWsAccessToken plus the claims a Connection row records: the session id, the verified
 * tokenVersion and the token's expiry. Used by reauth_connection to re-stamp a live socket; it
 * carries the AuthSession liveness check reauth_connection relies on rather than running its own.
 */
export async function verifyWsAccessTokenClaims(accessToken: string | undefined) {
  const secretRotation = await secretRotationRepository.findByKeyNameWithSecret('JWT_SECRET');
  let previousSecret = undefined;
  // Accept the previous key only within the shared rotation grace window. `previousKey`
  // is stored encrypted at rest (encryptAtRest); decrypt before
  // verifying. Legacy plaintext rows pass through unchanged.
  if (isRotatedSecretWithinGraceWindow(secretRotation?.rotatedAt) && secretRotation?.previousKey) {
    previousSecret = decryptAtRest(secretRotation.previousKey) || undefined;
  }
  const decoded = authTokenGenerator.verifyToken(accessToken!, previousSecret) as jwt.JwtPayload;

  // Missing typ = legacy pre-claim token, accepted (self-expiring grace). See the helper.
  if (!isTokenTypeAcceptable(decoded.typ, 'access')) {
    throw new UnauthorizedError('Invalid token type');
  }

  // A relying-party OAuth access token is scope/audience-bound to OAuth-reachable REST routes
  // (see oauthRouteGate); it is NOT a session credential for the realtime socket. Default-deny it
  // here - the route gate does not cover this surface, so without this check the token would ride
  // the socket as a full session.
  if ((decoded as { kind?: string }).kind === 'oauth') {
    throw new UnauthorizedError('OAuth access tokens are not accepted on the realtime socket');
  }
  if (decoded.mfaPending) {
    throw new UnauthorizedError('MFA verification required');
  }
  if (decoded.impersonatedBy) {
    throw new ForbiddenError('Impersonated sessions cannot use realtime credentials.');
  }

  const [user, session] = await Promise.all([
    User.findById(decoded.id),
    decoded.sid ? authSessionRepository.findBySid(decoded.sid) : null,
  ]);
  if (!user) throw new NotFoundError('User not found');

  // Legacy tokens carry no version and normalize to 0, so they stay valid until a revoke
  // bumps the user's version.
  if (!isTokenVersionCurrent(decoded.tokenVersion, user.tokenVersion)) {
    throw new UnauthorizedError('Session expired');
  }
  // A token carrying a sid is only as live as its AuthSession (logout, per-device sign-out).
  if (decoded.sid && (!session || session.userId !== user.id || !isAuthSessionActive(session))) {
    throw new UnauthorizedError('Session expired');
  }
  assertAccountStateUsable(user);
  assertNoPendingDeletion(user);
  // enforceMFA binds sessions minted before it applied, as on REST (auth.ts). Forbidden, not
  // Unauthorized: the credential is valid, so a client must re-enroll rather than refresh.
  if (await isMfaEnrollmentOwed(user, { impersonatedBy: decoded.impersonatedBy })) {
    throw new ForbiddenError(MFA_ENROLLMENT_REQUIRED_MESSAGE);
  }

  return {
    user,
    sid: typeof decoded.sid === 'string' ? decoded.sid : undefined,
    tokenVersion: typeof decoded.tokenVersion === 'number' ? decoded.tokenVersion : 0,
    expiresAt: typeof decoded.exp === 'number' ? new Date(decoded.exp * 1000) : undefined,
  };
}
