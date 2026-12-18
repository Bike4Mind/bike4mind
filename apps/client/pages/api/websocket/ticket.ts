import { wsConnectTicketRepository } from '@bike4mind/database/models/auth/WsConnectTicketModel';
import { BadRequestError } from '@bike4mind/common';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { baseApi } from '@server/middlewares/baseApi';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import { randomBytes } from 'crypto';
import { ACCESS_TOKEN_TTL_SECONDS } from '@server/auth/tokenGenerator';

// Short window: a ticket is minted immediately before each (re)connect and
// burned at $connect. 30s absorbs clock skew and a slow handshake without
// leaving a usable replay window.
const TICKET_TTL_MS = 30 * 1000;

/**
 * POST /api/websocket/ticket
 *
 * Mints a single-use, short-TTL ticket that authenticates one web WebSocket
 * `$connect`. The web client fetches a fresh ticket per (re)connect and puts
 * it in the WS URL instead of the session JWT, keeping the long-lived
 * credential out of proxy/CDN/access logs.
 *
 * `jwtOnly`: this ticket exists only for the browser JWT session, so the
 * api-key credential chain is not installed - a valid `b4m_live_` API key
 * cannot mint a web connect ticket and route around the connect-time scope
 * gate `resolveIdentity` enforces on the API-key path.
 *
 * `tokenVersion` snapshots the user's current version at mint time (equal to
 * the minting JWT's version, since the mint request itself just passed the JWT
 * kill-switch). `$connect` re-runs that kill-switch against the snapshot: if a
 * revoke bumps the version between mint and connect, the snapshot goes stale
 * and the connection is rejected.
 *
 * `sid` and `authExpiresAt` carry the minting session and access-token expiry onto the
 * Connection row, so revoking that session ends the socket and the socket must reauth (see
 * websocket/reauthConnection.ts) before the token would have expired.
 */
const handler = baseApi({
  auth: 'jwtOnly',
  // Sent on every realtime connect and reconnect, so an outage's retries would spend the write budget
  // and a user near it would lose realtime until the window resets.
  defaultWriteRateLimit: false,
  // Minting a ticket is connecting, not acting.
  recordsActivity: false,
})
  // Its own bucket instead: each mint writes a ticket row. A tab's reconnect backoff peaks near 10 per
  // minute, so 60 covers several tabs reconnecting after an outage.
  .use(rateLimit({ limit: 60, windowMs: 60_000, bucket: 'websocket-ticket' }))
  .post(
    asyncHandler(async (req, res) => {
      req.logger.updateMetadata({ endpoint: 'websocket/ticket' });

      const userId = req.user?.id;
      if (!userId) {
        throw new BadRequestError('Missing authenticated user');
      }

      const minter = req.user as { tokenVersion?: number; sid?: string; accessTokenExpiresAt?: Date };
      const ticket = randomBytes(32).toString('hex');
      await wsConnectTicketRepository.create({
        ticket,
        userId,
        tokenVersion: minter.tokenVersion ?? 0,
        ...(minter.sid && { sid: minter.sid }),
        authExpiresAt: minter.accessTokenExpiresAt ?? new Date(Date.now() + ACCESS_TOKEN_TTL_SECONDS * 1000),
        expiresAt: new Date(Date.now() + TICKET_TTL_MS),
      });

      return res.status(201).json({ ticket });
    })
  );

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
