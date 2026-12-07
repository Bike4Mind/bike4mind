import { defineEndpoint } from '../defineEndpoint';
import {
  RelayTicketRequestSchema,
  RelayTicketResponseSchema,
  RemoteAccessErrorSchema,
  RemoteDeviceParamsSchema,
  RemoteHostListResponseSchema,
  RemoteHostParamsSchema,
  RemoteHostRegisterRequestSchema,
  RevokedRemoteDeviceListResponseSchema,
} from '../../schemas/remoteHost';
import { ApiErrorSchema } from '../../schemas/chat';

/**
 * Remote host registry, relay tickets and the device deny list. Served by
 * apps/client/pages/api/v1/remote-hosts/**. Every route needs a signed-in session of a first-party
 * app (Desktop, the host daemon, the iOS and Android apps); the policy per route lives in
 * apps/client/server/remoteHosts/remoteAccessClients.ts.
 */

const SESSION_NOTE =
  'Authenticate with a JWT access token from a first-party app session; API keys and browser ' +
  'sessions are refused with `403` and `errorCode: client_not_allowed`. ';

const HOST_ID = '3f1c2a9e-8b7d-4c6e-9a5f-1d2e3c4b5a69';
const DEVICE_ID = '7a8b9c0d-1e2f-4a3b-8c4d-5e6f7a8b9c0d';

const unauthorized = { description: 'Missing or invalid JWT.', schema: ApiErrorSchema };
const rateLimited = { description: 'Per-user rate limit exceeded.', schema: ApiErrorSchema };

export const registerRemoteHostContract = defineEndpoint({
  method: 'put',
  path: '/api/v1/remote-hosts/{hostId}',
  operationId: 'registerRemoteHost',
  summary: 'Register or refresh a machine',
  description:
    'Called by the host daemon on its own machine to add it to the account, or refresh its name, ' +
    'version, phone access state and key. Idempotent; each call also stamps `lastSeenAt`. ' +
    'Only the host daemon may call it. ' +
    SESSION_NOTE,
  tags: ['Remote access'],
  auth: 'jwtOnly',
  pathParams: RemoteHostParamsSchema,
  request: RemoteHostRegisterRequestSchema,
  requestExample: { name: 'Work laptop', platform: 'macos', hostVersion: '1.4.0', relayEnabled: true },
  responses: {
    204: { description: 'The machine is registered.', noBody: true },
    401: unauthorized,
    403: { description: 'The calling app is not the host daemon.', schema: RemoteAccessErrorSchema },
    409: {
      description: 'The account already has the most machines it may register (`host_limit_reached`).',
      schema: RemoteAccessErrorSchema,
    },
    429: rateLimited,
  },
  codeSample: {
    authToken: '<access_token>',
    streaming: false,
    body: { name: 'Work laptop', platform: 'macos', hostVersion: '1.4.0', relayEnabled: true },
  },
});

export const listRemoteHostsContract = defineEndpoint({
  method: 'get',
  path: '/api/v1/remote-hosts',
  operationId: 'listRemoteHosts',
  summary: "List the caller's machines",
  description:
    'The machines registered to the account, most recently seen first. Carries no keys: clients ' +
    'learn a machine key only from the machine itself. ' +
    SESSION_NOTE,
  tags: ['Remote access'],
  auth: 'jwtOnly',
  responses: {
    200: { description: 'The machines.', schema: RemoteHostListResponseSchema },
    401: unauthorized,
    403: { description: 'The calling app may not list machines.', schema: RemoteAccessErrorSchema },
    429: rateLimited,
  },
  codeSample: { authToken: '<access_token>', streaming: false },
});

