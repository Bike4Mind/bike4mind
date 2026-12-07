/**
 * POST /api/v1/remote-hosts/devices/{deviceId}/revoke - puts a device on the account's deny list, so
 * no relay ticket is issued for it again. Idempotent and permanent. The server can only deny: the
 * machines' own device lists are what grant access, and Desktop removes the device there too.
 */

import { revokeRemoteDeviceContract } from '@bike4mind/common';
import { revokedRemoteDeviceRepository } from '@bike4mind/database/models/auth/RevokedRemoteDeviceModel';
import { nextRouteForContract } from '@server/middlewares/defineNextRoute';
import { perUserRateLimit } from '@server/middlewares/perUserRateLimit';
import { assertRemoteAccessClient, REMOTE_ACCESS_CLIENTS } from '@server/remoteHosts/remoteAccessClients';

const handler = nextRouteForContract(revokeRemoteDeviceContract, {
  rateLimit: perUserRateLimit('POST /api/v1/remote-hosts/devices/[deviceId]/revoke'),
}).post(async (req, res) => {
  assertRemoteAccessClient(req.user, REMOTE_ACCESS_CLIENTS.revokeDevice);

  await revokedRemoteDeviceRepository.revoke(req.user.id, req.validatedParams.deviceId.toLowerCase());
  return res.status(204).end();
});

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
