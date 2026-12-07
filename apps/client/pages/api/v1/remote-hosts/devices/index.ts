/**
 * GET /api/v1/remote-hosts/devices - the devices removed from the caller's account (the relay
 * ticket deny list), newest first, so Desktop can replay removals to machines it reaches later.
 */

import { listRevokedRemoteDevicesContract, type RevokedRemoteDeviceListResponse } from '@bike4mind/common';
import { revokedRemoteDeviceRepository } from '@bike4mind/database/models/auth/RevokedRemoteDeviceModel';
import { nextRouteForContract } from '@server/middlewares/defineNextRoute';
import { perUserRateLimit } from '@server/middlewares/perUserRateLimit';
import { assertRemoteAccessClient, REMOTE_ACCESS_CLIENTS } from '@server/remoteHosts/remoteAccessClients';

const handler = nextRouteForContract(listRevokedRemoteDevicesContract, {
  rateLimit: perUserRateLimit('GET /api/v1/remote-hosts/devices'),
  recordsActivity: false,
}).get(async (req, res) => {
  assertRemoteAccessClient(req.user, REMOTE_ACCESS_CLIENTS.listRevokedDevices);

  const devices = await revokedRemoteDeviceRepository.listForUser(req.user.id);
  const body: RevokedRemoteDeviceListResponse = {
    devices: devices.map(device => ({ deviceId: device.deviceId, revokedAt: device.revokedAt.toISOString() })),
  };
  return res.status(200).json(body);
});

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
