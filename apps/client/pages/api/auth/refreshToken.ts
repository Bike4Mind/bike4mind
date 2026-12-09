import { issueSessionForRequest } from '@server/auth/issueSession';
import { resolveRoleAdminPermissions } from '@bike4mind/server-utils/auth/adminRoles';
import { isImpersonatorAuthorized } from '@bike4mind/server-utils/auth/impersonatorAccess';
import { User, userRepository } from '@bike4mind/database/models/auth/UserModel';
import { authSessionRepository } from '@bike4mind/database/models/auth/AuthSessionModel';
import { realtimeConnectionRepository } from '@bike4mind/database/models/social/realtimeConnectionRepository';
import { secretRotationRepository } from '@bike4mind/database/models/infra/security/SecretRotationModel';
import { UnauthorizedError } from '@bike4mind/server-utils/utils/errors';
import { isRotatedSecretWithinGraceWindow } from '@bike4mind/server-utils/auth/secretRotationGrace';
import { decryptAtRest } from '@bike4mind/utils/security';
import { requireNonSystemUser } from '@server/auth/requireNonSystemUser';
import { assertAccountStateUsable } from '@bike4mind/server-utils/auth/assertAccountStateUsable';
import { refuseBlockedRotatedSession, suspendedSessionRefusal } from '@server/auth/refreshAccountGate';
import { redactUserSecretsForSelf } from '@bike4mind/common';
import { baseApi } from '@server/middlewares/baseApi';
import { checkBlockedIP } from '@server/middlewares/checkBlockedIP';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import { authTokenGenerator } from '@server/auth/tokenGenerator';
import { buildSessionDevice } from '@server/auth/sessionDevice';
import { readRefreshCookie, readAdminReturnCookie, setRefreshCookie } from '@bike4mind/server-utils/auth/refreshCookie';
import { isTokenVersionCurrent } from '@bike4mind/auth/tokens';
import * as authSessionService from '@bike4mind/services/authSessionService';
import { logAuthAudit } from '@server/utils/authAudit';
import * as z from 'zod';
import { respond } from '@server/utils/respond';
import { selfSessionResponseSchema } from '@server/auth/selfSessionResponseSchema';

// Non-browser callers (CLI, OAuth flows) get the rotated token back in the body.
const refreshSessionResponseSchema = selfSessionResponseSchema.extend({ refreshToken: z.string().optional() });