export const deleteRemoteHostContract = defineEndpoint({
  method: 'delete',
  path: '/api/v1/remote-hosts/{hostId}',
  operationId: 'deleteRemoteHost',
  summary: 'Remove a machine',
  description:
    'Removes the machine from the account; relay tickets for it are refused until it registers ' +
    'again. Succeeds whether or not the machine was registered. ' +
    SESSION_NOTE,
  tags: ['Remote access'],
  auth: 'jwtOnly',
  pathParams: RemoteHostParamsSchema,
  responses: {
    204: { description: 'The machine is no longer registered.', noBody: true },
    401: unauthorized,
    403: { description: 'The calling app may not remove machines.', schema: RemoteAccessErrorSchema },
    429: rateLimited,
  },
  codeSample: { authToken: '<access_token>', streaming: false },
});

export const createRelayTicketContract = defineEndpoint({
  method: 'post',
  path: '/api/v1/remote-hosts/relay-ticket',
  operationId: 'createRelayTicket',
  summary: 'Get a relay ticket',
  description:
    'Returns a single-use ticket, valid for 60 seconds, to open or re-authenticate one relay socket. ' +
    '`host`: the host daemon for its own registered machine. `client`: a paired app reaching one of ' +
    "the caller's machines with phone access on, from a device that has not been removed. `pair`: " +
    'a pairing rendezvous. Refused while the server switch is off. ' +
    SESSION_NOTE,
  tags: ['Remote access'],
  auth: 'jwtOnly',
  request: RelayTicketRequestSchema,
  requestExample: { role: 'client', hostId: HOST_ID, deviceId: DEVICE_ID },
  responses: {
    200: { description: 'The ticket.', schema: RelayTicketResponseSchema },
    401: unauthorized,
    403: {
      description:
        'Refused: `remote_access_disabled`, `client_not_allowed`, or `device_revoked`. Impersonated ' +
        'sessions are refused too.',
      schema: RemoteAccessErrorSchema,
    },
    404: { description: 'The caller has no machine with that id (`host_not_found`).', schema: RemoteAccessErrorSchema },
    409: {
      description: 'Phone access is off on that machine (`host_relay_disabled`).',
      schema: RemoteAccessErrorSchema,
    },
    429: rateLimited,
    503: { description: 'Relay tickets are not configured on this server.', schema: ApiErrorSchema },
  },
  codeSample: {
    authToken: '<access_token>',
    streaming: false,
    body: { role: 'client', hostId: HOST_ID, deviceId: DEVICE_ID },
  },
});

export const revokeRemoteDeviceContract = defineEndpoint({
  method: 'post',
  path: '/api/v1/remote-hosts/devices/{deviceId}/revoke',
  operationId: 'revokeRemoteDevice',
  summary: 'Remove a device from the account',
  description:
    'Adds the device to the account deny list: no relay ticket is issued for it again. Permanent ' +
    'and idempotent; a device that pairs again does so under a new id. Machines keep their own ' +
    'device lists, which this does not change. ' +
    SESSION_NOTE,
  tags: ['Remote access'],
  auth: 'jwtOnly',
  pathParams: RemoteDeviceParamsSchema,
  responses: {
    204: { description: 'The device is on the deny list.', noBody: true },
    401: unauthorized,
    403: { description: 'The calling app may not remove devices.', schema: RemoteAccessErrorSchema },
    429: rateLimited,
  },
  codeSample: { authToken: '<access_token>', streaming: false },
});

export const listRevokedRemoteDevicesContract = defineEndpoint({
  method: 'get',
  path: '/api/v1/remote-hosts/devices',
  operationId: 'listRevokedRemoteDevices',
  summary: 'List removed devices',
  description:
    'The ids of the devices removed from the account, newest first, so an app can replay removals ' +
    'to machines it reaches later. ' +
    SESSION_NOTE,
  tags: ['Remote access'],
  auth: 'jwtOnly',
  responses: {
    200: { description: 'The removed devices.', schema: RevokedRemoteDeviceListResponseSchema },
    401: unauthorized,
    403: { description: 'The calling app may not list devices.', schema: RemoteAccessErrorSchema },
    429: rateLimited,
  },
  codeSample: { authToken: '<access_token>', streaming: false },
});
