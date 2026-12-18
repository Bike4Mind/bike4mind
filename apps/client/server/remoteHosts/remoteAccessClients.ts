import {
  ANDROID_OAUTH_CLIENT_ID,
  DESKTOP_DEVICE_CLIENT_ID,
  HOST_DEVICE_CLIENT_ID,
  NATIVE_DEV_OAUTH_CLIENT_ID,
  NATIVE_OAUTH_CLIENT_ID,
  type RelayTicketRole,
} from '@bike4mind/common';
import { remoteAccessError } from './remoteAccessErrors';

/**
 * Which first-party app may make which remote-access call, keyed on the OAuth client of the
 * caller's auth session (`req.user.clientId`, read from the session row, never from the request).
 * Browser sessions, API keys and sid-less tokens carry no client id and are refused everywhere.
 */
const PHONE_CLIENT_IDS = [NATIVE_OAUTH_CLIENT_ID, NATIVE_DEV_OAUTH_CLIENT_ID, ANDROID_OAUTH_CLIENT_ID] as const;

export const REMOTE_ACCESS_CLIENTS = {
  /** Only the daemon describes its own machine. */
  registerHost: [HOST_DEVICE_CLIENT_ID],
  listHosts: [DESKTOP_DEVICE_CLIENT_ID, ...PHONE_CLIENT_IDS],
  deleteHost: [DESKTOP_DEVICE_CLIENT_ID],
  /** Desktop records a removal; a headless host removes devices from its own command line. */
  revokeDevice: [DESKTOP_DEVICE_CLIENT_ID, HOST_DEVICE_CLIENT_ID],
  listRevokedDevices: [DESKTOP_DEVICE_CLIENT_ID, HOST_DEVICE_CLIENT_ID],
} as const satisfies Record<string, readonly string[]>;

export type RemoteAccessAction = keyof typeof REMOTE_ACCESS_CLIENTS;

export const RELAY_TICKET_CLIENTS = {
  host: [HOST_DEVICE_CLIENT_ID],
  client: [DESKTOP_DEVICE_CLIENT_ID, ...PHONE_CLIENT_IDS],
  /** Desktop shows the code, a phone or another Desktop scans it, a headless host plays Desktop's part. */
  pair: [DESKTOP_DEVICE_CLIENT_ID, HOST_DEVICE_CLIENT_ID, ...PHONE_CLIENT_IDS],
} as const satisfies Record<RelayTicketRole, readonly string[]>;

export type RemoteAccessCaller = {
  clientId?: string | null;
  impersonatedBy?: string;
};

/**
 * Refuses (403 `client_not_allowed`) unless the session belongs to one of `allowed`. Impersonated
 * sessions are refused too: an admin acting as a user must not open sockets to that user's machines.
 */
export function assertRemoteAccessClient(caller: RemoteAccessCaller, allowed: readonly string[]): void {
  const { clientId, impersonatedBy } = caller;
  if (impersonatedBy || typeof clientId !== 'string' || !allowed.includes(clientId)) {
    throw remoteAccessError('client_not_allowed');
  }
}
