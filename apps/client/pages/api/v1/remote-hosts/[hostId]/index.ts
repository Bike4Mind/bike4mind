/**
 * PUT    /api/v1/remote-hosts/{hostId} - the host daemon registers or refreshes its own machine.
 * DELETE /api/v1/remote-hosts/{hostId} - Desktop removes a machine; an unknown one is a success.
 *
 * `hostId` is stored lowercase, the form relay tickets carry.
 */

import { deleteRemoteHostContract, registerRemoteHostContract } from '@bike4mind/common';
import { remoteHostRepository } from '@bike4mind/database/models/auth/RemoteHostModel';
import { nextRouteForContract } from '@server/middlewares/defineNextRoute';
import { dispatchByMethod } from '@server/middlewares/dispatchByMethod';
import { perUserRateLimit } from '@server/middlewares/perUserRateLimit';
import { assertRemoteAccessClient, REMOTE_ACCESS_CLIENTS } from '@server/remoteHosts/remoteAccessClients';
import { remoteAccessError } from '@server/remoteHosts/remoteAccessErrors';

const registerRoute = nextRouteForContract(registerRemoteHostContract, {
  rateLimit: perUserRateLimit('PUT /api/v1/remote-hosts/[hostId]'),
  // The daemon refreshes itself on start and on every state change; that is not user activity.
  recordsActivity: false,
}).put(async (req, res) => {
  assertRemoteAccessClient(req.user, REMOTE_ACCESS_CLIENTS.registerHost);

  const result = await remoteHostRepository.register({
    ...req.validated,
    userId: req.user.id,
    hostId: req.validatedParams.hostId.toLowerCase(),
  });
  if (result.outcome === 'limitReached') throw remoteAccessError('host_limit_reached');
  return res.status(204).end();
});

const deleteRoute = nextRouteForContract(deleteRemoteHostContract, {
  rateLimit: perUserRateLimit('DELETE /api/v1/remote-hosts/[hostId]'),
}).delete(async (req, res) => {
  assertRemoteAccessClient(req.user, REMOTE_ACCESS_CLIENTS.deleteHost);

  await remoteHostRepository.removeForUser(req.user.id, req.validatedParams.hostId.toLowerCase());
  return res.status(204).end();
});

export const config = {
  api: {
    externalResolver: true,
  },
};

export default dispatchByMethod({ PUT: registerRoute, DELETE: deleteRoute });
