/**
 * POST /api/v1/remote-hosts/relay-ticket - a single-use, 60-second ticket for one relay socket.
 * The policy (which app may ask for which role, the kill switch, the deny list, host ownership)
 * lives in server/remoteHosts/issueRelayTicket.ts.
 */

import { createRelayTicketContract, type RelayTicketResponse } from '@bike4mind/common';
import { nextRouteForContract } from '@server/middlewares/defineNextRoute';
import { perUserRateLimit } from '@server/middlewares/perUserRateLimit';
import { defaultRelayTicketDeps, issueRelayTicket } from '@server/remoteHosts/issueRelayTicket';

const handler = nextRouteForContract(createRelayTicketContract, {
  rateLimit: perUserRateLimit('POST /api/v1/remote-hosts/relay-ticket'),
  // Relay sockets re-ticket in the background (at least every 25 minutes); that is not user activity.
  recordsActivity: false,
}).post(async (req, res) => {
  const { ticket, expiresAt } = await issueRelayTicket(
    { userId: req.user.id, clientId: req.user.clientId, impersonatedBy: req.user.impersonatedBy },
    req.validated,
    defaultRelayTicketDeps
  );
  const body: RelayTicketResponse = { ticket, expiresAt: expiresAt.toISOString() };
  // A ticket is a credential for its short life: keep it out of every cache.
  res.setHeader('Cache-Control', 'no-store');
  return res.status(200).json(body);
});

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
