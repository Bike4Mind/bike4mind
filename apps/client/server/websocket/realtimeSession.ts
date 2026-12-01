import { isAuthSessionActive } from '@bike4mind/common';
import { authSessionRepository } from '@bike4mind/database';
import { REALTIME_CONNECTION_MAX_LIFETIME_MS } from '@bike4mind/database/social';
import { UnauthorizedError } from '@bike4mind/server-utils/utils/errors';

/** When a socket's credential is bounded by the gateway's own 2h cap rather than a token expiry:
 *  API-key sockets, and CLI JWT sockets (the CLI never reauths, so the token exp would cut them mid-stream). */
export const gatewayCapExpiry = (now = new Date()): Date =>
  new Date(now.getTime() + REALTIME_CONNECTION_MAX_LIFETIME_MS);

/**
 * Refuse a $connect credential whose AuthSession is revoked, expired or owned by another user. The
 * access token alone stays valid for its TTL after a revoke, so the session is checked as well
 * (reauth_connection runs the same check inside verifyWsAccessTokenClaims). A sid-less (legacy)
 * token has no session to check. The realtime sweep applies the same liveness rule
 * (isAuthSessionActive, used by realtimeConnectionRepository.classifySweepRows).
 */
export async function assertRealtimeSessionActive(sid: string | undefined, userId: string): Promise<void> {
  if (!sid) return;
  const session = await authSessionRepository.findBySid(sid);
  if (!session || session.userId !== userId || !isAuthSessionActive(session)) {
    throw new UnauthorizedError('Session expired');
  }
}
