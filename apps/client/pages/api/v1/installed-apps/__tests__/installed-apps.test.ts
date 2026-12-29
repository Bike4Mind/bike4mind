import { createMocks } from 'node-mocks-http';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { contracts, service, adapters } = vi.hoisted(() => ({
  contracts: [] as { operationId: string; auth: string; scopes?: readonly string[] }[],
  service: { install: vi.fn(), list: vi.fn(), revoke: vi.fn(), getBundle: vi.fn(), availability: vi.fn() },
  adapters: {
    installAppAdapters: vi.fn(() => ({ kind: 'install' })),
    revokeAppAdapters: vi.fn(() => ({ kind: 'revoke' })),
    installedAppBundleAdapters: vi.fn(() => ({ kind: 'bundle' })),
  },
}));

type Handler = (req: unknown, res: unknown) => unknown;

vi.mock('@server/middlewares/defineNextRoute', () => ({
  nextRouteForContract: (contract: (typeof contracts)[number]) => {
    contracts.push(contract);
    const handlers: Record<string, Handler> = {};
    const chain: Record<string, unknown> = Object.assign(
      async (req: { method: string }, res: unknown) => handlers[req.method]?.(req, res),
      {
        get: (fn: Handler) => ((handlers.GET = fn), chain),
        post: (fn: Handler) => ((handlers.POST = fn), chain),
        delete: (fn: Handler) => ((handlers.DELETE = fn), chain),
      }
    );
    return chain;
  },
}));
vi.mock('@server/middlewares/dispatchByMethod', () => ({
  dispatchByMethod:
    (routes: Record<string, Handler>) =>
    (req: { method: string }, res: { status: (code: number) => { end: () => void } }) =>
      routes[req.method] ? routes[req.method](req, res) : res.status(405).end(),
}));
vi.mock('@server/middlewares/perUserRateLimit', () => ({
  perUserRateLimit: () => vi.fn(),
  blockedAtZeroTierLimit: () => vi.fn(),
}));
vi.mock('@bike4mind/server-utils/middlewares/rateLimit', () => ({ rateLimit: () => vi.fn() }));
vi.mock('@bike4mind/services', () => ({ installedAppService: service }));
vi.mock('@bike4mind/server-utils/installedApps/installedAppAdapters', () => adapters);

import collectionHandler from '../index';
import revokeHandler from '../[appId]/index';
import bundleHandler from '../[appId]/bundle';
import availabilityHandler from '../availability';
import { encodeCursor } from '@server/utils/cursorPagination';

const USER = { id: '64a0000000000000000000a1' };

async function call(handler: unknown, method: string, fields: Record<string, unknown>) {
  const { req, res } = createMocks({ method: method as 'GET' });
  Object.assign(req, { user: USER, ...fields });
  await (handler as (req: unknown, res: unknown) => Promise<void>)(req, res);
  return res;
}

describe('/api/v1/installed-apps', () => {
  beforeEach(() => vi.clearAllMocks());

  it('binds all five contracts JWT-only, with no API key scopes', () => {
    expect(contracts.map(c => [c.operationId, c.auth, c.scopes])).toEqual([
      ['listInstalledApps', 'jwtOnly', undefined],
      ['installApp', 'jwtOnly', undefined],
      ['revokeInstalledApp', 'jwtOnly', undefined],
      ['getInstalledAppBundle', 'jwtOnly', undefined],
      ['getInstalledAppAvailability', 'jwtOnly', undefined],
    ]);
  });

  it('installs as the caller from the validated body and answers 201', async () => {
    const body = { artifact_id: 'artifact_html_x_1_1', artifact_version: 2, grants: [] };
    service.install.mockResolvedValue({ app_id: 'a1' });

    const res = await call(collectionHandler, 'POST', { validated: body });

    expect(res._getStatusCode()).toBe(201);
    expect(res._getJSONData()).toEqual({ app_id: 'a1' });
    expect(service.install).toHaveBeenCalledWith(USER.id, body, { kind: 'install' });
  });

  it('lists through an opaque cursor that round-trips the store position', async () => {
    const afterId = '64a00000000000000000ffff';
    service.list.mockResolvedValue({ items: [{ app_id: 'a1' }], nextAfterId: '64a00000000000000000eeee' });

    const res = await call(collectionHandler, 'GET', {
      validatedQuery: { limit: 1, cursor: encodeCursor('v1.installed-apps', afterId) },
    });

    expect(service.list).toHaveBeenCalledWith(USER.id, { afterId, limit: 1 }, { kind: 'revoke' });
    expect(res._getJSONData()).toEqual({
      data: [{ app_id: 'a1' }],
      next_cursor: encodeCursor('v1.installed-apps', '64a00000000000000000eeee'),
    });
  });

  it('ends the list with a null cursor', async () => {
    service.list.mockResolvedValue({ items: [], nextAfterId: null });
    const res = await call(collectionHandler, 'GET', { validatedQuery: { limit: 25 } });
    expect(res._getJSONData()).toEqual({ data: [], next_cursor: null });
  });

  it('refuses a cursor that does not decode to an install position', async () => {
    await expect(
      call(collectionHandler, 'GET', {
        validatedQuery: { limit: 1, cursor: encodeCursor('v1.installed-apps', 'nope') },
      })
    ).rejects.toThrow('Invalid cursor');
    expect(service.list).not.toHaveBeenCalled();
  });

  it('revokes as the caller and returns the revoked record', async () => {
    service.revoke.mockResolvedValue({ app_id: 'a1', status: { state: 'revoked' } });
    const res = await call(revokeHandler, 'DELETE', { validatedParams: { appId: 'a1' } });
    expect(res._getStatusCode()).toBe(200);
    expect(service.revoke).toHaveBeenCalledWith(USER.id, 'a1', { kind: 'revoke' });
  });

  it('fetches the bundle as the caller', async () => {
    service.getBundle.mockResolvedValue({ bundle: {}, downloads: [], expires_at: 'x' });
    const res = await call(bundleHandler, 'GET', { validatedParams: { appId: 'a1' } });
    expect(res._getJSONData()).toEqual({ bundle: {}, downloads: [], expires_at: 'x' });
    expect(service.getBundle).toHaveBeenCalledWith(USER.id, 'a1', { kind: 'bundle' });
  });

  it('answers availability for the caller and the queried artifact', async () => {
    service.availability.mockResolvedValue({ available: true });
    const res = await call(availabilityHandler, 'GET', { validatedQuery: { artifact_id: 'art-1' } });
    expect(res._getJSONData()).toEqual({ available: true });
    expect(service.availability).toHaveBeenCalledWith(USER.id, 'art-1', { kind: 'install' });
  });
});
