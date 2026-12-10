import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  analyzeRouteSource,
  buildScopeTable,
  contractIndexFromOpenApi,
  extractApiPaths,
  formatCallerPath,
  inventorySummary,
  isFallbackRoute,
  isInsideRepo,
  isOverlayCallerPath,
  matchCallerPath,
  reexportedDefault,
  renderInventoryMarkdown,
  routeFromFile,
  routeMatchers,
  type ContractIndex,
  type RouteRecord,
} from './apiRouteInventory';

const scopeTable = buildScopeTable({
  'UserApiKeyTypes.ts': `export enum ApiKeyScope { READ_PROJECTS = 'projects:read', WRITE_PROJECTS = 'projects:write', ADMIN = 'admin:*' }`,
  'projectScopes.ts': `
    export const PROJECTS_READ_SCOPES: ApiKeyScope[] = [ApiKeyScope.READ_PROJECTS];
    export const PROJECTS_READ_OR_WRITE_SCOPES = [...PROJECTS_READ_SCOPES, ApiKeyScope.WRITE_PROJECTS] as const;
  `,
});
const permissionTable = buildScopeTable({
  'adminPermissions.ts': `
    export const CREDITS_PAGE_READ = ['support:read', 'credits:adjust'] as const satisfies readonly AdminPermissionId[];
    export const CREDITS_ANALYTICS_READ = [...CREDITS_PAGE_READ, 'analytics:read'] as const;
  `,
});
const noContracts: ContractIndex = new Map();

const analyze = (text: string, route = '/api/thing', contracts = noContracts, exportName?: string) =>
  analyzeRouteSource('route.ts', text, route, scopeTable, contracts, exportName);

describe('routeFromFile', () => {
  it('maps a pages/api file to its URL path', () => {
    expect(routeFromFile('apps/client/pages/api/sessions/[id]/index.ts')).toBe('/api/sessions/[id]');
    expect(routeFromFile('apps/client/pages/api/chat.ts')).toBe('/api/chat');
    expect(routeFromFile('apps/client/pages/api/x/[id]/data/[dataId].tsx')).toBe('/api/x/[id]/data/[dataId]');
  });

  it('skips tests, which Next would otherwise serve as routes', () => {
    expect(routeFromFile('apps/client/pages/api/__tests__/chat.test.ts')).toBeNull();
    expect(routeFromFile('apps/client/pages/api/chat.test.ts')).toBeNull();
  });
});

