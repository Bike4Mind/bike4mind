import { describe, it, expect, vi, beforeEach, Mock } from 'vitest';

/**
 * POST /api/oauth/device/token: the allowlist must admit every known client, and
 * a device code must only be redeemable by the client it was issued to
 * (RFC 8628 s3.4) - the approval screen named that client.
 */

const h = vi.hoisted(() => ({
  findByDeviceCode: vi.fn(),
  recordPollIfDue: vi.fn(async () => ({})),
  claimApproved: vi.fn(async () => ({})),
  findById: vi.fn(async () => ({ id: 'u1', tokenVersion: 0 })),
  issueSessionForRequest: vi.fn(async () => ({ accessToken: 'a.jwt', refreshToken: 'r.jwt' })),
}));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const chain: Record<string, unknown> = {
      use: () => chain,
      post: (fn: (req: unknown, res: unknown) => unknown) => (req: unknown, res: unknown) => fn(req, res),
    };
    return chain;
  },
}));
vi.mock('@bike4mind/server-utils/middlewares/rateLimit', () => ({ rateLimit: () => () => undefined }));
vi.mock('@bike4mind/database/models/infra/ops/CacheModel', async importOriginal => {
  const root = await import('@bike4mind/database');
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    cacheRepository: root.cacheRepository,
  };
});
vi.mock('@bike4mind/database/models/auth/DeviceAuthorizationModel', async importOriginal => {
  const root = await import('@bike4mind/database');
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    deviceAuthorizationRepository: root.deviceAuthorizationRepository,
  };
});
vi.mock('@bike4mind/database/models/auth/UserModel', async importOriginal => {
  const root = await import('@bike4mind/database');
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    userRepository: root.userRepository,
  };
});
vi.mock('@bike4mind/database', () => ({
  deviceAuthorizationRepository: {
    findByDeviceCode: h.findByDeviceCode,
    recordPollIfDue: h.recordPollIfDue,
    claimApproved: h.claimApproved,
  },
  userRepository: { findById: h.findById },
  // Always under the global poll ceiling: that ceiling has its own tests in token.test.ts, and
  // this file is only about binding a device code to the client it was issued to.
  cacheRepository: { tryIncrementWithinLimitFixedWindow: async () => ({ success: true }) },
}));
vi.mock('@server/utils/oauth/deviceAuthHelpers', () => ({ MAX_LIVE_PENDING_DEVICE_AUTHORIZATIONS: 50 }));
vi.mock('@server/auth/issueSession', () => ({ issueSessionForRequest: h.issueSessionForRequest }));
vi.mock('@server/auth/tokenGenerator', () => ({ ACCESS_TOKEN_TTL_SECONDS: 1800 }));

import handler from '../token';

type Res = {
  statusCode: number;
  body?: { error?: string; error_description?: string; access_token?: string };
  status: (c: number) => Res;
  json: (b: unknown) => Res;
};
function mockRes(): Res {
  const res = { statusCode: 200 } as Res;
  res.status = (c: number) => {
    res.statusCode = c;
    return res;
  };
  res.json = (b: unknown) => {
    res.body = b as Res['body'];
    return res;
  };
  return res;
}

const call = (clientId: unknown) => {
  const res = mockRes();
  const req = {
    body: {
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      device_code: 'dc',
      client_id: clientId,
    },
  };
  return (handler as unknown as (req: unknown, res: Res) => Promise<unknown>)(req, res).then(() => res);
};

const approvedFor = (clientId?: string) => ({
  id: 'auth-1',
  clientId,
  status: 'approved',
  userId: 'u1',
  expiresAt: new Date(Date.now() + 600_000),
  lastPolledAt: null,
  pollCount: 0,
});

