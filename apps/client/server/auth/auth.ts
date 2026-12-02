import passport from 'passport';
import { ACCOUNT_DELETION_PENDING_CODE, type IUserDocument } from '@bike4mind/common';
import ability from '@bike4mind/server-utils/auth/ability';
import { User } from '@bike4mind/database/models/auth/UserModel';

import { Request, RequestHandler, Response } from 'express';
import { ExtractJwt, Strategy as JwtStrategy } from 'passport-jwt';
import nc from 'next-connect';
import { Logger } from '@bike4mind/observability';
import { requestLogUrl } from '../middlewares/requestLogUrl';
import { jwtSecretOrKeyProvider } from './jwtSecretOrKeyProvider';
import { verifyJwtPayload } from './verifyJwtPayload';
import { isMfaEnrollmentOwed, MFA_ENROLLMENT_REQUIRED_MESSAGE } from '@bike4mind/server-utils/auth/mfaEnforcement';
import { isPolicyConsentRequired, type ConsentGateUser } from '@bike4mind/server-utils/auth/consentGate';
import {
  ACCOUNT_DELETION_PENDING_MESSAGE,
  isBlockedByPendingDeletion,
  type DeletionGateUser,
} from '@bike4mind/server-utils/auth/deletionPendingGate';

// Every API route loads this file, so it registers only the JWT strategy. The sign-in providers
// (Google, GitHub, Apple, SAML) live in passportProviders.ts, imported by the auth routes alone.
passport.use(
  new JwtStrategy(
    {
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      secretOrKeyProvider: jwtSecretOrKeyProvider,
    },
    verifyJwtPayload
  )
);

// The only routes an mfaPending (pre-second-factor) token may reach. Exact pathnames: a prefix
// would also admit siblings such as the passkey/[id] DELETE route.
const MFA_PENDING_ALLOWED_PATHS = new Set([
  '/api/auth/mfa/setup',
  '/api/auth/mfa/verify-setup',
  '/api/auth/mfa/verify',
  '/api/auth/mfa/cancel-setup',
  '/api/auth/mfa/enrollment-abandoned', // funnel telemetry; records nothing outside forced enrollment
  '/api/auth/mfa/status', // MFAEnforcementWrapper reads the user's MFA status
  '/api/auth/mfa/passkey/authenticate-options',
  '/api/auth/mfa/passkey/authenticate',
  // Enrolling a passkey as the first factor; both routes refuse a pending token whose user
  // already has a factor, so these cannot add a passkey ahead of the challenge.
  '/api/auth/mfa/passkey/register-options',
  '/api/auth/mfa/passkey/register',
  '/api/logout', // lets an mfaPending user abandon and revoke
  '/api/identify', // read-only whoami
  '/api/settings/fetch', // MFAEnforcementWrapper reads enforceMFA
]);

// What a full session that owes MFA enrollment (isMfaEnrollmentOwed) may still reach: the
// mfaPending set, the step-up routes setup demands of a session that is not a fresh sign-in, and
// the consent recording endpoint (the consent gate runs first and admits only its own allowlist,
// so without it a user owing both could satisfy neither).
const MFA_ENROLLMENT_ALLOWED_PATHS = new Set([
  ...MFA_PENDING_ALLOWED_PATHS,
  '/api/auth/step-up',
  '/api/auth/step-up/options',
  '/api/auth/step-up/email/send',
  '/api/user/accept-policies',
]);

function isMfaEnrollmentAllowedRoute(req: Request, userId: string): boolean {
  const path = req.url.split('?')[0];
  if (MFA_ENROLLMENT_ALLOWED_PATHS.has(path)) return true;
  // A deletion-pending account owing enrollment must still be able to cancel the deletion.
  if (req.method === 'DELETE' && path === '/api/account/deletion') return true;
  // auth/success bootstraps the current user from its own profile after a sign-in.
  return req.method === 'GET' && path === `/api/users/${userId}`;
}

/**
 * enforceMFA or a team MFA policy, for sessions minted before it applied: the sign-in gate
 * (resolveSecondFactor) only binds new sign-ins, so an existing session, and every access token
 * its refresh chain mints, is confined here to the enrollment routes until the user enrolls.
 * 403, not 401, so the client does not run its token-refresh cascade; MFAEnforcementWrapper
 * renders the enrollment flow. API keys are exempt (they are not a sign-in). A failed settings
 * or policy read fails closed (next(err)).
 */
async function mfaEnrollmentGate(req: Request, res: Response, next: (err?: unknown) => void): Promise<void> {
  const user = req.user as (IUserDocument & { impersonatedBy?: string }) | undefined;
  if (!user || req.apiKeyInfo || isMfaEnrollmentAllowedRoute(req, user.id)) {
    return next();
  }
  try {
    if (!(await isMfaEnrollmentOwed(user, { impersonatedBy: user.impersonatedBy }))) return next();
  } catch (err) {
    return next(err);
  }
  req.logger?.info(`[AUTH] Blocked ${requestLogUrl(req.url)} for user ${user.id}: MFA enrollment required.`);
  res.status(403).json({
    error: MFA_ENROLLMENT_REQUIRED_MESSAGE,
    error_description: 'Multi-factor authentication is required. Set it up to continue.',
    mfaEnrollmentRequired: true,
    request_id: req.requestId,
  });
}

