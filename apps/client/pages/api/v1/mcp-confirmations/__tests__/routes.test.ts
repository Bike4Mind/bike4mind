import { createMocks } from 'node-mocks-http';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { contracts, svc } = vi.hoisted(() => ({
  contracts: [] as { operationId: string; auth: string; scopes?: readonly string[] }[],
  svc: {
    approveMcpConfirmation: vi.fn(),
    denyMcpConfirmation: vi.fn(),
    loadMcpConfirmation: vi.fn(),
    withdrawMcpConfirmation: vi.fn(),
    toMcpConfirmationResource: vi.fn((doc: { _id: string; status: string }) => ({ id: doc._id, status: doc.status })),
  },
}));

vi.mock('@server/middlewares/defineNextRoute', () => ({
  nextRouteForContract: (contract: (typeof contracts)[number]) => {
    contracts.push(contract);
    let handler: (req: unknown, res: unknown) => unknown = () => undefined;
    const register = (fn: typeof handler) => ((handler = fn), chain);
    const chain = Object.assign(async (req: unknown, res: unknown) => handler(req, res), {
      get: register,
      post: register,
      delete: register,
    });
    return chain;
  },
}));
vi.mock('@server/middlewares/dispatchByMethod', () => ({
  dispatchByMethod:
    (routes: Record<string, (req: unknown, res: unknown) => unknown>) => (req: { method: string }, res: unknown) =>
      routes[req.method](req, res),
}));
vi.mock('@bike4mind/server-utils/auth/sideAppRefusal', () => ({ recordSideAppRefusal: vi.fn() }));
vi.mock('@server/middlewares/perUserRateLimit', () => ({ perUserRateLimit: () => vi.fn() }));
vi.mock('@server/services/publish/executeMcpConfirmation', () => svc);

import index from '../[id]/index';
import approve from '../[id]/approve';
import deny from '../[id]/deny';

type Handler = (req: unknown, res: unknown) => Promise<void>;
const ID = '6f1c2a9e-3b7d-4c1e-9a0f-2d5b8e7c4a11';
const logger = {};

const call = async (handler: unknown, method: string, extra: Record<string, unknown> = {}) => {
  const { req, res } = createMocks({ method: method as never });
  Object.assign(req, { user: { id: 'user-1' }, validatedParams: { id: ID }, logger, ...extra });
  await (handler as Handler)(req, res);
  return res;
};

describe('/api/v1/mcp-confirmations/[id]', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    for (const fn of [
      svc.approveMcpConfirmation,
      svc.denyMcpConfirmation,
      svc.loadMcpConfirmation,
      svc.withdrawMcpConfirmation,
    ]) {
      fn.mockResolvedValue({ _id: ID, status: 'pending' });
    }
  });

  it('keeps approval and denial JWT-only and admits the candidate scopes for poll and withdrawal', () => {
    expect(contracts.map(c => [c.operationId, c.auth, c.scopes])).toEqual([
      [
        'getMcpConfirmation',
        'apiKeyOrJwt',
        ['artifacts:publish', 'ai:chat', 'ai:generate', 'functions:author', 'datalake:write'],
      ],
      [
        'withdrawMcpConfirmation',
        'apiKeyOrJwt',
        ['artifacts:publish', 'ai:chat', 'ai:generate', 'functions:author', 'datalake:write'],
      ],
      ['approveMcpConfirmation', 'jwtOnly', undefined],
      ['denyMcpConfirmation', 'jwtOnly', undefined],
    ]);
  });

  it('approve answers as the signed-in user', async () => {
    svc.approveMcpConfirmation.mockResolvedValue({ _id: ID, status: 'approved' });

    const res = await call(approve, 'POST');

    expect(svc.approveMcpConfirmation).toHaveBeenCalledWith(ID, 'user-1', logger);
    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toEqual({ id: ID, status: 'approved' });
  });

  it('deny answers as the signed-in user', async () => {
    await call(deny, 'POST');

    expect(svc.denyMcpConfirmation).toHaveBeenCalledWith(ID, 'user-1');
  });

  it('passes the authenticated key and its scopes to poll and withdrawal', async () => {
    const apiKeyInfo = { keyId: 'key-1', scopes: ['ai:chat'] };

    await call(index, 'GET', { apiKeyInfo });
    await call(index, 'DELETE', { apiKeyInfo });

    expect(svc.loadMcpConfirmation).toHaveBeenCalledWith(ID, { apiKeyInfo });
    expect(svc.withdrawMcpConfirmation).toHaveBeenCalledWith(ID, { apiKeyInfo });
  });

  it.each(['GET', 'DELETE'])('refuses a connected-app key on %s before loading or withdrawing', async method => {
    const apiKeyInfo = { keyId: 'key-1', scopes: ['ai:generate'], oauthExchangeClientId: 'connected-app' };
    const res = await call(index, method, { apiKeyInfo });

    expect(res._getStatusCode()).toBe(403);
    expect(svc.loadMcpConfirmation).not.toHaveBeenCalled();
    expect(svc.withdrawMcpConfirmation).not.toHaveBeenCalled();
  });

  it('a session polls and withdraws by its user', async () => {
    const res = await call(index, 'GET');
    await call(index, 'DELETE');

    expect(svc.loadMcpConfirmation).toHaveBeenCalledWith(ID, { userId: 'user-1' });
    expect(svc.withdrawMcpConfirmation).toHaveBeenCalledWith(ID, { userId: 'user-1' });
    expect(res._getJSONData()).toEqual({ id: ID, status: 'pending' });
  });
});
