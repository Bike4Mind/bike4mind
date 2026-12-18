// @vitest-environment node
/**
 * Every route an MCP tool can reach is the OPERATIONS map in b4m-core/mcp-server/src/transport/operations.ts.
 * For each entry this resolves the route file and its contract, then fires a request through the route's real
 * default export (baseApi, apiKeyAuth and all) and checks the scope gate an MCP (`explicitScopeOnly`) key meets:
 * admitted with MCP_API_KEY_SCOPES, refused without the route's scope, and the route refuses an ordinary key that
 * lacks it, so the gate is the route's own and not just MCP confinement. Exceptions live in
 * ./mcpOperationScopeGateLedger.ts.
 *
 * "Admitted" is observed at apiKeyAnomalyDetection, the middleware baseApi installs right after apiKeyAuth; it is
 * replaced with a probe that ends the response, so no handler, rate limit or service runs.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import { existsSync, readdirSync, readFileSync } from 'fs';
import path from 'path';
import { createMocks } from 'node-mocks-http';
import { OPERATION_HANDLERS, OPTIONAL_ROUTE, STDIO_ONLY, resolveRouteLoader } from '../mcp/hosted/operationHandlers';

const { mockValidate, mockFindUser } = vi.hoisted(() => ({ mockValidate: vi.fn(), mockFindUser: vi.fn() }));

const ADMITTED = 299;

vi.mock('@server/middlewares/apiKeyAnomalyDetection', () => ({
  apiKeyAnomalyDetection: () => (_req: unknown, res: { status(code: number): { end(): void } }) =>
    res.status(ADMITTED).end(),
}));
vi.mock('@bike4mind/server-utils/utils/apiKeyTrust', () => ({
  resolveUntrustedKeyLimits: async (_owner: unknown, key: { rateLimit: unknown }) => ({
    rateLimit: key.rateLimit,
    ownerUntrusted: false,
  }),
}));
vi.mock('@bike4mind/server-utils/utils/analyticsLog', () => ({
  logEvent: vi.fn().mockResolvedValue(undefined),
  logEventSafe: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@bike4mind/services', async orig => {
  const actual = await orig<Record<string, unknown>>();
  return {
    ...actual,
    userApiKeyService: {
      ...(actual.userApiKeyService as object),
      validateUserApiKey: (...a: unknown[]) => mockValidate(...a),
    },
  };
});
// The request path imports these per file (baseApi, apiKeyAuth), so the barrel mocks below do not reach them.
vi.mock('@bike4mind/database/connect', () => ({ connectDB: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@bike4mind/services/userApiKeyService/validate', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  validateUserApiKey: (...a: unknown[]) => mockValidate(...a),
}));
vi.mock('@bike4mind/database/models/auth/UserModel', async orig => {
  const actual = await orig<Record<string, unknown>>();
  const RealUser = actual.User as Record<string, unknown>;
  return {
    ...actual,
    User: Object.assign(Object.create(RealUser), { findById: (...a: unknown[]) => mockFindUser(...a) }),
  };
});
vi.mock('@bike4mind/database', async orig => {
  const actual = await orig<Record<string, unknown>>();
  const RealUser = actual.User as Record<string, unknown>;
  return {
    ...actual,
    connectDB: vi.fn().mockResolvedValue(undefined),
    User: Object.assign(Object.create(RealUser), { findById: (...a: unknown[]) => mockFindUser(...a) }),
    userRepository: { findById: (...a: unknown[]) => mockFindUser(...a) },
  };
});

import { ApiKeyScope, CONTRACTS, MCP_API_KEY_SCOPES, type ApiKeyScopeValue } from '@bike4mind/common';
import { OPERATIONS } from '@bike4mind/mcp-server';
import {
  MCP_KEY_REFUSED,
  OPTIONAL_ROUTES,
  PENDING_ROUTES,
  PUBLIC_OPERATIONS,
  STDIO_ONLY_OPERATIONS,
} from './mcpOperationScopeGateLedger';

const PAGES_API = path.resolve(__dirname, '../../pages');
const USER_ID = '65a000000000000000000001';

type Operation = { name: string; method: string; path: string; sdkOperationId?: string };
const operations: Operation[] = Object.entries(OPERATIONS).map(([name, def]) => ({ name, ...def }));

/** `/api/v1/x/{id}/y` -> pages/api/v1/x/[id]/y.ts, else .../y/index.ts. */
function routeFile(apiPath: string): string | undefined {
  const base = path.join(PAGES_API, apiPath.replace(/\{(\w+)\}/g, '[$1]'));
  return [`${base}.ts`, path.join(base, 'index.ts')].find(existsSync);
}

