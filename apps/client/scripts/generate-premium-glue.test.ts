// @vitest-environment node
import { afterAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('./generate-premium-glue.mjs', import.meta.url));
const SCRIPT_SOURCE = fs.readFileSync(SCRIPT, 'utf8');

const GENERATED = 'apps/client/app/premium-generated';
const LLM_TOOLS = 'packages/server-utils/src/premium-generated/premiumLlmTools.generated.ts';
const NAVIGABLE_VIEWS = 'packages/server-utils/src/premium-generated/premiumNavigableViews.generated.ts';
const TOOL_SIDE_EFFECTS = 'packages/server-utils/src/premium-generated/premiumToolSideEffects.generated.ts';
const SLACK_ACTIONS = 'packages/server-utils/src/premium-generated/premiumSlackInteractiveActions.generated.ts';
const LS_KEYS = `${GENERATED}/premiumLocalStorageKeys.generated.ts`;
const ROUTES = `${GENERATED}/premiumRoutes.generated.ts`;
const API_STUB = 'apps/client/pages/api/premium-fx/ping.ts';
const ROUTE_LOADERS = 'apps/client/server/premium-generated/premiumApiRouteLoaders.generated.ts';

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

type Fixture = { name: string; dir: string; contributions?: Record<string, unknown>; linked?: boolean };

// Copies the script into a scratch tree so REPO_ROOT resolves there, never in the real checkout.
const makeTree = (opts: { premiumDir: boolean; packages?: Fixture[] }): string => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'premium-glue-'));
  tempDirs.push(root);
  fs.mkdirSync(path.join(root, 'apps/client/scripts'), { recursive: true });
  fs.writeFileSync(path.join(root, 'apps/client/scripts/generate-premium-glue.mjs'), SCRIPT_SOURCE);
  if (opts.premiumDir) fs.mkdirSync(path.join(root, 'packages/premium'), { recursive: true });
  for (const pkg of opts.packages ?? []) {
    const dir = path.join(root, 'packages/premium', pkg.dir);
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src/ping.ts'), 'export default () => {};\n');
    fs.writeFileSync(path.join(dir, 'src/tools.ts'), 'export const tools = {};\n');
    // The server-utils glue imports an overlay by its declared exports path, not by package name.
    const manifest: Record<string, unknown> = { name: pkg.name, exports: { './tools': './src/tools.ts' } };
    if (pkg.contributions) manifest.b4mContributions = pkg.contributions;
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(manifest));
    if (pkg.linked !== false) {
      const link = path.join(root, 'node_modules', ...pkg.name.split('/'));
      fs.mkdirSync(path.dirname(link), { recursive: true });
      fs.symlinkSync(dir, link, 'dir');
    }
  }
  return root;
};

const run = (root: string, env: Record<string, string> = {}) =>
  spawnSync(process.execPath, [path.join(root, 'apps/client/scripts/generate-premium-glue.mjs')], {
    encoding: 'utf8',
    cwd: root,
    env: { ...process.env, CI: '', ...env },
  });

const read = (root: string, rel: string) => fs.readFileSync(path.join(root, rel), 'utf8');
const exists = (root: string, rel: string) => fs.existsSync(path.join(root, rel));

