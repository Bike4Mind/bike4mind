import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MCP_DCR_GLOBAL_PER_HOUR, MCP_DCR_PER_IP_PER_HOUR, MCP_DCR_UNUSED_TTL_SECONDS } from '@bike4mind/common';

/**
 * POST /api/oauth/register: RFC 7591 registration for MCP connectors, with the real rate limiter running over an
 * in-memory counter.
 */

const h = vi.hoisted(() => ({
  createDynamicConnector: vi.fn(),
  counters: new Map<string, number>(),
  ip: '203.0.113.7',
}));

type Req = { body: unknown; logger: { warn: () => void } };
type Res = { statusCode: number; body: unknown; headers: Record<string, unknown> };
type Middleware = (req: Req, res: Res, next: (err?: unknown) => void) => unknown;

// Runs the route's middlewares in order, as next-connect does, and answers an error the way baseApi's handler does.
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const middlewares: Middleware[] = [];
    const chain = {
      use: (mw: Middleware) => (middlewares.push(mw), chain),
      post: (fn: (req: Req, res: Res) => unknown) => async (req: Req, res: Res) => {
        for (const mw of middlewares) {
          let error: unknown;
          let called = false;
          await mw(req, res, err => ((error = err), (called = true)));
          // A middleware that answered itself never calls next, and the chain stops there.
          if (!called) return;
          if (error) {
            res.statusCode = (error as { statusCode?: number }).statusCode ?? 500;
            res.body = { error: (error as Error).message };
            return;
          }
        }
        return fn(req, res);
      },
    };
    return chain;
  },
}));
vi.mock('@bike4mind/server-utils/utils/ip', () => ({ getClientIp: () => h.ip }));
vi.mock('@bike4mind/database/models/infra/ops/CacheModel', () => ({
  cacheRepository: {
    tryIncrementWithinLimitFixedWindow: async (key: string, limit: number) => {
      const count = (h.counters.get(key) ?? 0) + 1;
      if (count > limit) return { success: false, expiresAt: new Date(Date.now() + 1000) };
      h.counters.set(key, count);
      return { success: true, expiresAt: new Date(Date.now() + 1000) };
    },
  },
}));
vi.mock('@bike4mind/database/models/auth/OAuthClientModel', () => ({
  oauthClientRepository: { createDynamicConnector: h.createDynamicConnector },
}));

import handler from '../register';

const call = async (body: unknown) => {
  const res: Res & {
    status: (n: number) => Res;
    json: (b: unknown) => Res;
    setHeader: (k: string, v: unknown) => void;
  } = {
    statusCode: 200,
    body: undefined,
    headers: {},
    status(n: number) {
      this.statusCode = n;
      return this;
    },
    json(b: unknown) {
      this.body = b;
      return this;
    },
    setHeader(k: string, v: unknown) {
      this.headers[k] = v;
    },
  };
  await (handler as unknown as (req: Req, res: Res) => Promise<void>)({ body, logger: { warn: () => {} } }, res);
  return res;
};

beforeEach(() => {
  h.counters.clear();
  h.ip = '203.0.113.7';
  h.createDynamicConnector.mockReset();
  h.createDynamicConnector.mockImplementation(async (p: { name: string; redirectUris: string[] }) => ({
    clientId: 'mcp_abc',
    name: p.name,
    redirectUris: p.redirectUris,
  }));
});

describe('POST /api/oauth/register', () => {
  it.each([
    ['ChatGPT', ['https://chatgpt.com/connector_platform_oauth_redirect']],
    ['Cursor', ['cursor://anysphere.cursor-mcp/oauth/callback']],
    ['VS Code', ['http://127.0.0.1:33418/', 'https://vscode.dev/redirect']],
    ['loopback', ['http://localhost:6274/oauth/callback']],
  ])('registers %s as verified', async (client_name, redirect_uris) => {
    const before = Date.now();
    const res = await call({ client_name, redirect_uris, token_endpoint_auth_method: 'none', logo_uri: 'https://x' });
    expect(res.statusCode).toBe(201);
    expect(res.headers['Cache-Control']).toBe('no-store');
    expect(res.body).toEqual({
      client_id: 'mcp_abc',
      client_id_issued_at: expect.any(Number),
      client_name,
      redirect_uris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    });
    expect(res.body).not.toHaveProperty('client_secret');
    const params = h.createDynamicConnector.mock.calls[0][0];
    expect(params).toMatchObject({ name: client_name, redirectUris: redirect_uris, verified: true });
    expect(params.expiresAt.getTime()).toBeGreaterThanOrEqual(before + MCP_DCR_UNUSED_TTL_SECONDS * 1000);
    expect(params.expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + MCP_DCR_UNUSED_TTL_SECONDS * 1000);
  });

  it('registers a client with any off-allowlist https redirect as unverified', async () => {
    const res = await call({ redirect_uris: ['cursor://a/cb', 'https://example.com/callback'] });
    expect(res.statusCode).toBe(201);
    expect(h.createDynamicConnector).toHaveBeenCalledWith(
      expect.objectContaining({ verified: false, name: 'MCP client' })
    );
  });

  it.each([['javascript:alert(1)'], ['http://example.com/cb'], ['claude://cb']])('refuses redirect %s', async uri => {
    const res = await call({ redirect_uris: ['cursor://a/cb', uri] });
    expect(res.statusCode).toBe(400);
    expect(res.body).toMatchObject({ error: 'invalid_redirect_uri' });
    expect(h.createDynamicConnector).not.toHaveBeenCalled();
  });

  it.each([[{}], [{ redirect_uris: ['cursor://a/cb'], token_endpoint_auth_method: 'client_secret_post' }]])(
    'refuses malformed metadata %o',
    async body => {
      const res = await call(body);
      expect(res.statusCode).toBe(400);
      expect(res.body).toMatchObject({ error: 'invalid_client_metadata' });
      expect(h.createDynamicConnector).not.toHaveBeenCalled();
    }
  );

  it('answers 429 once one IP passes its hourly limit', async () => {
    for (let i = 0; i < MCP_DCR_PER_IP_PER_HOUR; i++) {
      expect((await call({ redirect_uris: ['cursor://a/cb'] })).statusCode).toBe(201);
    }
    expect((await call({ redirect_uris: ['cursor://a/cb'] })).statusCode).toBe(429);
    h.ip = '198.51.100.9';
    expect((await call({ redirect_uris: ['cursor://a/cb'] })).statusCode).toBe(201);
  });

  it('answers 429 once all IPs together pass the global limit', async () => {
    for (let i = 0; i < MCP_DCR_GLOBAL_PER_HOUR; i++) {
      h.ip = `10.0.${Math.floor(i / 250)}.${i % 250}`;
      expect((await call({ redirect_uris: ['cursor://a/cb'] })).statusCode).toBe(201);
    }
    h.ip = '192.0.2.1';
    expect((await call({ redirect_uris: ['cursor://a/cb'] })).statusCode).toBe(429);
    expect(h.createDynamicConnector).toHaveBeenCalledTimes(MCP_DCR_GLOBAL_PER_HOUR);
  });

  it('does not charge the global limit for a refused registration', async () => {
    h.ip = '192.0.2.50';
    expect((await call({})).statusCode).toBe(400);
    expect((await call({ redirect_uris: ['claude://cb'] })).statusCode).toBe(400);
    expect([...h.counters.entries()].filter(([key]) => key.includes('global'))).toEqual([]);
    expect([...h.counters.values()]).toEqual([2]);
  });
});