describe('analyzeRouteSource', () => {
  it('reads baseApi defaults as JWT-or-API-key with the registered verbs', () => {
    const result = analyze(`const handler = baseApi().get<Req<X>>(a).post(b); export default handler;`);
    expect(result).toEqual({
      methods: ['GET', 'POST'],
      acceptsAnyMethod: false,
      auth: ['jwt+key'],
      scopes: [],
      contracted: false,
    });
  });

  it('reads the auth option', () => {
    expect(analyze(`baseApi({ auth: 'jwtOnly' }).get(a)`).auth).toEqual(['jwt']);
    expect(analyze(`baseApi({ auth: false }).get(a)`).auth).toEqual(['handler']);
    expect(analyze(`import { optionalAuth } from 'x'; baseApi({ auth: false }).use(optionalAuth).get(a)`).auth).toEqual(
      ['optional']
    );
    expect(analyze(`baseApi({ auth: !isDev }).get(a)`).auth).toEqual(['unknown']);
  });

  it('treats adminApi as baseApi plus the implicit admin scope', () => {
    const base = `adminApi({ adminPermissions: { GET: 'settings:manage' } })`;
    const defaults = analyze(`${base}.get(a)`);
    expect(defaults.auth).toEqual(['jwt+key']);
    expect(defaults.scopes).toEqual(['admin:*']);
    expect(defaults.methods).toEqual(['GET']);
    // jwtOnly refuses every key, so no scope is accepted.
    expect(analyze(`adminApi({ auth: 'jwtOnly', adminPermissions: { GET: 'settings:manage' } }).get(a)`)).toMatchObject(
      {
        auth: ['jwt'],
        scopes: [],
      }
    );
    expect(
      analyze(`adminApi({ requiredScopes: [ApiKeyScope.ADMIN], adminPermissions: { GET: 'settings:manage' } }).get(a)`)
        .scopes
    ).toEqual(['admin:*']);
  });

  it('reads the permission each adminApi verb declares', () => {
    expect(analyze(`adminApi({ adminPermissions: { POST: 'credits:adjust' } }).post(a)`).permissions).toEqual([
      { method: 'POST', requirement: 'credits:adjust' },
    ]);
    expect(
      analyze(`adminApi({ adminPermissions: { GET: ['support:read', 'credits:adjust'], POST: 'credits:adjust' } })`)
        .permissions
    ).toEqual([
      { method: 'GET', requirement: 'support:read | credits:adjust' },
      { method: 'POST', requirement: 'credits:adjust' },
    ]);
    expect(analyze(`adminApi({ adminPermissions: { GET: SETTINGS_PAGE_READ } }).get(a)`).permissions).toEqual([
      { method: 'GET', requirement: '?' },
    ]);
    expect(
      analyzeRouteSource(
        'route.ts',
        `adminApi({ adminPermissions: { GET: CREDITS_ANALYTICS_READ, POST: [...CREDITS_PAGE_READ, UNKNOWN] } }).get(a)`,
        '/api/thing',
        permissionTable,
        noContracts
      ).permissions
    ).toEqual([
      { method: 'GET', requirement: 'support:read | credits:adjust | analytics:read' },
      { method: 'POST', requirement: 'support:read | credits:adjust | ?' },
    ]);
    expect(analyze(`adminApi({ adminPermissions }).get(a)`).permissions).toEqual([{ method: '*', requirement: '?' }]);
    expect(analyze(`baseApi({ requiredScopes: [ApiKeyScope.ADMIN] }).get(a)`).permissions).toBeUndefined();
  });

  it('resolves inline, imported and spread scope arrays to scope strings', () => {
    expect(analyze(`baseApi({ requiredScopes: [ApiKeyScope.ADMIN] }).get(a)`).scopes).toEqual(['admin:*']);
    expect(analyze(`baseApi({ requiredScopes: PROJECTS_READ_OR_WRITE_SCOPES }).get(a)`).scopes).toEqual([
      'projects:read',
      'projects:write',
    ]);
  });

  it('keeps an unresolvable scope visible instead of dropping it', () => {
    expect(analyze(`baseApi({ requiredScopes: SOMEWHERE_ELSE }).get(a)`).scopes).toEqual(['?SOMEWHERE_ELSE']);
  });

  it('reads options passed as a same-file constant', () => {
    const result = analyze(`const OPTIONS = { requiredScopes: [ApiKeyScope.ADMIN] }; baseApi(OPTIONS).get(a);`);
    expect(result.auth).toEqual(['jwt+key']);
    expect(result.scopes).toEqual(['admin:*']);
  });

  it('follows verbs registered on a bound router name, but not on unrelated objects', () => {
    const result = analyze(`
      const router = baseApi();
      const cache = new Map();
      router.put(async () => { cache.get('k'); cache.delete('k'); });
      export default router;
    `);
    expect(result.methods).toEqual(['PUT']);
  });

  it('flags a use()-only router as accepting any method', () => {
    expect(analyze(`export default baseApi().use(asyncHandler(a));`)).toMatchObject({
      methods: [],
      acceptsAnyMethod: true,
    });
  });

  it('reads raw handler verbs from req.method checks only', () => {
    const result = analyze(`
      /** Accepts POST from the docs example. */
      const ALLOWED = ['GET', 'HEAD'];
      export default async function handler(req, res) {
        if (!ALLOWED.includes(req.method)) return res.status(405).end();
        await fetch(url, { method: 'PUT' });
      }
    `);
    expect(result).toMatchObject({ methods: ['GET'], acceptsAnyMethod: false, auth: ['handler'] });
    expect(
      analyze(`export default function h(req, res) { switch (req.method) { case 'DELETE': break; } }`).methods
    ).toEqual(['DELETE']);
  });

  it('distinguishes a raw handler with no method check from one built by an imported factory', () => {
    expect(analyze(`export default function h(req, res) { res.send(html); }`)).toMatchObject({
      acceptsAnyMethod: true,
    });
    expect(analyze(`export default createSpecHandler(load);`)).toMatchObject({ methods: [], acceptsAnyMethod: false });
  });

  it('takes a contracted route its auth and scopes from the OpenAPI operations it serves', () => {
    const contracts = contractIndexFromOpenApi({
      paths: {
        '/api/v1/things/{id}': {
          get: { security: [{ bearerAuth: [] }, { apiKeyAuth: [] }], 'x-required-scopes': ['things:read'] },
          delete: { security: [{ bearerAuth: [] }, { apiKeyAuth: [] }], 'x-required-scopes': ['things:write'] },
          put: { security: [] },
        },
      },
    });
    const result = analyze(
      `
      const getHandler = nextRouteForContract(getThingContract).get(a);
      const deleteHandler = nextRouteForContract(deleteThingContract).delete(b);
      export default dispatchByMethod({ GET: getHandler, DELETE: deleteHandler });
    `,
      '/api/v1/things/[thing_id]',
      contracts
    );
    expect(result).toEqual({
      methods: ['GET', 'DELETE'],
      acceptsAnyMethod: false,
      auth: ['jwt+key'],
      scopes: ['things:read', 'things:write'],
      methodScopes: [
        { methods: ['GET'], scopes: ['things:read'] },
        { methods: ['DELETE'], scopes: ['things:write'] },
      ],
      contracted: true,
    });
  });

  it('narrows to one named router when an alias re-exports it', () => {
    const text = `
      const listRoute = nextRouteForContract(listContract).get(a);
      export const createRoute = baseApi({ auth: 'jwtOnly' }).post(b);
      export default dispatchByMethod({ GET: listRoute, POST: createRoute });
    `;
    expect(analyze(text, '/api/v1/things', noContracts, 'createRoute')).toMatchObject({
      methods: ['POST'],
      auth: ['jwt'],
      contracted: false,
    });
  });
});