const handler = baseApi({ auth: false })
  .use(checkBlockedIP())
  // Per-IP cap: parity with the CLI /api/oauth/refresh and OTC endpoints, which were already
  // guarded. A refresh JWT can't be brute-forced (HS256 signature), so this is abuse/DoS
  // hardening, not credential guessing. The window is per-minute and generous so shared-NAT
  // bursts (many users whose access token expires around the same time) don't trip it; a single
  // client refreshes at most once per cascade (guarded by refreshPromise in ApiContext).
  .use(rateLimit({ limit: 60, windowMs: 60 * 1000 }))
  .post(async (req, res) => {
    // Accept multiple field names: "token" (legacy B4M), "refreshToken" (camelCase), "refresh_token" (OAuth standard)
    const bodyToken = req.body.token || req.body.refreshToken || req.body.refresh_token;
    const token = bodyToken || readRefreshCookie(req);

    if (!token) throw new UnauthorizedError('Refresh token is required');

    // Transport selection. A browser presents the token in the HttpOnly cookie and gets the
    // rotated one back the same way - never in the JSON body, which page scripts can read.
    // Non-browser callers (CLI, OAuth flows) present it in the body and get it back in the body.
    // `cookie: true` is the one-shot migration hook: a browser whose refresh token is still in
    // localStorage from before this change sends it in the body ONCE with this flag, and is
    // moved onto the cookie without being logged out.
    const useCookie = !bodyToken || req.body.cookie === true;
    // `refreshToken: null` means this refresh did not advance the chain (a concurrent sibling did),
    // so the caller's existing token is still the live one. Emitting nothing is what keeps the
    // cookie jar on the single surviving token - see rotateSession's `coalesced` outcome.
    const sendSession = (payload: Record<string, unknown>, refreshToken: string | null) => {
      if (useCookie) {
        if (refreshToken) setRefreshCookie(res, refreshToken);
        return respond(res, refreshSessionResponseSchema, payload);
      }
      // Body transport: the chain already advanced, so a schema failure here loses the new refresh
      // token (cookie transport is safe, Set-Cookie is already on res). Keep these fields permissive.
      return respond(res, refreshSessionResponseSchema, refreshToken ? { ...payload, refreshToken } : payload);
    };

    const signAccessToken = (id: string, tokenVersion: number, extra?: Record<string, unknown>) =>
      authTokenGenerator.signAccessToken(id, tokenVersion, extra);

    // New session-store path: an opaque `<sid>.<secret>` refresh token is rotated against the
    // AuthSession store (rotation + grace window + reuse detection live in the service).
    if (authSessionService.isOpaqueRefreshToken(token)) {
      const rotated = await authSessionService
        .rotateSession(token, {
          db: {
            authSessions: authSessionRepository,
            users: userRepository,
            realtimeConnections: realtimeConnectionRepository,
          },
          signAccessToken,
          isImpersonatorAuthorized,
          // Involuntary session outcomes -> the forensic audit log. The service's event types are
          // valid UserAuthAuditEvent names by construction. The promise is RETURNED rather than
          // dropped so the service can await the write on the paths that throw immediately after
          // emitting; logAuthAudit swallows its own failures, so it can never reject or fail auth.
          audit: event =>
            logAuthAudit(req, {
              userId: event.userId,
              event: event.type,
              metadata: { ...event.metadata, sid: event.sid },
            }),
          logger: req.logger,
        })
        .catch(async error => {
          if (useCookie && !bodyToken && readAdminReturnCookie(req) && error instanceof UnauthorizedError) {
            throw new UnauthorizedError('Support session ended. Return to admin.', {
              code: 'impersonation_return_required',
            });
          }
          if (error instanceof UnauthorizedError) {
            throw (await suspendedSessionRefusal(token).catch(() => null)) ?? error;
          }
          throw error;
        });
      requireNonSystemUser(rotated.user);
      await refuseBlockedRotatedSession(rotated, req.logger);
      return sendSession(
        {
          // Redact before returning: the bootstrap refresh feeds this straight into the client's
          // currentUser, so it must carry the same self-view shape as the login endpoints.
          user: redactUserSecretsForSelf(await resolveRoleAdminPermissions(rotated.user)),
          accessToken: rotated.accessToken,
          impersonating: !!rotated.impersonatedBy,
        },
        rotated.status === 'rotated' ? rotated.refreshToken : null
      );
    }

    // Legacy JWT refresh token: verify as before, then lazily migrate the holder onto a session
    // (mint a fresh AuthSession + opaque refresh token) so nobody is logged out on deploy.
    // Support secret rotation: if JWT_SECRET was recently rotated, allow tokens
    // signed with the previous secret for a 24-hour grace period
    const secretRotation = await secretRotationRepository.findByKeyNameWithSecret('JWT_SECRET');
    let previousSecret: string | undefined;
    // `previousKey` is stored encrypted at rest (encryptAtRest);
    // decrypt before verifying. Legacy plaintext rows pass through unchanged.
    if (isRotatedSecretWithinGraceWindow(secretRotation?.rotatedAt) && secretRotation?.previousKey) {
      previousSecret = decryptAtRest(secretRotation.previousKey) || undefined;
    }

    const decoded = authTokenGenerator.verifyRefreshToken(token, previousSecret);

    if (!decoded) throw new UnauthorizedError('Invalid refresh token');
    if (decoded.impersonatedBy) throw new UnauthorizedError('Legacy support session expired. Return to admin.');

    const user = await User.findById(decoded.userId);

    if (!user) throw new UnauthorizedError('Unauthorized');

    requireNonSystemUser(user);
    // Refused before a session is minted, so nothing is left to revoke.
    assertAccountStateUsable(user);

    // Kill switch: a stale refresh token must not be exchangeable for fresh
    // access tokens, otherwise revocation could be bypassed via refresh.
    if (!isTokenVersionCurrent(decoded.tokenVersion, user.tokenVersion)) {
      throw new UnauthorizedError('Invalid refresh token');
    }

    // Migrate: mint a fresh session. impersonatedBy is re-stamped so an impersonated session that
    // refreshes keeps the marker (otherwise logout.ts's impersonation guard stops applying).
    const migrated = await issueSessionForRequest(req, user.id, {
      createdVia: 'legacy-migration',
      tokenVersion: user.tokenVersion ?? 0,
      impersonatedBy: decoded.impersonatedBy,
      device: buildSessionDevice(req),
    });

    return sendSession(
      {
        user: redactUserSecretsForSelf(await resolveRoleAdminPermissions(user)),
        accessToken: migrated.accessToken,
        impersonating: !!decoded.impersonatedBy,
      },
      migrated.refreshToken
    );
  });

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
