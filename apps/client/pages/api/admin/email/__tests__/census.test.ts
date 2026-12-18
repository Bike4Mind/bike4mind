// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';
import { EMAIL_CAMPAIGNS_READ } from '@bike4mind/common';

type RouteFn = (req: unknown, res: unknown) => unknown;

const h = vi.hoisted(() => ({
  compute: vi.fn(),
  adminOptions: undefined as unknown,
  get: undefined as RouteFn | undefined,
}));

vi.mock('@server/middlewares/adminApi', () => ({
  adminApi: (options: unknown) => {
    h.adminOptions = options;
    const chain = { get: (fn: RouteFn) => ((h.get = fn), chain) };
    return chain;
  },
}));
vi.mock('@bike4mind/server-utils/email/emailRecipients', () => ({
  configuredInternalStaffDomains: () => ['staff.example'],
}));
vi.mock('@bike4mind/server-utils/email/audienceCensus', () => ({ computeAudienceCensus: h.compute }));

import '../census';

const census = {
  total: 3,
  buckets: { noEmail: 0, banned: 0, syntheticOrSystem: 0, internal: 1, clientOrg: 0, neverLoggedIn: 1, loggedIn: 1 },
  activeUsers: 1,
  mailable: 1,
  category: 'product_update',
};

const call = async (query: Record<string, string> = {}, extra: Record<string, unknown> = {}) => {
  const { req, res } = createMocks({ method: 'GET', query });
  Object.assign(req, { user: { id: 'admin-1', isAdmin: true } }, extra);
  await h.get!(req, res);
  return res;
};

beforeEach(() => {
  h.compute.mockReset().mockResolvedValue(census);
});

describe('GET /api/admin/email/census', () => {
  it('requires the campaign read permission and names no API key scope', () => {
    expect(h.adminOptions).toEqual({ adminPermissions: { GET: EMAIL_CAMPAIGNS_READ } });
  });

  it('returns the counts for the default category', async () => {
    const res = await call();

    expect(h.compute).toHaveBeenCalledWith({ staffDomains: ['staff.example'], category: 'product_update' });
    expect(res._getJSONData()).toEqual(census);
  });

  it('passes a chosen category through and rejects an unknown one', async () => {
    await call({ category: 'newsletter' });
    expect(h.compute).toHaveBeenCalledWith(expect.objectContaining({ category: 'newsletter' }));

    await expect(call({ category: 'spam' })).rejects.toMatchObject({ statusCode: 400 });
  });

  it('refuses an API key, even one with the admin scope', async () => {
    await expect(call({}, { apiKeyInfo: { scopes: ['admin:*'] } })).rejects.toMatchObject({ statusCode: 403 });
    expect(h.compute).not.toHaveBeenCalled();
  });

  it('surfaces the unconfigured staff domain error from the service', async () => {
    h.compute.mockRejectedValue(Object.assign(new Error('No internal staff domains configured'), { statusCode: 400 }));

    await expect(call()).rejects.toMatchObject({ statusCode: 400 });
  });
});
