import { generateKeyPairSync } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RelayTicketRequest } from '@bike4mind/common';
import { issueRelayTicket, type RelayTicketDeps } from './issueRelayTicket';

const USER_ID = '665f1c2a9e8b7d4c6e9a5f1d';
const HOST_ID = '3f1c2a9e-8b7d-4c6e-9a5f-1d2e3c4b5a69';
const DEVICE_ID = '7a8b9c0d-1e2f-4a3b-8c4d-5e6f7a8b9c0d';
const NOW = Date.UTC(2026, 11, 5, 12, 0, 0);
const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });

const HOST = { userId: USER_ID, clientId: 'b4m-host' };
const DESKTOP = { userId: USER_ID, clientId: 'b4m-desktop' };
const PHONE = { userId: USER_ID, clientId: 'b4m-ios-app' };

const hostTicket: RelayTicketRequest = { role: 'host', hostId: HOST_ID };
const clientTicket: RelayTicketRequest = { role: 'client', hostId: HOST_ID, deviceId: DEVICE_ID };

const makeDeps = () => ({
  isRemoteAccessEnabled: vi.fn<RelayTicketDeps['isRemoteAccessEnabled']>(async () => true),
  signingKey: vi.fn<RelayTicketDeps['signingKey']>(() => privateKey),
  ticketEnv: vi.fn<RelayTicketDeps['ticketEnv']>(() => 'staging'),
  findHost: vi.fn<RelayTicketDeps['findHost']>(async () => ({ relayEnabled: true })),
  isDeviceRevoked: vi.fn<RelayTicketDeps['isDeviceRevoked']>(async () => false),
  now: vi.fn<RelayTicketDeps['now']>(() => NOW),
});

let deps: ReturnType<typeof makeDeps>;

beforeEach(() => {
  deps = makeDeps();
});

const claimsOf = (ticket: string) =>
  JSON.parse(Buffer.from(ticket.split('.')[1]!, 'base64url').toString('utf8')) as Record<string, unknown>;

const refusal = async (promise: Promise<unknown>) => {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown as { statusCode: number; additionalInfo?: { errorCode?: string } }
  );
  if (!error) throw new Error('expected a refusal');
  return { status: error.statusCode, code: error.additionalInfo?.errorCode };
};

describe('issueRelayTicket: which app may ask for which role', () => {
  it.each([
    ['host', HOST, hostTicket],
    ['client from Desktop', DESKTOP, clientTicket],
    ['client from a phone', PHONE, clientTicket],
    ['client from the Android app', { userId: USER_ID, clientId: 'b4m-android-app' }, clientTicket],
    ['client from the iOS dev build', { userId: USER_ID, clientId: 'b4m-ios-app-dev' }, clientTicket],
    ['pair from Desktop', DESKTOP, { role: 'pair' } as const],
    ['pair from a phone', PHONE, { role: 'pair', deviceId: DEVICE_ID } as const],
    ['pair from a headless host', HOST, { role: 'pair' } as const],
  ])('issues %s', async (_label, caller, request) => {
    await expect(issueRelayTicket(caller, request, deps)).resolves.toMatchObject({ ticket: expect.any(String) });
  });

  it.each([
    ['a host ticket to Desktop', DESKTOP, hostTicket],
    ['a host ticket to a phone', PHONE, hostTicket],
    ['a client ticket to the host daemon', HOST, clientTicket],
    ['anything to a browser session', { userId: USER_ID, clientId: null }, clientTicket],
    ['anything to an API key or sid-less token', { userId: USER_ID }, { role: 'pair' } as const],
    ['anything to the CLI', { userId: USER_ID, clientId: 'b4m-cli' }, { role: 'pair' } as const],
    ['anything to the Desktop web view', { userId: USER_ID, clientId: 'b4m-desktop-web-session' }, clientTicket],
    ['anything to an impersonated session', { ...DESKTOP, impersonatedBy: 'admin-1' }, clientTicket],
  ])('refuses %s', async (_label, caller, request) => {
    expect(await refusal(issueRelayTicket(caller, request, deps))).toEqual({ status: 403, code: 'client_not_allowed' });
    expect(deps.isRemoteAccessEnabled).not.toHaveBeenCalled();
  });
});

