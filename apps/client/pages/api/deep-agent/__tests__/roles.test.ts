import { beforeAll, describe, expect, it, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';
import { registerToolbelts, type ToolbeltProfile } from '@bike4mind/agents';

const { baseApiOptions } = vi.hoisted(() => ({ baseApiOptions: [] as unknown[] }));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: (options?: unknown) => {
    baseApiOptions.push(options);
    const h: Record<string, (req: unknown, res: unknown) => unknown> = {};
    const chain = Object.assign(
      async (req: unknown, res: unknown) => h[(req as { method?: string }).method ?? 'GET']?.(req, res),
      {
        use: () => chain,
        get: (...fns: ((req: unknown, res: unknown) => unknown)[]) => ((h.GET = fns[fns.length - 1]), chain),
      }
    );
    return chain;
  },
}));
vi.mock('@bike4mind/server-utils/middlewares/rateLimit', () => ({ rateLimit: () => () => undefined }));
vi.mock('@bike4mind/server-utils/deepAgent/contributedToolbelts', () => ({}));

import handler from '../roles';

const call = async (user: unknown) => {
  const { req, res } = createMocks({ method: 'GET' });
  (req as Record<string, unknown>).user = user;
  await (handler as unknown as (req: unknown, res: unknown) => Promise<void>)(req, res);
  return res;
};

beforeAll(() => {
  registerToolbelts([
    {
      role: 'acme-role',
      description: 'Acme contributed role',
      enabledToolNames: ['web_search'],
      maxIterations: 4,
      maxTotalTokens: 10_000,
      temperature: 0.2,
      codeExecute: false,
    },
    {
      role: 'r'.repeat(121),
      description: 'role longer than spin and missions accept',
      enabledToolNames: [],
      maxIterations: 1,
      maxTotalTokens: 1_000,
      temperature: 0,
      codeExecute: false,
    },
    {
      role: 'odd-description',
      description: { text: 'not a string' },
      enabledToolNames: [],
      maxIterations: 1,
      maxTotalTokens: 1_000,
      temperature: 0,
      codeExecute: false,
    } as unknown as ToolbeltProfile,
    {
      role: 'default',
      description: 'contributed redefinition',
      enabledToolNames: [],
      maxIterations: 1,
      maxTotalTokens: 1_000,
      temperature: 0,
      codeExecute: false,
    },
  ]);
});

describe('GET /api/deep-agent/roles', () => {
  it('keeps the route off the API-key surface', () => {
    expect(baseApiOptions).toEqual([{ auth: 'jwtOnly' }]);
  });

  it('lists built-in roles first, then contributed ones, without duplicates', async () => {
    const res = await call({ id: 'admin-1', isAdmin: true });

    expect(res._getStatusCode()).toBe(200);
    const { roles } = res._getJSONData() as { roles: { role: string; description: string }[] };
    expect(roles.map(r => r.role)).toEqual(['default', 'paper-repro', 'acme-role', 'odd-description']);
    expect(roles[2]).toEqual({ role: 'acme-role', description: 'Acme contributed role' });
    expect(roles[0].description).not.toBe('contributed redefinition');
  });

  it('omits a role longer than spin and missions accept', async () => {
    const res = await call({ id: 'admin-1', isAdmin: true });

    const { roles } = res._getJSONData() as { roles: { role: string }[] };
    expect(roles.every(r => r.role.length <= 120)).toBe(true);
  });

  it('serves an empty description when a contributed one is not a string', async () => {
    const res = await call({ id: 'admin-1', isAdmin: true });

    const { roles } = res._getJSONData() as { roles: { role: string; description: unknown }[] };
    expect(roles.find(r => r.role === 'odd-description')).toEqual({ role: 'odd-description', description: '' });
  });

  it('returns only role and description, never tool names or budgets', async () => {
    const res = await call({ id: 'admin-1', isAdmin: true });

    const { roles } = res._getJSONData() as { roles: Record<string, unknown>[] };
    for (const role of roles) expect(Object.keys(role).sort()).toEqual(['description', 'role']);
  });

  it('serves a developer-tagged user', async () => {
    const res = await call({ id: 'dev-1', tags: ['Developer'] });

    expect(res._getStatusCode()).toBe(200);
  });

  it('refuses a user without admin or developer access', async () => {
    const res = await call({ id: 'user-1', tags: ['beta'] });

    expect(res._getStatusCode()).toBe(403);
  });

  it('refuses an unauthenticated request', async () => {
    const res = await call(undefined);

    expect(res._getStatusCode()).toBe(401);
  });
});
