import { vi } from 'vitest';
import { parseToolsets } from '@bike4mind/mcp-server';
import { B4mApiClient } from '../mcp/b4mApiClient';
import type { Surface } from '../mcp/server';

/** A `mcp serve` surface built without the network: no caller read, default toolsets unless overridden. */
export const surfaceFor = (
  scopes: readonly string[] | 'all' = 'all',
  over: Partial<Surface> = {},
  baseUrl = 'http://localhost:3000'
): Surface => ({
  readOnly: false,
  cliTools: true,
  withheld: [],
  ctx: {
    transport: { call: vi.fn() },
    blobs: { resolve: vi.fn(), get: vi.fn(), put: vi.fn() },
    kind: 'stdio',
    scopes,
    toolsets: parseToolsets(undefined),
    waitBudgetSeconds: 900,
    baseUrl,
  },
  ...over,
});

/**
 * Answers the startup GET /api/v1/me through B4mApiClient's authorized fetch: `scopes` becomes the
 * X-Api-Key-Scopes header (omit for a stored login), `isAdmin` the body's is_admin. Every other call 404s.
 */
export const stubCaller = (me: { scopes?: readonly string[]; isAdmin?: boolean; status?: number } | Error = {}) => {
  const fetchMock = vi.fn(async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.endsWith('/api/v1/me')) return new Response(null, { status: 404 });
    if (me instanceof Error) throw me;
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (me.scopes) headers['x-api-key-scopes'] = me.scopes.join(',');
    const body = me.isAdmin === undefined ? {} : { is_admin: me.isAdmin };
    return new Response(JSON.stringify(body), { status: me.status ?? 200, headers });
  });
  // Typed as a plain value: vitest only offers getter spies on non-function members.
  const proto = B4mApiClient.prototype as unknown as Record<'authorizedFetch', unknown>;
  vi.spyOn(proto, 'authorizedFetch', 'get').mockReturnValue(fetchMock);
  return fetchMock;
};