describe('issueRelayTicket: kill switch and configuration', () => {
  it('refuses every role while remoteAccessEnabled is off, before any lookup', async () => {
    deps.isRemoteAccessEnabled.mockResolvedValue(false);
    for (const [caller, request] of [
      [HOST, hostTicket],
      [DESKTOP, clientTicket],
      [PHONE, { role: 'pair' }],
    ] as const) {
      expect(await refusal(issueRelayTicket(caller, request, deps))).toEqual({
        status: 403,
        code: 'remote_access_disabled',
      });
    }
    expect(deps.findHost).not.toHaveBeenCalled();
    expect(deps.isDeviceRevoked).not.toHaveBeenCalled();
  });

  it('fails closed when the kill switch cannot be read', async () => {
    deps.isRemoteAccessEnabled.mockRejectedValue(new Error('db down'));
    await expect(issueRelayTicket(DESKTOP, clientTicket, deps)).rejects.toThrow('db down');
  });

  it('answers 503 when the signing key or the environment is missing', async () => {
    deps.signingKey.mockReturnValue(null);
    expect(await refusal(issueRelayTicket(HOST, hostTicket, deps))).toEqual({ status: 503, code: undefined });

    deps.signingKey.mockReturnValue(privateKey);
    deps.ticketEnv.mockReturnValue(null);
    expect(await refusal(issueRelayTicket(HOST, hostTicket, deps))).toEqual({ status: 503, code: undefined });
  });
});

describe('issueRelayTicket: device deny list and host ownership', () => {
  it('refuses a revoked device for a client or pair ticket', async () => {
    deps.isDeviceRevoked.mockResolvedValue(true);
    expect(await refusal(issueRelayTicket(PHONE, clientTicket, deps))).toEqual({ status: 403, code: 'device_revoked' });
    expect(await refusal(issueRelayTicket(PHONE, { role: 'pair', deviceId: DEVICE_ID }, deps))).toEqual({
      status: 403,
      code: 'device_revoked',
    });
    expect(deps.isDeviceRevoked).toHaveBeenCalledWith(USER_ID, DEVICE_ID);
  });

  it('refuses a host that is not the caller (looked up under the caller only)', async () => {
    deps.findHost.mockResolvedValue(null);
    expect(await refusal(issueRelayTicket(HOST, hostTicket, deps))).toEqual({ status: 404, code: 'host_not_found' });
    expect(await refusal(issueRelayTicket(DESKTOP, clientTicket, deps))).toEqual({
      status: 404,
      code: 'host_not_found',
    });
    expect(deps.findHost).toHaveBeenCalledWith(USER_ID, HOST_ID);
  });

  it('refuses a host whose phone access is off', async () => {
    deps.findHost.mockResolvedValue({ relayEnabled: false });
    expect(await refusal(issueRelayTicket(HOST, hostTicket, deps))).toEqual({
      status: 409,
      code: 'host_relay_disabled',
    });
  });

  it('checks and signs the lowercase ids, so an uppercase UUID cannot slip past the lookups', async () => {
    const { ticket } = await issueRelayTicket(
      PHONE,
      { role: 'client', hostId: HOST_ID.toUpperCase(), deviceId: DEVICE_ID.toUpperCase() },
      deps
    );
    expect(deps.findHost).toHaveBeenCalledWith(USER_ID, HOST_ID);
    expect(deps.isDeviceRevoked).toHaveBeenCalledWith(USER_ID, DEVICE_ID);
    expect(claimsOf(ticket)).toMatchObject({ hostId: HOST_ID, deviceId: DEVICE_ID });
  });

  it('binds the ticket to the caller, the role, the checked ids and the environment', async () => {
    const { ticket, expiresAt } = await issueRelayTicket(DESKTOP, clientTicket, deps);
    expect(claimsOf(ticket)).toEqual({
      sub: USER_ID,
      role: 'client',
      hostId: HOST_ID,
      deviceId: DEVICE_ID,
      env: 'staging',
      exp: NOW / 1000 + 60,
      jti: expect.any(String),
    });
    expect(expiresAt.getTime()).toBe(NOW + 60_000);
  });
});
