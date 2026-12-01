import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  forwardedConcurrency,
  needsFullRun,
  packageOfFile,
  packagesReachedByForeignInputs,
  parseArgs,
  planLint,
  planRepoChecks,
  readTurboJson,
  resolveForeignInput,
  selectAffected,
  turboFilters,
} from '../verify-affected.mjs';

const turbo = readTurboJson();
const rootPackage = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
const packageDirs = {
  '@bike4mind/client': 'apps/client',
  '@bike4mind/workers': 'apps/workers',
  '@bike4mind/scripts': 'packages/scripts',
  '@bike4mind/server-utils': 'packages/server-utils',
  '@bike4mind/infra': 'b4m-core/infra',
  '@bike4mind/common': 'b4m-core/common',
};
const reached = (changedFiles, tasks = ['typecheck', 'test']) =>
  [...packagesReachedByForeignInputs({ turbo, packageDirs, tasks, changedFiles })].sort();

describe('resolveForeignInput', () => {
  it('maps root-anchored and parent-relative inputs to repo paths', () => {
    expect(resolveForeignInput('$TURBO_ROOT$/infra/**', 'apps/client')).toBe('infra/**');
    expect(resolveForeignInput('../client/**/*.ts', 'apps/workers')).toBe('apps/client/**/*.ts');
    expect(resolveForeignInput('../../packages/server-utils/**', 'apps/client')).toBe('packages/server-utils/**');
  });

  it('ignores own-package, default and negated inputs', () => {
    expect(resolveForeignInput('src/**', 'apps/client')).toBeNull();
    expect(resolveForeignInput('$TURBO_DEFAULT$', 'apps/client')).toBeNull();
    expect(resolveForeignInput('!../server-utils/node_modules/**', 'packages/scripts')).toBeNull();
  });
});

describe('packagesReachedByForeignInputs (real turbo.json)', () => {
  it.each([
    'apps/workers/src/services/newProvider.ts',
    'b4m-core/services/src/newProvider.ts',
    'packages/server-utils/src/newProvider.ts',
    'scripts/unmetered-provider-call-allowlist.txt',
    'scripts/unmetered-llm-route-allowlist.txt',
  ])('runs and invalidates the client provider guard for %s', file => {
    expect(reached([file], ['test'])).toContain('@bike4mind/client');
    expect(reached([file], ['test:integration'])).toContain('@bike4mind/client');
  });

  it('runs workers when only apps/client source changed', () => {
    expect(reached(['apps/client/server/utils/foo.ts'])).toContain('@bike4mind/workers');
  });

  it('only follows edges of the requested tasks', () => {
    // server-utils#test reads apps/client/pages; its typecheck does not.
    expect(reached(['apps/client/pages/api/foo.ts'], ['test'])).toContain('@bike4mind/server-utils');
    expect(reached(['apps/client/pages/api/foo.ts'], ['typecheck'])).not.toContain('@bike4mind/server-utils');
  });

  it('adds nothing for a change no foreign input reaches', () => {
    expect(reached(['b4m-core/common/src/foo.ts'])).toEqual([]);
  });
});

describe('needsFullRun', () => {
  it('runs everything for root config and global dependencies', () => {
    expect(needsFullRun(['pnpm-lock.yaml'], turbo)).toBe(true);
    expect(needsFullRun(['turbo.json'], turbo)).toBe(true);
    expect(needsFullRun(['vitest.shared.ts'], turbo)).toBe(true);
  });

  it('leaves package changes to the filter', () => {
    expect(needsFullRun(['apps/client/package.json', 'b4m-core/common/src/a.ts'], turbo)).toBe(false);
  });
});

describe('selectAffected', () => {
  it('maps files to their deepest owning package', () => {
    const dirs = { '@b/premium': 'packages/premium/x', '@b/engine': 'packages/premium/x/engine' };
    expect(packageOfFile('packages/premium/x/engine/src/a.ts', dirs)).toBe('@b/engine');
    expect(packageOfFile('packages/premium/x/a.ts', dirs)).toBe('@b/premium');
    expect(packageOfFile('packages/premium/xy/a.ts', dirs)).toBeNull();
    expect(packageOfFile('docs-site/a.md', dirs)).toBeNull();
  });

  it('runs changed packages with dependents and foreign-input readers without', () => {
    const selection = selectAffected({
      changedFiles: ['apps/client/server/a.ts', 'docs-site/a.md'],
      turbo,
      packageDirs,
      tasks: ['test'],
    });
    expect(selection.changed).toEqual(['@bike4mind/client']);
    expect(selection.extra).toContain('@bike4mind/workers');
    expect(turboFilters(selection)).toEqual(
      expect.arrayContaining(['--filter=...@bike4mind/client', '--filter=@bike4mind/workers'])
    );
  });

  it('selects only the root package when no package file changed', () => {
    const selection = selectAffected({ changedFiles: ['docs-site/a.md'], turbo, packageDirs, tasks: ['test'] });
    expect(turboFilters(selection)).toEqual(['--filter=//']);
    expect(turboFilters({ changed: [], extra: [] })).toEqual([]);
  });

  it('runs everything for a lockfile change', () => {
    expect(selectAffected({ changedFiles: ['pnpm-lock.yaml'], turbo, packageDirs, tasks: ['test'] })).toEqual({
      full: true,
    });
  });
});

