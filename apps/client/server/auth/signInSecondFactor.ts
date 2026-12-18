import type { Request } from 'express';
import jwt from 'jsonwebtoken';
import {
  AuthEvents,
  MfaEnrollmentEvents,
  isMfaForcedForUser,
  type AuthSessionCreatedVia,
  type AuthStrategy,
  type IUserDocument,
} from '@bike4mind/common';
import { passkeyCredentialRepository } from '@bike4mind/database/models/auth/PasskeyCredentialModel';
import type { ITrustedDeviceDocument } from '@bike4mind/database/models/auth/TrustedDeviceModel';
import { userHasMFAConfigured } from '@bike4mind/auth/mfaService/utils';
import { readEnforceMfa } from '@bike4mind/server-utils/auth/mfaEnforcement';
import { consumeTrustedDevice, trustedDevicesAllowed } from '@server/auth/trustedDevice';
import { Config } from '@bike4mind/server-utils/utils/config';
import { logAuthAudit } from '@server/utils/authAudit';
import { logEvent } from '@bike4mind/server-utils/utils/analyticsLog';
import { getClientIp } from '@bike4mind/server-utils/utils/ip';
import { recordMfaEnrollmentEvent } from '@server/auth/mfaEnrollmentFunnel';
import { requiresOrganizationMfaEnrollment } from './organizationMfa';

// Re-exported so existing importers (mfa/status, mfa/disable) keep one import site.
export { readEnforceMfa };

const MFA_PENDING_TOKEN_TTL = '10m';

/**
 * Where a sign-in that owes a second factor started. Carried in the mfaPending token (and
 * surfaced as `req.user.mfaSignIn` by verifyJwtPayload) so the route that finally mints the
 * session - completeMfaLogin or verify-setup - audits the login and attributes the session.
 */
export type SignInOrigin = { strategy: AuthStrategy | 'local' | 'otc'; createdVia: AuthSessionCreatedVia };

/**
 * What a sign-in still owes after its first factor:
 * - `satisfied`: mint the full session now. `trustedDevice` is set when a remembered device
 *   skipped the challenge, for the audit trail (logSignInSuccess).
 * - `challenge`: the user has a second factor enrolled and must present it.
 * - `enroll`: the admin enforces MFA and the user has none, so they must set one up first.
 * The last two carry an mfaPending access token that only the MFA routes accept
 * (the allowlist in server/auth/auth.ts); the full session is minted by completeMfaLogin
 * or verify-setup once the factor is proven.
 */
export type SecondFactorOutcome =
  | { kind: 'satisfied'; trustedDevice: ITrustedDeviceDocument | null }
  | { kind: 'challenge'; mfaToken: string; passkeyAvailable: boolean }
  | { kind: 'enroll'; mfaToken: string };

/**
 * Decides the second factor for a sign-in whose first factor the caller has already verified.
 * Enterprise IdPs retain their own MFA behavior unless an org requires local enrollment.
 *
 * `honourTrustedDevice: false` makes a remembered device irrelevant (emergency login).
 * A trusted device only ever skips the challenge; it never stands in for enrollment.
 */
export async function resolveSecondFactor(
  req: Pick<Request, 'headers'>,
  user: IUserDocument,
  {
    origin,
    honourTrustedDevice = true,
    enterpriseIdp = false,
  }: { origin: SignInOrigin; honourTrustedDevice?: boolean; enterpriseIdp?: boolean }
): Promise<SecondFactorOutcome> {
  if (userHasMFAConfigured(user)) {
    if (enterpriseIdp) return { kind: 'satisfied', trustedDevice: null };
    const trustedDevice =
      honourTrustedDevice && (await trustedDevicesAllowed()) ? await consumeTrustedDevice(req, user.id) : null;
    if (trustedDevice) return { kind: 'satisfied', trustedDevice };
    const passkeyAvailable = (await passkeyCredentialRepository.countByUser(user.id)) > 0;
    return { kind: 'challenge', mfaToken: signMfaPendingToken(user, origin), passkeyAvailable };
  }

  const enforced = !enterpriseIdp && (isMfaForcedForUser(user) || (await readEnforceMfa()));
  if (enforced || (await requiresOrganizationMfaEnrollment(user))) {
    await recordMfaEnrollmentEvent(user.id, MfaEnrollmentEvents.REQUIRED, {
      surface: 'signin',
      source: origin.createdVia,
      strategy: origin.strategy,
    });
    return { kind: 'enroll', mfaToken: signMfaPendingToken(user, origin) };
  }
  return { kind: 'satisfied', trustedDevice: null };
}

/** The `login_success` audit for a sign-in that minted a full session, plus `trusted_device_used`. */
export async function logSignInSuccess(
  // any: same reason as logAuthAudit - route handlers narrow the Request generics differently.
  req: Request<any, any, any, any, any>,
  {
    userId,
    strategy,
    trustedDevice,
  }: { userId: string; strategy: string; trustedDevice: ITrustedDeviceDocument | null }
): Promise<void> {
  await logAuthAudit(req, {
    userId,
    event: 'login_success',
    strategy,
    metadata: trustedDevice ? { trustedDeviceId: trustedDevice.id } : undefined,
  });
  if (!trustedDevice) return;
  await logAuthAudit(req, {
    userId,
    event: 'trusted_device_used',
    strategy,
    metadata: {
      deviceId: trustedDevice.id,
      label: trustedDevice.label,
      expiresAt: trustedDevice.expiresAt.toISOString(),
    },
  });
}

// Access token only, never a refresh token. Core's verifyRefreshToken also rejects an
// mfaPending token, so this is defence in depth: a pending refresh token must never exist.
function signMfaPendingToken(user: Pick<IUserDocument, 'id' | 'tokenVersion'>, origin: SignInOrigin): string {
  return jwt.sign(
    {
      id: user.id,
      mfaPending: true,
      tokenVersion: user.tokenVersion ?? 0,
      signInStrategy: origin.strategy,
      signInVia: origin.createdVia,
    },
    Config.JWT_SECRET,
    { algorithm: 'HS256', expiresIn: MFA_PENDING_TOKEN_TTL }
  );
}

/** The origin a pending sign-in carries, if the request is one (see verifyJwtPayload). */
export function readSignInOrigin(user: unknown): SignInOrigin | undefined {
  return (user as { mfaSignIn?: SignInOrigin } | undefined)?.mfaSignIn;
}

/**
 * The login records for a sign-in completed by its second factor, which the first-factor
 * route could not write because it minted no session. Best-effort, like the direct paths.
 */
export async function logSecondFactorSignIn(
  // any: same reason as logAuthAudit - route handlers narrow the Request generics differently.
  req: Request<any, any, any, any, any>,
  userId: string,
  origin: SignInOrigin
): Promise<void> {
  await logEvent({
    userId,
    type: AuthEvents.LOGIN,
    metadata: {
      strategy: origin.strategy,
      ip: getClientIp(req),
      userAgent: req.headers['user-agent'] || 'unknown',
    },
  }).catch(err => req.logger?.error('Second-factor sign-in analytics log failed', err));
  await logSignInSuccess(req, { userId, strategy: origin.strategy, trustedDevice: null });
}
