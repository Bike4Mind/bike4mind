import { generateKeyPairSync, verify as verifySignature } from 'node:crypto';
import { createMocks } from 'node-mocks-http';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Handler = (req: unknown, res: unknown) => unknown;

const { contracts, remoteHostRepository, revokedRemoteDeviceRepository, settings, config, getSettingsMap } = vi.hoisted(
  () => ({
    contracts: [] as { operationId: string; auth: string; scopes?: readonly string[] }[],
    remoteHostRepository: {
      register: vi.fn(),
      findForUser: vi.fn(),
      listForUser: vi.fn(),
      removeForUser: vi.fn(),
    },
    revokedRemoteDeviceRepository: { revoke: vi.fn(), isRevoked: vi.fn(), listForUser: vi.fn() },
    settings: { remoteAccessEnabled: 'false' },
    config: { RELAY_TICKET_SIGNING_KEY: undefined as string | undefined },
    getSettingsMap: vi.fn(),
  })
);

vi.mock('@server/middlewares/defineNextRoute', () => ({
  nextRouteForContract: (contract: (typeof contracts)[number]) => {
    contracts.push(contract);
    const handlers: Record<string, Handler> = {};
    const verb = (method: string) => (fn: Handler) => ((handlers[method] = fn), chain);
    const chain: Record<string, unknown> = Object.assign(
      async (req: { method: string }, res: unknown) => handlers[req.method]?.(req, res),
      { get: verb('GET'), put: verb('PUT'), post: verb('POST'), delete: verb('DELETE') }
    );
    return chain;
  },
}));
// The real dispatcher pulls in baseApi (and with it the whole auth/db graph); its 405 is its own concern.
vi.mock('@server/middlewares/dispatchByMethod', () => ({
  dispatchByMethod:
    (routes: Record<string, Handler>) =>
    (req: { method: string }, res: { status: (c: number) => { end: () => void } }) =>
      routes[req.method] ? routes[req.method]!(req, res) : res.status(405).end(),
}));
vi.mock('@server/middlewares/perUserRateLimit', () => ({ perUserRateLimit: () => vi.fn() }));
vi.mock('@bike4mind/database/models/auth/RemoteHostModel', () => ({ remoteHostRepository }));
vi.mock('@bike4mind/database/models/auth/RevokedRemoteDeviceModel', () => ({ revokedRemoteDeviceRepository }));
vi.mock('@bike4mind/database/models/infra/ops/AdminSettingsModel', () => ({ adminSettingsRepository: {} }));
vi.mock('@bike4mind/utils/settings', () => ({
  getSettingsMap,
  getSettingsValue: (key: keyof typeof settings, map: Record<string, string>, fallback: boolean) =>
    map[key] === undefined ? fallback : map[key] === 'true',
}));
vi.mock('@bike4mind/server-utils/utils/config', () => ({ Config: config }));

import listHandler from '../remote-hosts';
import hostHandler from '../remote-hosts/[hostId]';
import ticketHandler from '../remote-hosts/relay-ticket';
import revokedListHandler from '../remote-hosts/devices';
import revokeHandler from '../remote-hosts/devices/[deviceId]/revoke';

const USER_ID = '665f1c2a9e8b7d4c6e9a5f1d';
const HOST_ID = '3f1c2a9e-8b7d-4c6e-9a5f-1d2e3c4b5a69';
const DEVICE_ID = '7a8b9c0d-1e2f-4a3b-8c4d-5e6f7a8b9c0d';

const host = { id: USER_ID, sid: 's1', clientId: 'b4m-host' };
const desktop = { id: USER_ID, sid: 's2', clientId: 'b4m-desktop' };
const phone = { id: USER_ID, sid: 's3', clientId: 'b4m-ios-app' };
const browser = { id: USER_ID, sid: 's4', clientId: null };
const apiKey = { id: USER_ID };

type Call = {
  method: string;
  user: Record<string, unknown>;
  validated?: unknown;
  validatedParams?: Record<string, string>;
};

