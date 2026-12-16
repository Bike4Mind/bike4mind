import { AuthSessionCreatedVia, IAuthSessionDevice } from '@bike4mind/common';
import { User } from '@bike4mind/database/models/auth/UserModel';
import { authSessionRepository } from '@bike4mind/database/models/auth/AuthSessionModel';
import * as authSessionService from '@bike4mind/services/authSessionService';
import { PERSONA_EXPIRED_MESSAGE, isPersonaExpired } from '@bike4mind/services/userService/accountState';
import { Logger } from '@bike4mind/observability';
import type { Response } from 'express';
import { authTokenGenerator } from './tokenGenerator';
import { buildSessionDevice } from './sessionDevice';
import { recordLoginEvent } from './networkMeta';
import { withAccountNotPurging } from './withAccountNotPurging';
import { setRefreshCookie } from '@bike4mind/server-utils/auth/refreshCookie';
import { ForbiddenError } from '@bike4mind/server-utils/utils/errors';

interface RequestLike {
  headers: Record<string, string | string[] | undefined>;
  socket?: { remoteAddress?: string };
  ip?: string;
  logger?: Logger;
}

// Sessions that are not the user signing in: an admin acting as them, a legacy token swapped
// on refresh, or enrolling MFA from an existing session. They mint a session but log no login AuthEvent.
const NOT_A_LOGIN: ReadonlySet<AuthSessionCreatedVia> = new Set(['impersonation', 'legacy-migration', 'mfa-setup']);

// A persona's address is server-owned and pre-verified, so OTC, SSO or social sign-in would hand it to
// whoever reads that mailbox. The OAuth grants are allowed: approving one needs an existing persona session.
const PERSONA_SESSION_ORIGINS: ReadonlySet<AuthSessionCreatedVia> = new Set([
  'persona-mint',
  'impersonation',
  'oauth-token',
  'ios',
  'device',
  // Redeemed from the Desktop client's session, so it is held to the same bar as that session.
  'desktop-handoff',
]);

async function assertPersonaSessionAllowed(userId: string, createdVia: AuthSessionCreatedVia): Promise<void> {
  const user = (await User.findById(userId).select('isPersona personaExpiresAt').lean()) as {
    isPersona?: boolean;
    personaExpiresAt?: Date | null;
  } | null;
  if (user?.isPersona !== true) return;
  if (!PERSONA_SESSION_ORIGINS.has(createdVia)) {
    throw new ForbiddenError('Test personas can only sign in through the persona mint endpoint or an OAuth client.');
  }
  if (createdVia !== 'impersonation' && isPersonaExpired(user)) throw new ForbiddenError(PERSONA_EXPIRED_MESSAGE);
}

/**
 * Server-side convenience wrapper over authSessionService.issueSession: binds the AuthSession
 * repository, the JWT access-token signer, request-derived device metadata, and the request
 * logger, so each login/mint endpoint is a one-liner. Also logs the login AuthEvent. Returns the
 * access JWT + opaque refresh token (and the sid, if a caller needs it, e.g. to keep the current
 * device on a revoke-others).
 */
export async function issueSessionForRequest(
  req: RequestLike,
  userId: string,
  params: {
    createdVia: AuthSessionCreatedVia;
    tokenVersion: number;
    impersonatedBy?: string | null;
    impersonationExpiresAt?: Date;
    clientId?: string | null;
    device?: IAuthSessionDevice;
    refreshTtlMs?: number;
  },
  { personaBrowser }: { personaBrowser?: true } = {}
): Promise<{ accessToken: string; refreshToken: string; sid: string }> {
  await assertPersonaSessionAllowed(userId, params.createdVia);
  const session = await withAccountNotPurging(userId, () =>
    authSessionService.issueSession(
      userId,
      {
        createdVia: params.createdVia,
        tokenVersion: params.tokenVersion,
        impersonatedBy: params.impersonatedBy,
        impersonationExpiresAt: params.impersonationExpiresAt,
        clientId: params.clientId,
        personaBrowser,
        device: params.device ?? buildSessionDevice(req),
        refreshTtlMs: params.refreshTtlMs,
      },
      {
        db: { authSessions: authSessionRepository },
        signAccessToken: (id, tv, extra) => authTokenGenerator.signAccessToken(id, tv, extra),
        logger: req.logger,
      }
    )
  );
  if (!NOT_A_LOGIN.has(params.createdVia)) {
    await recordLoginEvent({ req, userId, method: params.createdVia });
  }
  return session;
}

/**
 * Browser login path: mint a session and hand the refresh token back as an HttpOnly cookie
 * rather than in the JSON body, so it is never readable by page scripts. Returns only the
 * access token, which the client keeps in memory (useAccessToken).
 *
 * Every browser mint site should use this instead of issueSessionForRequest. The CLI/OAuth
 * mint sites (pages/api/oauth/*) deliberately do NOT - they have no cookie jar and must keep
 * receiving the refresh token in the response body.
 */
export async function issueBrowserSession(
  req: RequestLike,
  res: Response,
  userId: string,
  params: Parameters<typeof issueSessionForRequest>[2]
): Promise<{ accessToken: string; sid: string }> {
  const { accessToken, refreshToken, sid } = await issueSessionForRequest(
    req,
    userId,
    params,
    params.createdVia === 'persona-mint' ? { personaBrowser: true } : undefined
  );
  setRefreshCookie(res, refreshToken);
  return { accessToken, sid };
}
