import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildWorkspaceSurfaces,
  canCopyWithinSurface,
  canUseSurface,
  checkSurfaceTransition,
  CORE_WORKSPACE_SURFACES,
  getWorkspaceSurface,
  isSurfaceHidden,
  isToolHiddenBySurface,
  type ContributedWorkspaceSurface,
} from '@bike4mind/common';

/**
 * Guard for the workspace surface contribution: an overlay declares its workspaces as data and every
 * access, copy and transition check reads the generated table, so the validator is the control on its
 * shape. Runs the real script inside a sandbox tree, since its paths derive from its own location.
 */

const REAL_SCRIPT = join(__dirname, '../scripts/generate-premium-glue.mjs');
const GENERATED = 'packages/server-utils/src/premium-generated/premiumWorkspaceSurfaces.generated.ts';

// Shaped like a real overlay's row: a gated, movable, hideable workspace that owns a tool prefix and
// claims the sidebar logo.
const ROW = {
  id: 'acme',
  label: 'Acme',
  iconKey: 'acme',
  routePrefix: '/acme',
  sessionHref: '/acme?mode=canvas&session={sessionId}',
  requiredEntitlement: 'acme:pro',
  accessTags: ['acme'],
  movable: true,
  hideable: true,
  toolNamePrefix: 'acme_',
  primaryNav: { label: 'Acme', logoTarget: true },
};

let sandbox: string;
let script: string;

function writeOverlay(dir: string, contributions: Record<string, unknown>) {
  const overlayDir = join(sandbox, 'packages/premium', dir);
  mkdirSync(overlayDir, { recursive: true });
  writeFileSync(
    join(overlayDir, 'package.json'),
    JSON.stringify({ name: `@bike4mind/premium-${dir}`, b4mContributions: contributions })
  );
}

function runCodegen() {
  return spawnSync(process.execPath, [script], { encoding: 'utf8', env: { ...process.env, CI: '' } });
}

function generate() {
  const result = runCodegen();
  expect(result.status, result.stderr).toBe(0);
  return readFileSync(join(sandbox, GENERATED), 'utf8');
}

function expectRejected(surfaces: unknown, message: string | RegExp) {
  writeOverlay('alpha', { workspaceSurfaces: surfaces });
  const result = runCodegen();
  expect(result.status).not.toBe(0);
  expect(result.stderr).toMatch(message);
}

// The table the runtime builds from the generated file: the generated call's argument, through the
// same builder.
function generatedTable() {
  const source = generate();
  const match = source.match(/buildWorkspaceSurfaces\(([\s\S]*)\);\s*$/);
  if (!match) throw new Error(`unexpected generated file:\n${source}`);
  return buildWorkspaceSurfaces(JSON.parse(match[1]) as ContributedWorkspaceSurface[]);
}

beforeAll(() => {
  sandbox = mkdtempSync(join(tmpdir(), 'b4m-surfaces-test-'));
  const clientRoot = join(sandbox, 'apps/client');
  script = join(clientRoot, 'scripts/generate-premium-glue.mjs');
  mkdirSync(join(clientRoot, 'scripts'), { recursive: true });
  cpSync(REAL_SCRIPT, script);
});

afterAll(() => {
  rmSync(sandbox, { recursive: true, force: true });
});

beforeEach(() => {
  rmSync(join(sandbox, 'packages/premium'), { recursive: true, force: true });
});