const call = async (handler: unknown, { method, user, validated, validatedParams }: Call) => {
  const { req, res } = createMocks({ method: method as 'GET' });
  Object.assign(req, { user, validated, validatedParams });
  await (handler as Handler)(req, res);
  return res;
};

/** The errorCode a refusal carries, or the thrown error when it carries none. */
const refusedWith = async (pending: Promise<unknown>) => {
  const error = await pending.then(
    () => {
      throw new Error('expected a refusal');
    },
    (thrown: { statusCode?: number; additionalInfo?: { errorCode?: string } }) => thrown
  );
  return { status: error.statusCode, code: error.additionalInfo?.errorCode };
};

beforeEach(() => {
  vi.clearAllMocks();
  getSettingsMap.mockImplementation(async () => ({ ...settings }));
  settings.remoteAccessEnabled = 'false';
  config.RELAY_TICKET_SIGNING_KEY = undefined;
});

describe('remote-hosts contracts', () => {
  it('are JWT-only with no scopes: API keys never reach the handlers', () => {
    expect(contracts.map(contract => [contract.operationId, contract.auth, contract.scopes])).toEqual([
      ['listRemoteHosts', 'jwtOnly', undefined],
      ['registerRemoteHost', 'jwtOnly', undefined],
      ['deleteRemoteHost', 'jwtOnly', undefined],
      ['createRelayTicket', 'jwtOnly', undefined],
      ['listRevokedRemoteDevices', 'jwtOnly', undefined],
      ['revokeRemoteDevice', 'jwtOnly', undefined],
    ]);
  });
});

describe('PUT /api/v1/remote-hosts/{hostId}', () => {
  const body = { name: 'Work laptop', platform: 'macos', hostVersion: '1.4.0', relayEnabled: true };

  it('registers the machine under the caller, with the id lowercased', async () => {
    remoteHostRepository.register.mockResolvedValue({ outcome: 'registered' });
    const res = await call(hostHandler, {
      method: 'PUT',
      user: host,
      validated: body,
      validatedParams: { hostId: HOST_ID.toUpperCase() },
    });
    expect(res._getStatusCode()).toBe(204);
    expect(remoteHostRepository.register).toHaveBeenCalledWith({ ...body, userId: USER_ID, hostId: HOST_ID });
  });

  it.each([
    ['Desktop', desktop],
    ['a phone', phone],
    ['a browser session', browser],
    ['an API key', apiKey],
    ['an impersonated host session', { ...host, impersonatedBy: 'admin-1' }],
  ])('refuses %s', async (_label, user) => {
    const pending = call(hostHandler, { method: 'PUT', user, validated: body, validatedParams: { hostId: HOST_ID } });
    expect(await refusedWith(pending)).toEqual({ status: 403, code: 'client_not_allowed' });
    expect(remoteHostRepository.register).not.toHaveBeenCalled();
  });

  it('answers 409 host_limit_reached when the account is full', async () => {
    remoteHostRepository.register.mockResolvedValue({ outcome: 'limitReached' });
    const pending = call(hostHandler, {
      method: 'PUT',
      user: host,
      validated: body,
      validatedParams: { hostId: HOST_ID },
    });
    expect(await refusedWith(pending)).toEqual({ status: 409, code: 'host_limit_reached' });
  });
});

describe('DELETE /api/v1/remote-hosts/{hostId}', () => {
  it("removes only the caller's machine and succeeds for an unknown one", async () => {
    remoteHostRepository.removeForUser.mockResolvedValue(false);
    const res = await call(hostHandler, {
      method: 'DELETE',
      user: desktop,
      validatedParams: { hostId: HOST_ID.toUpperCase() },
    });
    expect(res._getStatusCode()).toBe(204);
    expect(remoteHostRepository.removeForUser).toHaveBeenCalledWith(USER_ID, HOST_ID);
  });

  it.each([
    ['the host daemon', host],
    ['a phone', phone],
    ['a browser session', browser],
  ])('refuses %s', async (_label, user) => {
    const pending = call(hostHandler, { method: 'DELETE', user, validatedParams: { hostId: HOST_ID } });
    expect(await refusedWith(pending)).toEqual({ status: 403, code: 'client_not_allowed' });
    expect(remoteHostRepository.removeForUser).not.toHaveBeenCalled();
  });

  it('405s a verb the path does not serve', async () => {
    const res = await call(hostHandler, { method: 'GET', user: desktop, validatedParams: { hostId: HOST_ID } });
    expect(res._getStatusCode()).toBe(405);
  });
});