describe('POST /api/oauth/device/token client binding', () => {
  beforeEach(() => vi.clearAllMocks());

  it('still issues tokens for b4m-cli', async () => {
    (h.findByDeviceCode as Mock).mockResolvedValue(approvedFor('b4m-cli'));

    const res = await call('b4m-cli');

    expect(res.statusCode).toBe(200);
    expect(res.body?.access_token).toBe('a.jwt');
  });

  it('issues tokens for b4m-desktop', async () => {
    (h.findByDeviceCode as Mock).mockResolvedValue(approvedFor('b4m-desktop'));

    const res = await call('b4m-desktop');

    expect(res.statusCode).toBe(200);
    expect(res.body?.access_token).toBe('a.jwt');
    expect(h.issueSessionForRequest).toHaveBeenCalledWith(
      expect.anything(),
      'u1',
      expect.objectContaining({ createdVia: 'device', clientId: 'b4m-desktop' })
    );
  });

  it.each([
    ['b4m-cli', 'b4m-desktop'],
    ['b4m-desktop', 'b4m-cli'],
  ])('refuses a code issued to %s when %s redeems it, without advancing poll state', async (issuedTo, redeemer) => {
    (h.findByDeviceCode as Mock).mockResolvedValue(approvedFor(issuedTo));

    const res = await call(redeemer);

    expect(res.statusCode).toBe(400);
    expect(res.body?.error).toBe('invalid_grant');
    expect(h.recordPollIfDue).not.toHaveBeenCalled();
    expect(h.issueSessionForRequest).not.toHaveBeenCalled();
  });

  // The binding has to be the first thing the handler decides, or a mismatched client still learns
  // whether a code exists and still spends its poll budget. These two rows would each take a
  // different branch (expired_token, slow_down) if the check ran later, so they pin its placement.
  it.each([
    ['an expired code', { expiresAt: new Date(Date.now() - 1000) }],
    ['a code polled a moment ago', { lastPolledAt: new Date(), pollCount: 3 }],
  ])('answers invalid_grant for %s issued to another client', async (_label, overrides) => {
    (h.findByDeviceCode as Mock).mockResolvedValue({ ...approvedFor('b4m-cli'), ...overrides });

    const res = await call('b4m-desktop');

    expect(res.statusCode).toBe(400);
    expect(res.body?.error).toBe('invalid_grant');
    expect(h.recordPollIfDue).not.toHaveBeenCalled();
  });

  it('reads a row predating the clientId field as the CLI', async () => {
    (h.findByDeviceCode as Mock).mockResolvedValue(approvedFor(undefined));

    expect((await call('b4m-cli')).statusCode).toBe(200);
    expect(h.issueSessionForRequest).toHaveBeenCalledWith(
      expect.anything(),
      'u1',
      expect.objectContaining({ createdVia: 'device', clientId: 'b4m-cli' })
    );

    vi.clearAllMocks();
    (h.findByDeviceCode as Mock).mockResolvedValue(approvedFor(undefined));
    const res = await call('b4m-desktop');

    expect(res.statusCode).toBe(400);
    expect(res.body?.error).toBe('invalid_grant');
    expect(h.recordPollIfDue).not.toHaveBeenCalled();
    expect(h.issueSessionForRequest).not.toHaveBeenCalled();
  });

  it('rejects a client_id that is not on the allowlist', async () => {
    await expect(call('b4m-rogue')).rejects.toThrow();
    expect(h.findByDeviceCode).not.toHaveBeenCalled();
  });

  it('answers invalid_grant and issues no session when the claim finds nothing', async () => {
    (h.findByDeviceCode as Mock).mockResolvedValue(approvedFor('b4m-cli'));
    (h.claimApproved as Mock).mockResolvedValueOnce(null);

    const res = await call('b4m-cli');

    expect(res.statusCode).toBe(400);
    expect(res.body?.error).toBe('invalid_grant');
    expect(h.issueSessionForRequest).not.toHaveBeenCalled();
  });

  it('does not claim the code when the user no longer exists', async () => {
    (h.findByDeviceCode as Mock).mockResolvedValue(approvedFor('b4m-cli'));
    (h.findById as Mock).mockResolvedValueOnce(null);

    await expect(call('b4m-cli')).rejects.toThrow();
    expect(h.claimApproved).not.toHaveBeenCalled();
  });

  it('redeems an approved device code with a single claim', async () => {
    (h.findByDeviceCode as Mock).mockResolvedValue(approvedFor('b4m-cli'));

    const res = await call('b4m-cli');

    expect(res.statusCode).toBe(200);
    expect(h.claimApproved).toHaveBeenCalledWith('auth-1');
    expect(h.issueSessionForRequest).toHaveBeenCalledTimes(1);
  });
});
