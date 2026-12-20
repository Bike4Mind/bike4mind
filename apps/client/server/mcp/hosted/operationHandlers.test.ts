import { existsSync } from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { OPERATIONS } from '@bike4mind/mcp-server';
import { OPTIONAL_ROUTES, PENDING_ROUTES, STDIO_ONLY_OPERATIONS } from '../../__tests__/mcpOperationScopeGateLedger';
import {
  OPERATION_HANDLERS,
  OPTIONAL_ROUTE,
  STDIO_ONLY,
  resolveRouteLoader,
  routeBodyLimit,
} from './operationHandlers';

const PAGES_API = path.resolve(__dirname, '../../../pages');

/** Same resolver as mcpOperationScopeGate.test.ts: `/api/v1/x/{id}` -> pages/api/v1/x/[id].ts, else .../index.ts. */
function routeFile(apiPath: string): string | undefined {
  const base = path.join(PAGES_API, apiPath.replace(/\{(\w+)\}/g, '[$1]'));
  return [`${base}.ts`, path.join(base, 'index.ts')].find(existsSync);
}

const entries = Object.entries(OPERATION_HANDLERS);

describe('OPERATION_HANDLERS', () => {
  it('covers exactly the OPERATIONS map, with null only for pending routes and OPTIONAL_ROUTE only for optional ones', () => {
    expect(Object.keys(OPERATION_HANDLERS).sort()).toEqual(Object.keys(OPERATIONS).sort());
    const pending = entries.filter(([, load]) => load === null).map(([name]) => name);
    expect(pending.sort()).toEqual(Object.keys(PENDING_ROUTES).sort());
    const optional = entries.filter(([, load]) => load === OPTIONAL_ROUTE).map(([name]) => name);
    expect(optional.sort()).toEqual(Object.keys(OPTIONAL_ROUTES).sort());
    const stdioOnly = entries.filter(([, load]) => load === STDIO_ONLY).map(([name]) => name);
    expect(stdioOnly.sort()).toEqual(Object.keys(STDIO_ONLY_OPERATIONS).sort());
  });

  it.each(
    entries.filter(
      (entry): entry is [string, () => Promise<{ default: unknown }>] =>
        typeof entry[1] === 'function' && entry[0] !== 'sendChatMessage'
    )
  )(
    '%s loads the route file its OPERATIONS path names',
    async (name, load) => {
      const file = routeFile(OPERATIONS[name as keyof typeof OPERATIONS].path);
      expect(file, name).toBeDefined();
      const loaded = await load();
      const direct = await import(/* @vite-ignore */ file!);
      expect(typeof loaded.default, name).toBe('function');
      expect(loaded.default, name).toBe(direct.default);
      expect(() => routeBodyLimit(loaded), name).not.toThrow();
    },
    60_000
  );
});

describe('resolveRouteLoader', () => {
  it('resolves an optional route by its OPERATIONS path, absent when the deployment does not link it', () => {
    const load = async () => ({ default: () => undefined });
    expect(resolveRouteLoader('getBobRun', OPERATION_HANDLERS, {})).toBe('absent');
    expect(resolveRouteLoader('getBobRun', OPERATION_HANDLERS, { [OPERATIONS.getBobRun.path]: load })).toBe(load);
    expect(resolveRouteLoader('getMe', { getMe: null })).toBe('pending');
    expect(resolveRouteLoader('getMe')).toBe(OPERATION_HANDLERS.getMe);
    expect(resolveRouteLoader('createSessionTurn')).toBe(STDIO_ONLY);
  });
});

describe('sendChatMessage', () => {
  it('loads the hosted chat turn route, not the deprecated pages route, with the same body limit', async () => {
    const loaded = await OPERATION_HANDLERS.sendChatMessage();
    const hosted = await import('./sendChatMessageRoute');
    const pages = await import('@pages/api/chat');
    expect(typeof loaded.default).toBe('function');
    expect(loaded.default).toBe(hosted.default);
    expect(loaded.default).not.toBe(pages.default);
    expect(routeBodyLimit(loaded)).toBe(routeBodyLimit(pages));
  }, 60_000);
});

describe('routeBodyLimit', () => {
  it("reads a route's bodyParser.sizeLimit in Next's 1024-based units, defaulting to 1mb", () => {
    expect(routeBodyLimit({})).toBe(1024 ** 2);
    expect(routeBodyLimit({ config: { api: { bodyParser: true } } })).toBe(1024 ** 2);
    expect(routeBodyLimit({ config: { api: { bodyParser: { sizeLimit: '256kb' } } } })).toBe(256 * 1024);
    expect(routeBodyLimit({ config: { api: { bodyParser: { sizeLimit: '1.5MB' } } } })).toBe(1.5 * 1024 ** 2);
    expect(routeBodyLimit({ config: { api: { bodyParser: { sizeLimit: 500 } } } })).toBe(500);
    expect(routeBodyLimit({ config: { api: { bodyParser: false } } })).toBeUndefined();
    expect(() => routeBodyLimit({ config: { api: { bodyParser: { sizeLimit: 'lots' } } } })).toThrow(/Unparseable/);
  });
});