describe('reexportedDefault', () => {
  it('finds a default or renamed default re-export from a relative module', () => {
    expect(reexportedDefault('a.ts', `export { default } from '../../v1/quests/[id]';`)).toEqual({
      specifier: '../../v1/quests/[id]',
      exportName: 'default',
    });
    expect(reexportedDefault('a.ts', `export { createSessionRouter as default } from '../v1/sessions';`)).toEqual({
      specifier: '../v1/sessions',
      exportName: 'createSessionRouter',
    });
  });

  it('ignores files that define their own handler or re-export from a package', () => {
    expect(reexportedDefault('a.ts', `export default baseApi().get(a);`)).toBeNull();
    expect(reexportedDefault('a.ts', `export { default } from '@bike4mind/premium-x/api';`)).toBeNull();
  });
});

describe('extractApiPaths', () => {
  const paths = (text: string) => extractApiPaths('caller.ts', text).map(formatCallerPath);

  it('reads string and template literals, with interpolations as parameters', () => {
    expect(paths(`api.get('/api/sessions'); api.post(\`/api/sessions/\${id}/clone\`);`)).toEqual([
      '/api/sessions',
      '/api/sessions/:param/clone',
    ]);
  });

  it('strips query strings, including one appended as a value', () => {
    expect(paths(`api.get(\`/api/files?page=\${page}\`); api.get(\`/api/files\${query}\`);`)).toEqual([
      '/api/files',
      '/api/files',
    ]);
  });

  it('resolves a same-file base constant and string concatenation', () => {
    expect(
      paths(`const BASE = '/api/admin/rules'; api.put(\`\${BASE}/\${id}\`); api.get('/api/users/' + id);`)
    ).toEqual(['/api/admin/rules', '/api/admin/rules/:param', '/api/users/:param']);
  });

  it('ignores prefix checks and non-API strings', () => {
    expect(paths(`if (url.startsWith('/api/')) {} const x = '/apidocs'; const y = \`\${host}/api/x\`;`)).toEqual([]);
  });
});