const handler = nc<Request, Response>();

export const auth = handler
  .use((req, res, next) => {
    // Skip JWT authentication if user is already authenticated (e.g., via API key)
    if (req.user) {
      return next();
    }

    // Custom callback ensures 401 responses are JSON (not plain text "Unauthorized")
    // so that API consumers (OAuth clients, SPAs) can reliably parse error responses.
    // The body is the shared ApiErrorSchema envelope (CONVENTIONS.md section 1); written
    // directly rather than thrown so every expired-token call does not log a warn.
    passport.authenticate('jwt', { session: false }, (err: Error | null, user: Express.User | false) => {
      if (err) return next(err);
      if (!user) {
        return res.status(401).json({ error: 'Authentication required', request_id: req.requestId });
      }
      req.user = user;
      next();
    })(req, res, next);
  })
  .use((req, res, next) => {
    // Block access if mfaPending is true and not an allowed endpoint
    if (req.user && (req.user as any).mfaPending) {
      if (!MFA_PENDING_ALLOWED_PATHS.has(req.url.split('?')[0])) {
        req.logger?.info(
          `[AUTH] Blocked request to ${requestLogUrl(req.url)} for user ${req.user.id} due to mfaPending.`
        );
        return res.status(401).json({
          error: 'MFA setup or verification required.',
          mfaPending: true,
        });
      }
    }

    // Abuse gate: block any account that has NOT recorded a versioned AUP/ToS
    // acceptance from authenticated API surface. THIS is the real enforcement for the OAuth/SAML/
    // Okta find-or-create paths (which auto-create an account on first login and never hit the
    // /register form) - the checkbox and the client route guard are both bypassable by a
    // bearer-token curl. Fail-closed: keyed on the ABSENCE of aupAcceptedVersion, so any future
    // creation path that forgets to stamp it is trapped here (safe) rather than let through.
    // System/service accounts are skipped; existing human accounts are backfilled with a sentinel
    // version by the grandfather migration, so they pass. Decision logic lives in consentGate.ts.
    //
    // Returns 403 (not 401): the request IS authenticated, just forbidden until acceptance. 401
    // would trigger the client's token-refresh cascade in ApiContext; 403 is ignored by it, and
    // browser users are routed to /accept-policies by the router beforeLoad guard before any
    // background query hits this.
    //
    // An mfaPending token is exempt: the allowlist above already confines it to the MFA routes,
    // and a new SSO account that must enroll before its first session could otherwise neither
    // enroll (403 here) nor accept the policies (401 above). Consent is enforced on the full
    // session that enrollment mints.
    if (
      !(req.user as { mfaPending?: boolean } | undefined)?.mfaPending &&
      isPolicyConsentRequired(req.user as ConsentGateUser | undefined, req.url, req.method)
    ) {
      req.logger?.info(
        `[AUTH] Blocked ${requestLogUrl(req.url)} for user ${req.user!.id} - AUP/ToS acceptance required.`
      );
      return res.status(403).json({
        error: 'Policy acceptance required.',
        // Included so any client that surfaces error_description (e.g. the device-activation page)
        // shows an accurate message instead of a misleading fallback. See issue #369.
        error_description: 'Accept the Terms of Service and Acceptable Use Policy to continue.',
        policyAcceptanceRequired: true,
      });
    }

    // A deletion-pending account is confined to the cancel screen until it cancels or is purged.
    // 403, not 401, for the same reason as the consent gate above.
    const deletionUser = req.user as (DeletionGateUser & { mfaPending?: boolean }) | undefined;
    if (!deletionUser?.mfaPending && isBlockedByPendingDeletion(deletionUser, req.url, req.method)) {
      return res.status(403).json({
        error: ACCOUNT_DELETION_PENDING_MESSAGE,
        code: ACCOUNT_DELETION_PENDING_CODE,
        scheduledFor: deletionUser!.deletion!.scheduledFor,
        request_id: req.requestId,
      });
    }

    next();
  })
  .use(mfaEnrollmentGate)
  .use((req, res, next) => {
    req.logger ??= new Logger();
    req.logger.updateMetadata({ userId: req.user?.id });

    // Attach the CASL ability to the request, if not already set
    if (!req.ability) {
      req.ability = ability(req.user);
    }

    next();
  });

// Note: Okta authentication is now handled by openid-client in oktaOidcClient.ts
// The setupOktaStrategy function has been removed in favor of proper OIDC/PKCE support

passport.serializeUser((user, done) => {
  Logger.log('auth.ts passport.serializeUser', { userId: user.id });
  done(null, user.id);
});

passport.deserializeUser(async (id: string, done) => {
  return User.findById(id)
    .then(user => done(null, user))
    .catch(err => done(err));
});

export const authMiddleware: RequestHandler[] = [passport.initialize()];

export default passport;