describe('generate-premium-glue.mjs', () => {
  describe('no overlays present', () => {
    it.each([
      ['packages/premium is absent', { premiumDir: false }],
      ['packages/premium is empty', { premiumDir: true }],
    ])('emits the empty forms when %s', (_label, opts) => {
      const root = makeTree(opts);
      const result = run(root);

      expect(result.status).toBe(0);
      expect(result.stdout).toContain('found 0 premium package(s): (none)');
      expect(read(root, LLM_TOOLS)).toContain('premiumLlmTools: Record<string, ToolDefinition> = {};');
      expect(read(root, NAVIGABLE_VIEWS)).toContain('premiumNavigableViews: NavigableView[] = [];');
      expect(read(root, SLACK_ACTIONS)).toContain('readonly SlackInteractiveActionHandler[] = [];');
      expect(read(root, TOOL_SIDE_EFFECTS)).toMatch(/premiumToolSideEffects: .* = \[\];/);
      expect(read(root, LS_KEYS)).toContain('[]');
      expect(exists(root, 'apps/client/pages/api')).toBe(false);
      expect(read(root, ROUTE_LOADERS)).toContain(
        'premiumApiRouteLoaders: Readonly<Record<string, RouteLoader>> = {};'
      );
    });
  });

  describe('packages without contributions', () => {
    it('ignores a package.json with no b4mContributions block', () => {
      const root = makeTree({ premiumDir: true, packages: [{ name: '@fixture/plain', dir: 'plain' }] });
      const result = run(root);

      expect(result.status).toBe(0);
      expect(result.stdout).toContain('found 0 premium package(s)');
    });

    it('skips a directory whose package.json is malformed', () => {
      const root = makeTree({ premiumDir: true });
      fs.mkdirSync(path.join(root, 'packages/premium/broken'), { recursive: true });
      fs.writeFileSync(path.join(root, 'packages/premium/broken/package.json'), '{ not json');
      const result = run(root);

      expect(result.status).toBe(0);
      expect(result.stdout).toContain('found 0 premium package(s)');
    });

    it('treats an empty contributions block and empty arrays as the empty forms', () => {
      const root = makeTree({
        premiumDir: true,
        packages: [
          {
            name: '@fixture/fx',
            dir: 'fx',
            contributions: { apiRouteStubs: [], serverHandlerStubs: [], localStorageKeyPrefixes: [] },
          },
        ],
      });
      const result = run(root);

      expect(result.status).toBe(0);
      expect(result.stdout).toContain('found 1 premium package(s): @fixture/fx');
      expect(read(root, LLM_TOOLS)).toContain('= {};');
      expect(read(root, LS_KEYS)).toContain('[]');
      expect(exists(root, API_STUB)).toBe(false);
    });
  });

  describe('fixture overlay', () => {
    const contributions = {
      apiRouteStubs: [{ generatedPath: 'pages/api/premium-fx/ping.ts', exportFrom: '@fixture/fx/api/ping' }],
      llmToolsExport: '@fixture/fx/tools',
      localStorageKeyPrefixes: ['fx:'],
    };

    it('wires a linked package into the route, tool and key glue', () => {
      const root = makeTree({ premiumDir: true, packages: [{ name: '@fixture/fx', dir: 'fx', contributions }] });
      const result = run(root);

      expect(result.status).toBe(0);
      expect(read(root, API_STUB)).toContain("export { default } from '@fixture/fx/api/ping';");
      expect(read(root, LLM_TOOLS)).toContain("from '../../../premium/fx/src/tools'");
      expect(read(root, LS_KEYS)).toContain("'fx:'");
    });

    it('maps each written API stub to a lazy loader keyed by its served path', () => {
      const stubs = [
        { generatedPath: 'pages/api/premium-fx/ping.ts', exportFrom: '@fixture/fx/api/ping' },
        { generatedPath: 'pages/api/premium-fx/items/index.ts', exportFrom: '@fixture/fx/api/items' },
        { generatedPath: 'pages/api/premium-fx/items/[id].ts', exportFrom: '@fixture/fx/api/item' },
      ];
      const root = makeTree({
        premiumDir: true,
        packages: [{ name: '@fixture/fx', dir: 'fx', contributions: { apiRouteStubs: stubs } }],
      });
      expect(run(root).status).toBe(0);
      const loaders = read(root, ROUTE_LOADERS);
      expect(loaders).toContain(`"/api/premium-fx/ping": () => import('@pages/api/premium-fx/ping'),`);
      expect(loaders).toContain(`"/api/premium-fx/items": () => import('@pages/api/premium-fx/items/index'),`);
      expect(loaders).toContain(`"/api/premium-fx/items/{id}": () => import('@pages/api/premium-fx/items/[id]'),`);
    });

    it('emits the absent form with a warning when the package is not linked', () => {
      const root = makeTree({
        premiumDir: true,
        packages: [{ name: '@fixture/fx', dir: 'fx', contributions, linked: false }],
      });
      const result = run(root);

      expect(result.status).toBe(0);
      expect(result.stderr).toContain('is not resolvable from apps/client');
      expect(exists(root, API_STUB)).toBe(false);
      expect(read(root, ROUTE_LOADERS)).toContain('= {};');
      expect(read(root, LLM_TOOLS)).toContain('= {};');
      expect(read(root, LS_KEYS)).toContain("'fx:'");
    });

    it('fails in CI when a hydrated package is not linked', () => {
      const root = makeTree({
        premiumDir: true,
        packages: [{ name: '@fixture/fx', dir: 'fx', contributions, linked: false }],
      });
      const result = run(root, { CI: 'true' });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('refusing to emit absent glue');
    });

    it('rejects a generatedPath that escapes pages/api/premium-*', () => {
      const root = makeTree({
        premiumDir: true,
        packages: [
          {
            name: '@fixture/fx',
            dir: 'fx',
            contributions: {
              apiRouteStubs: [
                { generatedPath: 'pages/api/premium-fx/../../evil.ts', exportFrom: '@fixture/fx/api/ping' },
              ],
            },
          },
        ],
      });
      const result = run(root);

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('unsafe generatedPath');
    });

    it('rejects a non-array localStorageKeyPrefixes', () => {
      const root = makeTree({
        premiumDir: true,
        packages: [{ name: '@fixture/fx', dir: 'fx', contributions: { localStorageKeyPrefixes: 'fx:' } }],
      });
      const result = run(root);

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('expected an array of key prefixes');
    });

    it('imports a contributed tool side-effects module relative to the generated file', () => {
      const root = makeTree({
        premiumDir: true,
        packages: [{ name: '@fixture/fx', dir: 'fx', contributions: { toolSideEffectsExport: '@fixture/fx/tools' } }],
      });
      expect(run(root).status).toBe(0);
      const out = read(root, TOOL_SIDE_EFFECTS);
      expect(out).toContain("import { toolSideEffects as sideEffects0 } from '../../../premium/fx/src/tools'");
      expect(out).toContain('  sideEffects0');
      // The typed declaration is what makes a bad contributed value a typecheck error.
      expect(out).toContain("import type { ToolSideEffects } from '@bike4mind/common';");
      expect(out).toContain('premiumToolSideEffects: readonly Readonly<Record<string, ToolSideEffects>>[] = [');
    });

    it('rejects a malformed tool side-effects specifier', () => {
      const root = makeTree({
        premiumDir: true,
        packages: [{ name: '@fixture/fx', dir: 'fx', contributions: { toolSideEffectsExport: 42 } }],
      });
      expect(run(root).status).not.toBe(0);
    });

    it('removes stale generated stubs once the overlay is gone', () => {
      const root = makeTree({ premiumDir: true, packages: [{ name: '@fixture/fx', dir: 'fx', contributions }] });
      expect(run(root).status).toBe(0);
      expect(exists(root, API_STUB)).toBe(true);

      fs.rmSync(path.join(root, 'packages/premium/fx'), { recursive: true });
      fs.rmSync(path.join(root, 'node_modules'), { recursive: true });
      expect(run(root).status).toBe(0);
      expect(exists(root, API_STUB)).toBe(false);
      expect(read(root, LLM_TOOLS)).not.toContain('premium/fx/src/tools');
      expect(read(root, LS_KEYS)).not.toContain("'fx:'");
      expect(read(root, ROUTES)).toContain('PremiumRouteDescriptor[] = [];');
    });
  });

  describe('queue entity', () => {
    const INFRA_RESOURCES = 'infra/premium-generated/infraResources.generated.ts';
    const withEntity = (entity: unknown) =>
      makeTree({
        premiumDir: true,
        packages: [
          {
            name: '@fixture/fx',
            dir: 'fx',
            contributions: {
              infraResources: {
                queues: [
                  {
                    name: 'exampleJobQueue',
                    visibilityTimeout: '6 minutes',
                    label: 'example-job',
                    displayName: 'Example Job',
                    application: 'Example',
                    ...(entity === undefined ? {} : { entity }),
                  },
                ],
              },
            },
          },
        ],
      });

    it('copies a declared entity into the generated resources', () => {
      const root = withEntity({ type: 'Job', paths: ['jobId', 'detail.jobId'] });

      expect(run(root).status).toBe(0);
      expect(read(root, INFRA_RESOURCES)).toMatch(
        /"entity": \{\s*"type": "Job",\s*"paths": \[\s*"jobId",\s*"detail.jobId"/
      );
    });

    it('writes no entity key for a queue that declares none', () => {
      const root = withEntity(undefined);

      expect(run(root).status).toBe(0);
      expect(read(root, INFRA_RESOURCES)).not.toContain('"entity"');
    });

    it.each([
      ['a missing type', { paths: ['jobId'] }],
      ['a type spanning two lines', { type: 'Job\nrun', paths: ['jobId'] }],
      ['no paths', { type: 'Job', paths: [] }],
      ['a path with a space', { type: 'Job', paths: ['job id'] }],
      ['five paths', { type: 'Job', paths: ['a', 'b', 'c', 'd', 'e'] }],
      ['a non-object', 'Job'],
    ])('rejects %s', (_label, entity) => {
      const result = run(withEntity(entity));

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('exampleJobQueue.entity');
    });
  });

  describe('contract level', () => {
    const INFRA_RESOURCES = 'infra/premium-generated/infraResources.generated.ts';
    const withLevel = (contractLevel?: unknown, extra: Record<string, unknown> = {}) =>
      makeTree({
        premiumDir: true,
        packages: [
          {
            name: '@fixture/fx',
            dir: 'fx',
            contributions: {
              infraResources: { secrets: [{ name: 'EXAMPLE_TOKEN', env: true }] },
              ...(contractLevel === undefined ? {} : { contractLevel }),
              ...extra,
            },
          },
        ],
      });

    it.each([
      ['absent', undefined, 1],
      ['3', 3, 3],
    ])('records level %s as %s', (_label, input, expected) => {
      const root = withLevel(input);
      const result = run(root);

      expect(result.status).toBe(0);
      const out = read(root, INFRA_RESOURCES);
      expect(out).toContain(`contributedContractLevels: readonly number[] = [${expected}];`);
      expect(out).toContain('EXAMPLE_TOKEN');
      expect(out).not.toContain('@fixture/fx');
      expect(read(root, 'packages/server-utils/src/premium-generated/infraResources.generated.ts')).toBe(out);
    });

    it.each([0, 1.5, '2', -1, null])('rejects %j', bad => {
      const result = run(withLevel(bad));

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('contractLevel');
    });

    it.each([
      ['declares only infra', { infra: './src/infra' }],
      ['declares infra at a stale level', { infra: './src/infra', contractLevel: 1 }],
      ['contributes resources but no secrets', { infraResources: { secrets: [] }, contractLevel: 2 }],
    ])('records no level for a package that %s', (_label, contributions) => {
      const root = makeTree({ premiumDir: true, packages: [{ name: '@fixture/fx', dir: 'fx', contributions }] });

      expect(run(root).status).toBe(0);
      expect(read(root, INFRA_RESOURCES)).toContain('contributedContractLevels: readonly number[] = [];');
    });

    it('still rejects an invalid level on a package that contributes no secrets', () => {
      const root = makeTree({
        premiumDir: true,
        packages: [{ name: '@fixture/fx', dir: 'fx', contributions: { infra: './src/infra', contractLevel: 0 } }],
      });
      const result = run(root);

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('contractLevel');
    });

    it('lists levels in ascending order and skips packages that contribute no secrets', () => {
      const secrets = (name: string) => ({ secrets: [{ name, env: true }] });
      const root = makeTree({
        premiumDir: true,
        packages: [
          { name: '@fixture/a', dir: 'a', contributions: { infraResources: secrets('A_TOKEN'), contractLevel: 4 } },
          { name: '@fixture/b', dir: 'b', contributions: { infraResources: secrets('B_TOKEN'), contractLevel: 2 } },
          { name: '@fixture/c', dir: 'c', contributions: { infra: './src/infra', contractLevel: 1 } },
          { name: '@fixture/d', dir: 'd', contributions: {} },
        ],
      });

      expect(run(root).status).toBe(0);
      expect(read(root, INFRA_RESOURCES)).toContain('contributedContractLevels: readonly number[] = [2, 4];');
    });

    it('emits an empty map when no package contributes', () => {
      const root = makeTree({ premiumDir: true });
      run(root);

      expect(read(root, INFRA_RESOURCES)).toContain('contributedContractLevels: readonly number[] = [];');
    });
  });

  describe('core migrations registry', () => {
    const MIGRATIONS_DIR = 'packages/scripts/migrate/migrations';
    const CORE = `${MIGRATIONS_DIR}/core.generated.ts`;

    it('statically imports every migration file in sorted order, skipping tests and non-migrations', () => {
      const root = makeTree({ premiumDir: false });
      const dir = path.join(root, MIGRATIONS_DIR);
      fs.mkdirSync(dir, { recursive: true });
      for (const f of [
        '20250704005300-add-filename-lowercase.ts',
        '2024052201905_demo_to_paid.ts',
        '20250704005300-add-filename-lowercase.test.ts',
        'index.ts',
        'legacySignupGrantSchedule.ts',
        'premium.generated.ts',
      ]) {
        fs.writeFileSync(path.join(dir, f), 'export default {};\n');
      }

      expect(run(root).status).toBe(0);
      const content = read(root, CORE);
      expect(content).toContain("import migration0 from './2024052201905_demo_to_paid';");
      expect(content).toContain("import migration1 from './20250704005300-add-filename-lowercase';");
      expect(content).toContain('export const coreMigrations: MigrationFile[] = [\n  migration0,\n  migration1,\n];');
      expect(content.match(/^import migration/gm)).toHaveLength(2);
    });

    it('writes nothing when the migrations directory is absent', () => {
      const root = makeTree({ premiumDir: false });
      expect(run(root).status).toBe(0);
      expect(exists(root, CORE)).toBe(false);
    });
  });

  describe('mcpTools', () => {
    const MCP_TOOLS = 'packages/server-utils/src/premium-generated/premiumMcpTools.generated.ts';
    const scope = { value: 'example:read', label: 'Read example', description: 'Read example data.', endpoints: [] };
    const tool = {
      name: 'example_lookup',
      title: 'Look up an example',
      description: 'Fetch one example record.',
      method: 'GET',
      path: '/api/premium-example/items/{itemId}',
      requiredScopes: ['example:read'],
      requiredEntitlement: 'example:pro',
      params: [
        { name: 'itemId', type: 'string', description: 'Item id', required: true, in: 'path' },
        { name: 'kind', type: 'enum', enum: ['a', 'b'], description: 'Kind', required: false, in: 'query' },
      ],
    };

    const withTools = (tools: unknown, scopes: unknown[] = [scope]) =>
      makeTree({
        premiumDir: true,
        packages: [{ name: '@fixture/fx', dir: 'fx', contributions: { apiKeyScopes: scopes, mcpTools: tools } }],
      });

    it('emits an empty array when no overlay is present', () => {
      const root = makeTree({ premiumDir: false });
      expect(run(root).status).toBe(0);
      expect(read(root, MCP_TOOLS)).toContain('premiumMcpTools: readonly PremiumMcpTool[] = [];');
    });

    it('emits the validated entries as a typed array', () => {
      const root = withTools([tool]);
      const result = run(root);

      expect(result.status).toBe(0);
      const content = read(root, MCP_TOOLS);
      expect(content).toContain("import type { PremiumMcpTool } from '@bike4mind/common';");
      expect(content).toContain('"name": "example_lookup"');
      expect(content).toContain('"requiredEntitlement": "example:pro"');
      expect(content).toContain('"enum": [\n          "a",\n          "b"\n        ]');
    });

    it('accepts a scope declared by another overlay', () => {
      const root = makeTree({
        premiumDir: true,
        packages: [
          { name: '@fixture/fx', dir: 'fx', contributions: { mcpTools: [tool] } },
          { name: '@fixture/gx', dir: 'gx', contributions: { apiKeyScopes: [scope] } },
        ],
      });
      expect(run(root).status).toBe(0);
    });

    const body = { name: 'example_create', method: 'POST', path: '/api/premium-example/items', params: [] };
    it.each([
      ['a name that breaks the pattern', { ...tool, name: 'Bad-Name' }, 'must match'],
      ['a name that is too short', { ...tool, name: 'ab' }, 'must match'],
      ['a path outside the overlay prefix', { ...tool, path: '/api/other/{itemId}' }, 'must start with /api/premium-'],
      [
        'a path that is not absolute',
        { ...tool, path: '//host/api/premium-example/{itemId}' },
        'must start with /api/premium-',
      ],
      [
        'a path placeholder with no param',
        { ...tool, path: '/api/premium-example/{missing}' },
        'no param with in "path" named "missing"',
      ],
      ['a path param the path lacks', { ...tool, path: '/api/premium-example/items' }, 'the path has no {itemId}'],
      ['no required scopes', { ...tool, requiredScopes: [] }, 'non-empty array'],
      ['a scope no overlay declares', { ...tool, requiredScopes: ['example:write'] }, 'which no overlay declares'],
      [
        'enum values on a string param',
        { ...tool, params: [tool.params[0], { ...tool.params[1], type: 'string' }] },
        'has enum values but its type is "string"',
      ],
      [
        'an enum param without values',
        { ...tool, params: [tool.params[0], { ...tool.params[1], enum: undefined }] },
        'needs a non-empty enum array',
      ],
      [
        'an unknown param type',
        { ...tool, params: [tool.params[0], { ...tool.params[1], type: 'date' }] },
        'type of param "kind"',
      ],
      [
        'a body param on a GET',
        {
          ...tool,
          params: [...tool.params, { name: 'b', type: 'string', description: 'B', required: false, in: 'body' }],
        },
        'cannot be in the body of a GET',
      ],
      [
        'a path with a dot segment',
        { ...tool, path: '/api/premium-example/../admin/{itemId}' },
        'cannot contain a "." or ".." segment',
      ],
      ['a repeated path placeholder', { ...tool, path: '/api/premium-example/{itemId}/{itemId}' }, 'repeats {itemId}'],
      [
        'an object param outside the body',
        {
          ...tool,
          params: [tool.params[0], { name: 'o', type: 'object', description: 'O', required: false, in: 'query' }],
        },
        'is an object, so it must be in the body',
      ],
      ['an unknown method', { ...tool, method: 'DELETE' }, 'method of "example_lookup"'],
      ['an unknown field', { ...tool, secret: 'x' }, 'unknown field "secret"'],
      ['a bad entitlement', { ...tool, requiredEntitlement: 'Not Valid' }, 'requiredEntitlement'],
      ['an optional path param', { ...tool, params: [{ ...tool.params[0], required: false }] }, 'must be required'],
      [
        'a POST body entry with a duplicate param',
        {
          ...tool,
          ...body,
          params: [
            { name: 'a', type: 'string', description: 'A', required: false, in: 'body' },
            { name: 'a', type: 'string', description: 'A', required: false, in: 'body' },
          ],
        },
        'declared twice',
      ],
    ])('fails the build on %s', (_label, entry, message) => {
      const result = run(withTools([entry]));
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('invalid mcpTools from package "@fixture/fx"');
      expect(result.stderr).toContain(message);
    });

    it('fails the build on a name declared twice across overlays', () => {
      const root = makeTree({
        premiumDir: true,
        packages: [
          { name: '@fixture/fx', dir: 'fx', contributions: { apiKeyScopes: [scope], mcpTools: [tool] } },
          { name: '@fixture/gx', dir: 'gx', contributions: { mcpTools: [tool] } },
        ],
      });
      const result = run(root);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('is already declared by package "@fixture/fx"');
    });

    it('inherits the entitlement from the scopes of an entry that declares none', () => {
      const gated = { ...scope, requiredEntitlement: 'example:pro' };
      const { requiredEntitlement: _omit, ...bare } = tool;
      const root = withTools([bare], [gated]);
      expect(run(root).status).toBe(0);
      expect(read(root, MCP_TOOLS)).toContain('"requiredEntitlement": "example:pro"');
    });

    it('keeps an entry entitlement over the one its scopes carry', () => {
      const root = withTools([tool], [{ ...scope, requiredEntitlement: 'example:other' }]);
      expect(run(root).status).toBe(0);
      expect(read(root, MCP_TOOLS)).toContain('"requiredEntitlement": "example:pro"');
    });

    it('fails the build when the scopes of an entry carry different entitlements', () => {
      const { requiredEntitlement: _omit, ...bare } = tool;
      const scopes = [
        { ...scope, requiredEntitlement: 'example:pro' },
        { ...scope, value: 'example:write', requiredEntitlement: 'example:team' },
      ];
      const result = run(withTools([{ ...bare, requiredScopes: ['example:read', 'example:write'] }], scopes));
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('declare requiredEntitlement on the entry');
    });

    it('fails the build when mcpTools is not an array', () => {
      const result = run(withTools({ name: 'x' }));
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('expected an array');
    });
  });
});