describe('matchCallerPath', () => {
  const matchers = routeMatchers([
    '/api/sessions',
    '/api/sessions/[id]',
    '/api/sessions/create',
    '/api/[type]/[id]',
    '/api/[...unmatched]',
  ]);
  const match = (text: string) => matchCallerPath(extractApiPaths('c.ts', text)[0], matchers);

  it('prefers static over dynamic over catch-all segments, as Next does', () => {
    expect(match(`'/api/sessions/create'`)).toEqual(['/api/sessions/create']);
    expect(match(`\`/api/sessions/\${id}\``)).toEqual(['/api/sessions/[id]']);
    expect(match(`'/api/invites/abc'`)).toEqual(['/api/[type]/[id]']);
    expect(match(`'/api/no/such/route'`)).toEqual(['/api/[...unmatched]']);
  });

  it('treats only a root or version-root catch-all as the 404 fallback', () => {
    expect(isFallbackRoute('/api/[...unmatchedApiPath]')).toBe(true);
    expect(isFallbackRoute('/api/v1/[...unmatchedV1Path]')).toBe(true);
    expect(isFallbackRoute('/api/app-files/serve/[...key]')).toBe(false);
    expect(isFallbackRoute('/api/sessions/[id]')).toBe(false);
  });

  it('does not let a parameter stand in for a static segment', () => {
    expect(match(`\`/api/\${kind}\``)).toEqual(['/api/[...unmatched]']);
  });

  it('recognises a call to an overlay route by its premium- prefix', () => {
    const overlay = (text: string) => isOverlayCallerPath(extractApiPaths('c.ts', text)[0]);
    expect(overlay(`'/api/premium-example/status'`)).toBe(true);
    expect(overlay(`\`/api/premium-example/\${id}\``)).toBe(true);
    expect(overlay(`'/api/premium'`)).toBe(false);
    expect(overlay(`'/api/admin/premium-example'`)).toBe(false);
    expect(overlay(`\`/api/\${kind}/status\``)).toBe(false);
  });
});

describe('isInsideRepo', () => {
  it('refuses any path in the repo, whatever its case', () => {
    expect(isInsideRepo('/repo/docs/api-route-inventory.md', '/repo')).toBe(true);
    expect(isInsideRepo('/repo/Docs/inventory-full.md', '/repo')).toBe(true);
    expect(isInsideRepo('/REPO/docs/x.md', '/repo')).toBe(true);
  });

  it('allows paths outside the repo, including a sibling that shares its prefix', () => {
    expect(isInsideRepo('/tmp/routes.md', '/repo')).toBe(false);
    expect(isInsideRepo('/repo-other/routes.md', '/repo')).toBe(false);
  });
});

