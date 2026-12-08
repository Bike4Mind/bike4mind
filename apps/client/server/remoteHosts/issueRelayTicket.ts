import type { KeyObject } from 'node:crypto';
import { Resource } from 'sst';
import { ServiceUnavailableError, type RelayTicketRequest } from '@bike4mind/common';
import { adminSettingsRepository } from '@bike4mind/database/models/infra/ops/AdminSettingsModel';
import { remoteHostRepository } from '@bike4mind/database/models/auth/RemoteHostModel';
import { revokedRemoteDeviceRepository } from '@bike4mind/database/models/auth/RevokedRemoteDeviceModel';
import { Logger } from '@bike4mind/observability';
import { Config } from '@bike4mind/server-utils/utils/config';
import { getSettingsMap, getSettingsValue } from '@bike4mind/utils/settings';
import { mintRelayTicket, parseRelayTicketSigningKey, type MintedRelayTicket } from './relayTicket';
import { assertRemoteAccessClient, RELAY_TICKET_CLIENTS, type RemoteAccessCaller } from './remoteAccessClients';
import { remoteAccessError } from './remoteAccessErrors';

export type RelayTicketDeps = {
  /** The `remoteAccessEnabled` kill switch, read uncached. */
  isRemoteAccessEnabled(): Promise<boolean>;
  signingKey(): KeyObject | null;
  /** The ticket `env` claim; the relay of this stage is configured with the same value. */
  ticketEnv(): string | null;
  findHost(userId: string, hostId: string): Promise<{ relayEnabled: boolean } | null>;
  isDeviceRevoked(userId: string, deviceId: string): Promise<boolean>;
  now(): number;
};

export type RelayTicketCaller = RemoteAccessCaller & { userId: string };

/**
 * Mints a relay ticket, or refuses. Every check fails closed and runs before signing:
 * the calling app may request this role; the server switch is on; the key and environment are
 * configured; a named device is not on the deny list; a named host is the caller's and has phone
 * access on. The ticket binds exactly the ids that were checked, lowercased.
 *
 * Session liveness, `tokenVersion`, account state and MFA are already enforced for every request by
 * verifyJwtPayload and the auth middleware; the client check here also refuses sid-less tokens and
 * API keys, which carry no session client.
 */
export async function issueRelayTicket(
  caller: RelayTicketCaller,
  request: RelayTicketRequest,
  deps: RelayTicketDeps
): Promise<MintedRelayTicket> {
  assertRemoteAccessClient(caller, RELAY_TICKET_CLIENTS[request.role]);

  if (!(await deps.isRemoteAccessEnabled())) throw remoteAccessError('remote_access_disabled');

  const signingKey = deps.signingKey();
  const env = deps.ticketEnv();
  if (!signingKey || !env) throw new ServiceUnavailableError('Relay tickets are not configured on this server.');

  const hostId = 'hostId' in request ? request.hostId.toLowerCase() : undefined;
  const deviceId = 'deviceId' in request ? request.deviceId?.toLowerCase() : undefined;

  if (deviceId && (await deps.isDeviceRevoked(caller.userId, deviceId))) throw remoteAccessError('device_revoked');

  if (hostId) {
    const host = await deps.findHost(caller.userId, hostId);
    if (!host) throw remoteAccessError('host_not_found');
    if (!host.relayEnabled) throw remoteAccessError('host_relay_disabled');
  }

  return mintRelayTicket(signingKey, { sub: caller.userId, role: request.role, hostId, deviceId, env }, deps.now());
}

// Parsing a PEM costs more than the rest of the request, so keep the key for as long as the secret is unchanged.
let cachedKey: { pem: string | undefined; key: KeyObject | null } | undefined;

function configuredSigningKey(): KeyObject | null {
  const pem = Config.RELAY_TICKET_SIGNING_KEY;
  if (cachedKey && cachedKey.pem === pem) return cachedKey.key;

  const key = parseRelayTicketSigningKey(pem);
  // Logged once per value: a set but unusable key otherwise looks exactly like an unset one.
  if (pem && !key) {
    Logger.error(
      '[REMOTE_ACCESS] RELAY_TICKET_SIGNING_KEY is set but is not a PEM P-256 private key; relay tickets are refused.'
    );
  }
  cachedKey = { pem, key };
  return key;
}

function stageName(): string | null {
  try {
    const stage = Resource.App.stage;
    return typeof stage === 'string' && stage !== '' ? stage : null;
  } catch {
    return null;
  }
}

export const defaultRelayTicketDeps: RelayTicketDeps = {
  async isRemoteAccessEnabled() {
    const settings = await getSettingsMap(
      { adminSettings: adminSettingsRepository },
      { names: ['remoteAccessEnabled'], skipCache: true }
    );
    return getSettingsValue('remoteAccessEnabled', settings, false) === true;
  },
  signingKey: configuredSigningKey,
  ticketEnv: stageName,
  findHost: (userId, hostId) => remoteHostRepository.findForUser(userId, hostId),
  isDeviceRevoked: (userId, deviceId) => revokedRemoteDeviceRepository.isRevoked(userId, deviceId),
  now: () => Date.now(),
};