describe('premium workspace surfaces codegen', () => {
  it('emits only the main list when no overlay is present or none declares a workspace', () => {
    mkdirSync(join(sandbox, 'packages/premium'), { recursive: true });
    expect(generate()).toContain('buildWorkspaceSurfaces([])');
    writeOverlay('silent', {});
    expect(generate()).toContain('buildWorkspaceSurfaces([])');
    expect(generatedTable()).toEqual(CORE_WORKSPACE_SURFACES);
  });

  it('emits the declared rows as data from core, without importing the overlay', () => {
    writeOverlay('alpha', { workspaceSurfaces: [ROW] });
    const source = generate();
    expect(source).toContain(`from '@bike4mind/common'`);
    expect(source).not.toContain('@bike4mind/premium-alpha');
    expect(source).not.toContain('@client/');
  });

  it('lowercases entitlement keys and access tags, deduplicating tags', () => {
    writeOverlay('alpha', {
      workspaceSurfaces: [{ ...ROW, requiredEntitlement: 'Acme:Pro', accessTags: ['Acme', 'acme'] }],
    });
    const row = getWorkspaceSurface('acme', generatedTable());
    expect(row?.requiredEntitlement).toBe('acme:pro');
    expect(row?.accessTags).toEqual(['acme']);
  });

  it.each([
    ['a non-array', { acme: ROW }, /expected an array/],
    ['an unknown field', [{ ...ROW, extra: 1 }], /unknown field/],
    ['an uppercase id', [{ ...ROW, id: 'Acme' }], /lowercase workspace id/],
    ['a reserved object key as id', [{ ...ROW, id: 'constructor' }], /lowercase workspace id/],
    ['a multi-line label', [{ ...ROW, label: 'Ac\nme' }], /label must be/],
    ['a route prefix with a query', [{ ...ROW, routePrefix: '/acme?x=1' }], /routePrefix/],
    ['an off-origin route prefix', [{ ...ROW, routePrefix: '//evil.example' }], /routePrefix/],
    ['a route prefix under /admin', [{ ...ROW, routePrefix: '/Admin/acme' }], /under \/admin/],
    ['an href without the session slot', [{ ...ROW, sessionHref: '/acme' }], /sessionHref/],
    ['an href with two session slots', [{ ...ROW, sessionHref: '/acme/{sessionId}/{sessionId}' }], /sessionHref/],
    ['an off-origin href', [{ ...ROW, sessionHref: 'https://evil.example/{sessionId}' }], /sessionHref/],
    ['a malformed entitlement key', [{ ...ROW, requiredEntitlement: 'acme pro' }], /requiredEntitlement/],
    ['a non-array of access tags', [{ ...ROW, accessTags: 'acme' }], /accessTags/],
    ['a non-boolean movable', [{ ...ROW, movable: 'yes' }], /booleans/],
    ['an uppercase tool prefix', [{ ...ROW, toolNamePrefix: 'Acme_' }], /toolNamePrefix/],
    ['an extra primaryNav field', [{ ...ROW, primaryNav: { label: 'Acme', href: '/x' } }], /primaryNav/],
  ])('rejects %s', (_name, surfaces, message) => {
    expectRejected(surfaces, message);
  });

  it('rejects one id declared twice, across packages', () => {
    writeOverlay('alpha', { workspaceSurfaces: [ROW] });
    writeOverlay('beta', { workspaceSurfaces: [{ ...ROW, label: 'Other' }] });
    const result = runCodegen();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/duplicate workspaceSurfaces id "acme"/);
  });

  it('rejects two logo targets', () => {
    expectRejected([ROW, { ...ROW, id: 'other', routePrefix: '/other' }], /more than one .*logoTarget/);
  });
});

// The contributed row must give the runtime checks the answers core's own registry used to give.
describe('a contributed workspace through the generated table', () => {
  let table: ReturnType<typeof buildWorkspaceSurfaces>;
  const entitled = { entitlements: ['acme:pro'] };
  const plain = { entitlements: ['base'] };

  beforeEach(() => {
    writeOverlay('alpha', { workspaceSurfaces: [ROW] });
    table = generatedTable();
  });

  it('gates use on the required entitlement, with the admin and developer bypass', () => {
    expect(canUseSurface(entitled, 'acme', table)).toBe(true);
    expect(canUseSurface(plain, 'acme', table)).toBe(false);
    expect(canUseSurface({ isAdmin: true }, 'acme', table)).toBe(true);
    expect(canUseSurface({ tags: ['developer'] }, 'acme', table)).toBe(true);
    expect(canUseSurface(plain, null, table)).toBe(true);
  });

  it('admits a copy grant only for copies that stay in the workspace', () => {
    const grantHolder = { entitlements: ['acme-lite:pro'], copyEntitlements: { acme: ['acme-lite:pro'] } };
    expect(canCopyWithinSurface(grantHolder, 'acme', table)).toBe(true);
    expect(canCopyWithinSurface(plain, 'acme', table)).toBe(false);
    expect(checkSurfaceTransition(grantHolder, null, 'acme', table)).toMatchObject({ ok: false, status: 403 });
  });

  it('moves an entitled session in and anyone out', () => {
    expect(checkSurfaceTransition(entitled, null, 'acme', table)).toEqual({ ok: true, target: 'acme' });
    expect(checkSurfaceTransition(plain, 'acme', null, table)).toEqual({ ok: true, target: null });
  });

  it('opens a session at the declared href and hides the workspace tools while it is hidden', () => {
    expect(getWorkspaceSurface('acme', table)?.sessionHref('s 1')).toBe('/acme?mode=canvas&session=s%201');
    expect(isSurfaceHidden(['acme'], 'acme', table)).toBe(true);
    expect(isToolHiddenBySurface('acme_solve', ['acme'], null, table)).toBe(true);
    expect(isToolHiddenBySurface('acme_solve', ['acme'], 'acme', table)).toBe(false);
  });
});