describe('renderInventoryMarkdown', () => {
  const record = (overrides: Partial<RouteRecord>): RouteRecord => ({
    route: '/api/x',
    file: 'x.ts',
    methods: ['GET'],
    acceptsAnyMethod: false,
    auth: ['jwt+key'],
    scopes: [],
    contracted: false,
    callers: [],
    ...overrides,
  });

  it('groups by area, sorts rows, and is free of timestamps so it diffs cleanly', () => {
    const records = [
      record({ route: '/api/sessions/[id]', callers: ['a.ts', 'b.ts', 'c.ts', 'd.ts'] }),
      record({ route: '/api/quests/[id]', aliasOf: '/api/v1/quests/[id]', contracted: true }),
      record({ route: '/api/sessions', methods: [], acceptsAnyMethod: true }),
    ];
    const markdown = renderInventoryMarkdown(records);
    expect(markdown).toBe(renderInventoryMarkdown([...records].reverse()));
    expect(markdown).not.toContain('3 routes');
    expect(markdown.indexOf('### quests')).toBeLessThan(markdown.indexOf('### sessions'));
    expect(markdown).toContain('| `/api/quests/[id]` | GET | jwt+key | - | - | yes | `/api/v1/quests/[id]` | 0 |');
    expect(markdown).toContain('| `/api/sessions` | any |');
    expect(markdown).toContain('4: `a.ts`, `b.ts`, `c.ts` +1 more');
  });

  it('keeps the counts in a summary that is printed, not written', () => {
    const summary = inventorySummary([
      record({ route: '/api/sessions/[id]', callers: ['a.ts'] }),
      record({ route: '/api/quests/[id]', aliasOf: '/api/v1/quests/[id]', contracted: true }),
      record({ route: '/api/sessions', auth: ['handler'] }),
    ]);
    expect(summary).toContain('3 routes: 0 contracted, 1 aliases of another route, 2 with no static caller');
    expect(summary).toMatch(/^quests +1 +0 +1 +0 +0 +0 +1$/m);
    expect(summary).toMatch(/^sessions +2 +0 +1 +0 +0 +1 +1$/m);
  });

  it('shows per-verb scopes when the verbs disagree', () => {
    const markdown = renderInventoryMarkdown([
      record({
        methods: ['GET', 'DELETE'],
        scopes: ['files:read', 'files:write'],
        methodScopes: [
          { methods: ['GET'], scopes: ['files:read'] },
          { methods: ['DELETE'], scopes: ['files:write'] },
        ],
      }),
    ]);
    expect(markdown).toContain('| GET: `files:read`; DELETE: `files:write` |');
  });

  it('shows the admin permission per verb, and a dash for a route that declares none', () => {
    const markdown = renderInventoryMarkdown([
      record({
        route: '/api/admin/held',
        permissions: [
          { method: 'GET', requirement: 'support:read | credits:adjust' },
          { method: 'POST', requirement: '?' },
        ],
      }),
      record({ route: '/api/plain' }),
    ]);
    expect(markdown).toContain('| GET: `support:read` or `credits:adjust`; POST: ? |');
    expect(markdown).toContain('| Route | Methods | Auth | Scopes | Permissions | Contract | Alias of | Callers |');
    expect(markdown).toMatch(/\| `\/api\/plain` \|[^\n]*\| - \| - \| no \|/);
  });

  it('lets two branches that each add a route in the same area merge cleanly', () => {
    // Every line that a route addition changes must belong to that route alone, or each open PR that
    // adds a route conflicts with main whenever main gains one.
    const base = ['/api/admin/alpha', '/api/admin/kilo', '/api/admin/tango', '/api/admin/zulu'].map(route =>
      record({ route })
    );
    const ours = [...base, record({ route: '/api/admin/delta' })];
    const theirs = [...base, record({ route: '/api/admin/whiskey', contracted: true })];
    const merged = threeWayMerge(
      renderInventoryMarkdown(base),
      renderInventoryMarkdown(ours),
      renderInventoryMarkdown(theirs)
    );
    expect(merged.conflicts).toBe(0);
    expect(merged.text).toBe(renderInventoryMarkdown([...ours, theirs[theirs.length - 1]]));
  });

  it('lists client paths with no route once each', () => {
    const markdown = renderInventoryMarkdown(
      [record({})],
      [
        { path: '/api/gone', caller: 'hooks/gone.ts' },
        { path: '/api/gone', caller: 'hooks/gone.ts' },
      ]
    );
    expect(markdown.match(/\| `\/api\/gone` \| `hooks\/gone.ts` \|/g)).toHaveLength(1);
  });
});

/** Runs git's own three-way text merge (the one GitHub's mergeability check uses) on three versions. */
function threeWayMerge(base: string, ours: string, theirs: string): { conflicts: number; text: string } {
  const dir = mkdtempSync(path.join(tmpdir(), 'route-inventory-merge-'));
  try {
    const files = Object.entries({ ours, base, theirs }).map(([name, text]) => {
      const file = path.join(dir, name);
      writeFileSync(file, text);
      return file;
    });
    // Exit status is the number of conflicts; a negative status (shown as >127) is an error.
    const result = spawnSync('git', ['merge-file', '-p', ...files], { encoding: 'utf8' });
    if (result.error || result.status === null || result.status > 127) {
      throw new Error(`git merge-file failed: ${result.error?.message ?? result.stderr}`);
    }
    return { conflicts: result.status, text: result.stdout };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