/** Every route file that serves apiPath under any `[param]` names, so a renamed parameter still matches. */
function routeFilesAnyParam(apiPath: string): string[] {
  const segments = apiPath.split('/').filter(Boolean);
  const names = (dir: string, seg: string): string[] =>
    !/^\{\w+\}$/.test(seg)
      ? [seg]
      : existsSync(dir)
        ? [...new Set(readdirSync(dir).map(e => e.replace(/\.ts$/, '')))].filter(e => /^\[\w+\]$/.test(e))
        : [];
  let dirs = [PAGES_API];
  for (const seg of segments.slice(0, -1)) dirs = dirs.flatMap(d => names(d, seg).map(n => path.join(d, n)));
  const last = segments[segments.length - 1];
  return dirs
    .flatMap(d => names(d, last).flatMap(n => [path.join(d, `${n}.ts`), path.join(d, n, 'index.ts')]))
    .filter(existsSync);
}

const pathShape = (p: string) => p.replace(/\{\w+\}/g, '{}');

const contractFor = (op: Operation) => CONTRACTS.find(c => c.method.toUpperCase() === op.method && c.path === op.path);

function withKey(scopes: readonly ApiKeyScopeValue[], explicitScopeOnly: boolean) {
  mockValidate.mockResolvedValue({
    isValid: true,
    keyId: 'k1',
    userId: USER_ID,
    scopes: [...scopes],
    explicitScopeOnly,
    createdAt: new Date(),
    rateLimit: { requestsPerMinute: 60, requestsPerDay: 1000 },
  });
}

async function fire(op: Operation) {
  const params: Record<string, string> = {};
  // Distinct ids per parameter, so logs resolve the route template unambiguously.
  const url = op.path.replace(
    /\{(\w+)\}/g,
    (_, name: string) => (params[name] = `5b1f6a0e00000000000000a${Object.keys(params).length}`)
  );
  const route = OPERATION_HANDLERS[op.name as keyof typeof OPERATION_HANDLERS];
  const handler = (
    op.name === 'sendChatMessage' && typeof route === 'function'
      ? (await route()).default
      : (await import(/* @vite-ignore */ routeFile(op.path)!)).default
  ) as (req: unknown, res: unknown) => Promise<void>;
  const { req, res } = createMocks(
    {
      method: op.method,
      url,
      query: params,
      body: {},
      headers: { 'x-api-key': 'sk-test-valid-key', 'content-type': 'application/json' },
    } as never,
    { eventEmitter: EventEmitter }
  );
  await handler(req, res);
  return res;
}

const TOOLSETS_DIR = path.resolve(__dirname, '../../../../b4m-core/mcp-server/src/toolsets');

const toolsetSources = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const file = path.join(dir, entry.name);
    return entry.isDirectory() ? toolsetSources(file) : /(?<!\.test)\.ts$/.test(entry.name) ? [file] : [];
  });

const reachable = operations.filter(
  op => !(op.name in PENDING_ROUTES) && !(op.name in OPTIONAL_ROUTES) && !(op.name in STDIO_ONLY_OPERATIONS)
);
const keyed = reachable.filter(op => !(op.name in PUBLIC_OPERATIONS));

beforeEach(() => {
  vi.clearAllMocks();
  mockFindUser.mockResolvedValue({ id: USER_ID, _id: USER_ID, groups: [], isBanned: false, disputePending: false });
});

