/**
 * GET /api/v1/remote-hosts - the caller's machines, most recently seen first. No keys: a client
 * learns a machine's key only from the machine itself.
 */

import { listRemoteHostsContract, type RemoteHostListResponse } from '@bike4mind/common';
import { remoteHostRepository } from '@bike4mind/database/models/auth/RemoteHostModel';
import { nextRouteForContract } from '@server/middlewares/defineNextRoute';
import { perUserRateLimit } from '@server/middlewares/perUserRateLimit';
import { assertRemoteAccessClient, REMOTE_ACCESS_CLIENTS } from '@server/remoteHosts/remoteAccessClients';

const handler = nextRouteForContract(listRemoteHostsContract, {
  rateLimit: perUserRateLimit('GET /api/v1/remote-hosts'),
  recordsActivity: false,
}).get(async (req, res) => {
  assertRemoteAccessClient(req.user, REMOTE_ACCESS_CLIENTS.listHosts);

  const hosts = await remoteHostRepository.listForUser(req.user.id);
  const body: RemoteHostListResponse = {
    hosts: hosts.map(host => ({
      hostId: host.hostId,
      name: host.name,
      platform: host.platform,
      hostVersion: host.hostVersion,
      relayEnabled: host.relayEnabled,
      lastSeenAt: host.lastSeenAt.toISOString(),
      createdAt: host.createdAt.toISOString(),
    })),
  };
  return res.status(200).json(body);
});

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