describe('GET /api/v1/remote-hosts', () => {
  it("lists the caller's machines with no key", async () => {
    const seen = new Date('2026-12-05T10:00:00Z');
    remoteHostRepository.listForUser.mockResolvedValue([
      {
        hostId: HOST_ID,
        name: 'Work laptop',
        platform: 'macos',
        hostVersion: '1.4.0',
        relayEnabled: true,
        publicKey: 'A'.repeat(43),
        lastSeenAt: seen,
        createdAt: seen,
      },
    ]);
    const res = await call(listHandler, { method: 'GET', user: phone });
    expect(res._getStatusCode()).toBe(200);
    expect(remoteHostRepository.listForUser).toHaveBeenCalledWith(USER_ID);
    expect(res._getJSONData()).toEqual({
      hosts: [
        {
          hostId: HOST_ID,
          name: 'Work laptop',
          platform: 'macos',
          hostVersion: '1.4.0',
          relayEnabled: true,
          lastSeenAt: seen.toISOString(),
          createdAt: seen.toISOString(),
        },
      ],
    });
  });

  it.each([
    ['the host daemon', host],
    ['a browser session', browser],
    ['an API key', apiKey],
  ])('refuses %s', async (_label, user) => {
    expect(await refusedWith(call(listHandler, { method: 'GET', user }))).toEqual({
      status: 403,
      code: 'client_not_allowed',
    });
  });
});

describe('device deny list', () => {
  it('revokes under the caller with the id lowercased, idempotently', async () => {
    revokedRemoteDeviceRepository.revoke.mockResolvedValue(undefined);
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await call(revokeHandler, {
        method: 'POST',
        user: desktop,
        validatedParams: { deviceId: DEVICE_ID.toUpperCase() },
      });
      expect(res._getStatusCode()).toBe(204);
    }
    expect(revokedRemoteDeviceRepository.revoke).toHaveBeenCalledTimes(2);
    expect(revokedRemoteDeviceRepository.revoke).toHaveBeenCalledWith(USER_ID, DEVICE_ID);
  });

  it('lets a headless host revoke from its own command line', async () => {
    const res = await call(revokeHandler, { method: 'POST', user: host, validatedParams: { deviceId: DEVICE_ID } });
    expect(res._getStatusCode()).toBe(204);
  });

  it.each([
    ['a phone', phone],
    ['a browser session', browser],
    ['an API key', apiKey],
  ])('refuses a revoke from %s', async (_label, user) => {
    const pending = call(revokeHandler, { method: 'POST', user, validatedParams: { deviceId: DEVICE_ID } });
    expect(await refusedWith(pending)).toEqual({ status: 403, code: 'client_not_allowed' });
    expect(revokedRemoteDeviceRepository.revoke).not.toHaveBeenCalled();
  });

  it("lists the caller's removed devices", async () => {
    const at = new Date('2026-12-05T10:00:00Z');
    revokedRemoteDeviceRepository.listForUser.mockResolvedValue([{ deviceId: DEVICE_ID, revokedAt: at }]);
    const res = await call(revokedListHandler, { method: 'GET', user: desktop });
    expect(res._getJSONData()).toEqual({ devices: [{ deviceId: DEVICE_ID, revokedAt: at.toISOString() }] });
    expect(revokedRemoteDeviceRepository.listForUser).toHaveBeenCalledWith(USER_ID);
  });

  it.each([
    ['a phone', phone],
    ['a browser session', browser],
  ])('refuses the list to %s', async (_label, user) => {
    expect(await refusedWith(call(revokedListHandler, { method: 'GET', user }))).toEqual({
      status: 403,
      code: 'client_not_allowed',
    });
  });
});