describe('MCP operation map: static', () => {
  it.each(reachable.map(op => [op.name, op] as const))('%s has a route file and a matching contract', (_, op) => {
    expect(routeFile(op.path), `no route file under pages for ${op.path}`).toBeDefined();
    const contract = contractFor(op);
    expect(contract, `no contract for ${op.method} ${op.path}`).toBeDefined();
    if (op.sdkOperationId) expect(contract!.operationId).toBe(op.sdkOperationId);
    expect(
      contract!.auth === 'public',
      `${op.name}: a public contract must be in PUBLIC_OPERATIONS, and a listed one must be public`
    ).toBe(op.name in PUBLIC_OPERATIONS);
  });

  it.each(keyed.map(op => [op.name, op] as const))('%s declares a scope and accepts an API key', (_, op) => {
    const contract = contractFor(op)!;
    expect(contract.auth, `${op.name} is jwtOnly, so no MCP key can call it`).not.toBe('jwtOnly');
    expect(contract.scopes ?? [], `${op.name} declares no scope`).not.toHaveLength(0);
  });

  it('ledgers are sorted, reasoned, name a real operation and are not stale', () => {
    for (const ledger of [PENDING_ROUTES, PUBLIC_OPERATIONS, MCP_KEY_REFUSED, OPTIONAL_ROUTES, STDIO_ONLY_OPERATIONS]) {
      const names = Object.keys(ledger);
      expect(names).toEqual([...names].sort());
      for (const name of names) {
        expect(ledger[name].trim(), name).not.toBe('');
        expect(OPERATIONS, name).toHaveProperty(name);
      }
    }
    for (const name of Object.keys(PENDING_ROUTES)) {
      const op = operations.find(o => o.name === name)!;
      const stale = `${name} has a route or contract now: remove it from PENDING_ROUTES`;
      expect(routeFilesAnyParam(op.path), stale).toEqual([]);
      const landed = CONTRACTS.filter(
        c => c.method.toUpperCase() === op.method && pathShape(c.path) === pathShape(op.path)
      );
      expect(
        landed.map(c => c.path),
        stale
      ).toEqual([]);
    }
    for (const name of Object.keys(OPTIONAL_ROUTES)) {
      expect(OPERATION_HANDLERS[name as keyof typeof OPERATION_HANDLERS], name).toBe(OPTIONAL_ROUTE);
      expect(name in PENDING_ROUTES, `${name} is both optional and pending`).toBe(false);
      const op = operations.find(o => o.name === name)!;
      const file = routeFile(op.path);
      // generate-premium-glue.mjs writes add-on stubs only under pages/api/premium-*/: a linked add-on, whose
      // generated loader map must then serve this op's path.
      if (file && path.relative(path.join(PAGES_API, 'api'), file).startsWith('premium-')) {
        expect(typeof resolveRouteLoader(name as keyof typeof OPERATION_HANDLERS), name).toBe('function');
      } else {
        expect(file, `${name} has a route in this tree now: remove it from OPTIONAL_ROUTES`).toBeUndefined();
      }
    }
    const toolSource = toolsetSources(TOOLSETS_DIR)
      .map(file => readFileSync(file, 'utf8'))
      .join('\n');
    for (const name of Object.keys(STDIO_ONLY_OPERATIONS)) {
      expect(OPERATION_HANDLERS[name as keyof typeof OPERATION_HANDLERS], name).toBe(STDIO_ONLY);
      expect(name in PENDING_ROUTES || name in OPTIONAL_ROUTES, `${name} is in two ledgers`).toBe(false);
      const op = operations.find(o => o.name === name)!;
      expect(
        routeFile(op.path),
        `${name} has a route in this tree now: remove it from STDIO_ONLY_OPERATIONS`
      ).toBeUndefined();
      expect(toolSource, `no tool calls ${name} any more: remove it from STDIO_ONLY_OPERATIONS`).toContain(`'${name}'`);
    }
    for (const [name, handler] of Object.entries(OPERATION_HANDLERS)) {
      expect(handler === STDIO_ONLY, `${name} is STDIO_ONLY but not in STDIO_ONLY_OPERATIONS`).toBe(
        name in STDIO_ONLY_OPERATIONS
      );
    }
    for (const name of Object.keys(MCP_KEY_REFUSED)) {
      const scopes = contractFor(operations.find(o => o.name === name)!)?.scopes ?? [];
      expect(
        scopes.some(s => MCP_API_KEY_SCOPES.includes(s as ApiKeyScope)),
        `${name} is reachable by an MCP key now: remove it from MCP_KEY_REFUSED`
      ).toBe(false);
    }
  });
});

describe('MCP operation map: the route chain', () => {
  // The first route import loads the whole baseApi graph; pay it once here, not inside one case's timeout.
  beforeAll(async () => {
    const files = keyed.map(op => routeFile(op.path)).filter((f): f is string => !!f);
    await Promise.all(files.map(f => import(/* @vite-ignore */ f)));
  }, 60_000);

  it.each(keyed.map(op => [op.name, op] as const))(
    '%s admits an MCP key only through a declared scope',
    async (_, op) => {
      const declared = (contractFor(op)!.scopes ?? []) as ApiKeyScopeValue[];

      withKey(MCP_API_KEY_SCOPES, true);
      const full = await fire(op);
      if (op.name in MCP_KEY_REFUSED) {
        expect(full._getStatusCode(), op.name).toBe(403);
      } else {
        expect(full._getStatusCode(), `${op.name}: an MCP key holding its scope was not admitted`).toBe(ADMITTED);
      }

      const without = MCP_API_KEY_SCOPES.filter(s => !declared.includes(s));
      withKey(without, true);
      const refused = await fire(op);
      expect(refused._getStatusCode(), `${op.name}: an MCP key without its scope got through`).toBe(403);
      expect(refused._getJSONData().required_scopes, op.name).toEqual(declared);

      // An ordinary key is refused too, so the gate is the route's declared scope and not only MCP confinement.
      // Picked by hand: some scopes open more than their name (admin:*, ai:generate, me:read on scope-less routes).
      const unrelated = [ApiKeyScope.READ_FILES, ApiKeyScope.WRITE_FILES, ApiKeyScope.READ_NOTEBOOKS].find(
        s => !declared.includes(s)
      );
      expect(unrelated, `${op.name} declares every candidate unrelated scope: add another`).toBeDefined();
      withKey([unrelated!], false);
      const ordinary = await fire(op);
      expect(ordinary._getStatusCode(), `${op.name}: the route does not enforce its scope`).toBe(403);
      expect(ordinary._getJSONData().required_scopes, op.name).toEqual(declared);
    }
  );
});