describe('planLint', () => {
  const exists = file => !file.includes('deleted');

  it('lints changed, existing source files only', () => {
    expect(planLint(['a/x.ts', 'a/y.md', 'a/deleted.ts', 'b/z.mjs'], exists)).toEqual({
      mode: 'files',
      files: ['a/x.ts', 'b/z.mjs'],
    });
  });

  it('falls back to a full lint when lint config changed', () => {
    expect(planLint(['eslint.config.mjs'], exists)).toEqual({ mode: 'full' });
    expect(planLint(['eslint-rules/no-raw-entity-response.mjs'], exists)).toEqual({ mode: 'full' });
    expect(planLint(['eslint-suppressions.json'], exists)).toEqual({ mode: 'full' });
  });

  it('falls back to a full lint when the root manifest or lockfile changed', () => {
    expect(planLint(['pnpm-lock.yaml'], exists)).toEqual({ mode: 'full' });
    expect(planLint(['package.json'], exists)).toEqual({ mode: 'full' });
    expect(planLint(['apps/client/package.json', 'apps/client/a.ts'], exists)).toEqual({
      mode: 'files',
      files: ['apps/client/a.ts'],
    });
  });

  it('skips when nothing lintable changed', () => {
    expect(planLint(['docs/a.md'], exists)).toEqual({ mode: 'skip' });
  });
});

describe('parseArgs', () => {
  it('passes unknown flags through to turbo', () => {
    expect(parseArgs(['--tasks', 'typecheck', '--no-lint', '--concurrency=4'])).toEqual({
      tasks: ['typecheck'],
      lint: false,
      guards: true,
      dry: false,
      turboArgs: ['--concurrency=4'],
    });
  });

  it('turns the repo guards off with --no-guards only', () => {
    expect(parseArgs([]).guards).toBe(true);
    expect(parseArgs(['--no-guards'])).toMatchObject({ guards: false, lint: true, turboArgs: [] });
  });

  it('rejects --tasks with no value', () => {
    expect(() => parseArgs(['--tasks'])).toThrow(/--tasks needs a value/);
  });
});

describe('planRepoChecks', () => {
  const guards = ['bash', ['scripts/repo-guards.sh', '--base', 'abc123']];
  const repoScan = [
    ['pnpm', ['run', 'turbo:core:build', '--concurrency=2']],
    ['pnpm', ['--recursive', '--if-present', '--workspace-concurrency=1', 'run', 'test:repo']],
  ];

  it('runs the guards and builds core before the repo-scan tests for plain `pnpm verify`', () => {
    expect(planRepoChecks(parseArgs([]), 'abc123', ['--concurrency=2'])).toEqual({ guards, repoScan });
  });

  it('runs the guards but not the repo-scan tests for the pre-push hook', () => {
    const [, script, ...args] = rootPackage.scripts['pre-push'].split(' ');
    expect(script).toBe('scripts/verify-affected.mjs');
    expect(planRepoChecks(parseArgs(args), 'abc123', ['--concurrency=2'])).toEqual({ guards, repoScan: [] });
  });

  it('honours --no-guards', () => {
    expect(planRepoChecks(parseArgs(['--no-guards']), 'abc123', ['--concurrency=2'])).toEqual({
      guards: null,
      repoScan,
    });
  });

  it('hands the guards an empty base, never their own origin/main default, without a merge-base', () => {
    expect(planRepoChecks(parseArgs([]), undefined).guards).toEqual(['bash', ['scripts/repo-guards.sh', '--base', '']]);
  });
});

describe('forwardedConcurrency', () => {
  it("forwards the user's --concurrency in either form", () => {
    expect(forwardedConcurrency(['--force', '--concurrency=4'])).toEqual(['--concurrency=4']);
    expect(forwardedConcurrency(['--concurrency', '3', '--force'])).toEqual(['--concurrency', '3']);
  });
});

describe('verify-affected.mjs --dry (subprocess)', () => {
  const script = fileURLToPath(new URL('../verify-affected.mjs', import.meta.url));
  // An unresolvable base makes the plan a full run, independent of this checkout's diff.
  const plan = args => {
    const { stdout, status } = spawnSync(process.execPath, [script, '--dry', ...args], {
      encoding: 'utf8',
      env: { ...process.env, TURBO_SCM_BASE: 'refs/heads/no-such-verify-base', TURBO_CONCURRENCY: '3' },
    });
    expect(status).toBe(0);
    return stdout
      .split('\n')
      .filter(line => line.startsWith('$ '))
      .map(line => line.slice(2));
  };
  const guards = 'bash scripts/repo-guards.sh --base ';
  const coreBuild = 'pnpm run turbo:core:build --concurrency=3';
  const repoScan = 'pnpm --recursive --if-present --workspace-concurrency=1 run test:repo';

  it('runs the guards first and the repo-scan tests after the core build', () => {
    expect(plan([])).toEqual([
      guards,
      'pnpm exec turbo run typecheck test --concurrency=3',
      'pnpm run typecheck:infra:local',
      coreBuild,
      repoScan,
      'pnpm run lint:check',
    ]);
  });

  it('runs the guards and the typecheck only for the pre-push hook', () => {
    const [, , ...args] = rootPackage.scripts['pre-push'].split(' ');
    expect(plan(args)).toEqual([
      guards,
      'pnpm exec turbo run typecheck --concurrency=3',
      'pnpm run typecheck:infra:local',
    ]);
  });

  it("drops the guards with --no-guards and gives the core build the user's concurrency", () => {
    expect(plan(['--no-guards', '--no-lint', '--concurrency=5'])).toEqual([
      'pnpm exec turbo run typecheck test --concurrency=5',
      'pnpm run typecheck:infra:local',
      'pnpm run turbo:core:build --concurrency=5',
      repoScan,
    ]);
  });
});