describe('POST /api/v1/remote-hosts/relay-ticket', () => {
  const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const enable = () => {
    settings.remoteAccessEnabled = 'true';
    config.RELAY_TICKET_SIGNING_KEY = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  };

  it('returns a ticket signed with the configured key, bound to the stage, and not cacheable', async () => {
    enable();
    remoteHostRepository.findForUser.mockResolvedValue({ relayEnabled: true });
    revokedRemoteDeviceRepository.isRevoked.mockResolvedValue(false);

    const res = await call(ticketHandler, {
      method: 'POST',
      user: phone,
      validated: { role: 'client', hostId: HOST_ID, deviceId: DEVICE_ID },
    });

    expect(res._getStatusCode()).toBe(200);
    expect(res.getHeader('Cache-Control')).toBe('no-store');
    const { ticket, expiresAt } = res._getJSONData() as { ticket: string; expiresAt: string };
    const [header, claims, signature] = ticket.split('.') as [string, string, string];
    const signed = verifySignature(
      'sha256',
      Buffer.from(`${header}.${claims}`),
      { key: keys.publicKey, dsaEncoding: 'ieee-p1363' },
      Buffer.from(signature, 'base64url')
    );
    expect(signed).toBe(true);
    // The `test` stage comes from the sst mock in vitest.setup.ts.
    expect(JSON.parse(Buffer.from(claims, 'base64url').toString())).toMatchObject({
      sub: USER_ID,
      role: 'client',
      hostId: HOST_ID,
      deviceId: DEVICE_ID,
      env: 'test',
    });
    expect(Date.parse(expiresAt)).toBeGreaterThan(Date.now());
    expect(remoteHostRepository.findForUser).toHaveBeenCalledWith(USER_ID, HOST_ID);
  });

  it('is refused while the kill switch is off (its default)', async () => {
    config.RELAY_TICKET_SIGNING_KEY = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const pending = call(ticketHandler, { method: 'POST', user: host, validated: { role: 'host', hostId: HOST_ID } });
    expect(await refusedWith(pending)).toEqual({ status: 403, code: 'remote_access_disabled' });
    expect(remoteHostRepository.findForUser).not.toHaveBeenCalled();
    // Uncached, so turning the switch off stops minting at once rather than after the settings cache TTL.
    expect(getSettingsMap).toHaveBeenCalledWith(expect.anything(), {
      names: ['remoteAccessEnabled'],
      skipCache: true,
    });
  });

  it('answers 503 when the stage has no signing key', async () => {
    settings.remoteAccessEnabled = 'true';
    const pending = call(ticketHandler, { method: 'POST', user: host, validated: { role: 'host', hostId: HOST_ID } });
    expect(await refusedWith(pending)).toEqual({ status: 503, code: undefined });
  });

  it("refuses a host ticket for a machine that is not the caller's", async () => {
    enable();
    remoteHostRepository.findForUser.mockResolvedValue(null);
    const pending = call(ticketHandler, { method: 'POST', user: host, validated: { role: 'host', hostId: HOST_ID } });
    expect(await refusedWith(pending)).toEqual({ status: 404, code: 'host_not_found' });
  });

  it('refuses a client ticket for a revoked device', async () => {
    enable();
    revokedRemoteDeviceRepository.isRevoked.mockResolvedValue(true);
    const pending = call(ticketHandler, {
      method: 'POST',
      user: desktop,
      validated: { role: 'client', hostId: HOST_ID, deviceId: DEVICE_ID },
    });
    expect(await refusedWith(pending)).toEqual({ status: 403, code: 'device_revoked' });
  });

  it('refuses a session that is not a first-party app', async () => {
    enable();
    const pending = call(ticketHandler, { method: 'POST', user: browser, validated: { role: 'pair' } });
    expect(await refusedWith(pending)).toEqual({ status: 403, code: 'client_not_allowed' });
  });
});
