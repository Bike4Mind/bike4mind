import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  forwardedConcurrency,
  keepsFullCoverage,
  needsFullRun,
  needsInfraTypecheck,
  nodeVersionNotice,
  packageOfFile,
  packagesReachedByForeignInputs,
  parseArgs,
  parseTurboLs,
  planLint,
  planRepoChecks,
  planTurboRuns,
  readTurboJson,
  resolveForeignInput,
  selectAffected,
  stampCovers,
  stampFor,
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

  it('runs workers only for the apps/client files it reads', () => {
    expect(reached(['apps/client/global.d.ts'])).toContain('@bike4mind/workers');
    expect(reached(['apps/client/vitest.setup.ts'], ['test'])).toContain('@bike4mind/workers');
    expect(reached(['apps/client/server/utils/foo.ts'])).not.toContain('@bike4mind/workers');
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
      changedFiles: ['apps/client/vitest.setup.ts', 'docs-site/a.md'],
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

describe('planTurboRuns', () => {
  const selection = { changed: ['@bike4mind/common'], extra: ['@bike4mind/workers'], root: false };

  it('typechecks with dependents but tests the changed packages only', () => {
    expect(planTurboRuns({ tasks: ['typecheck', 'test'], selection, fullGraph: false, full: false })).toEqual([
      { tasks: ['typecheck'], filters: ['--filter=...@bike4mind/common', '--filter=@bike4mind/workers'] },
      { tasks: ['test'], filters: ['--filter=@bike4mind/common', '--filter=@bike4mind/workers'] },
    ]);
  });

  it('typechecks the whole graph for a root config change, still testing only what changed', () => {
    expect(planTurboRuns({ tasks: ['typecheck', 'test'], selection, fullGraph: true, full: false })).toEqual([
      { tasks: ['typecheck'], filters: [] },
      { tasks: ['test'], filters: ['--filter=@bike4mind/common', '--filter=@bike4mind/workers'] },
    ]);
  });

  it('runs nothing when no package changed', () => {
    const none = { changed: [], extra: [], root: false };
    expect(planTurboRuns({ tasks: ['typecheck', 'test'], selection: none, fullGraph: false, full: false })).toEqual([]);
  });

  it('runs every task over the whole graph for --full', () => {
    expect(planTurboRuns({ tasks: ['typecheck', 'test'], selection, fullGraph: false, full: true })).toEqual([
      { tasks: ['typecheck', 'test'], filters: [] },
    ]);
  });
});

describe('needsInfraTypecheck', () => {
  it('runs for infra and the source infra compiles', () => {
    expect(needsInfraTypecheck(['infra/waf.ts'])).toBe(true);
    expect(needsInfraTypecheck(['sst.config.ts'])).toBe(true);
    expect(needsInfraTypecheck(['apps/client/server/a.ts'])).toBe(true);
    expect(needsInfraTypecheck(['b4m-core/common/src/a.ts'])).toBe(true);
  });

  it('skips for packages infra never reaches', () => {
    expect(needsInfraTypecheck(['apps/desktop/src/a.ts', 'packages/cli/src/b.ts', 'docs-site/c.md'])).toBe(false);
    expect(needsInfraTypecheck([])).toBe(false);
  });
});

describe('planLint', () => {
  const exists = file => !file.includes('deleted');

  it('lints changed, existing source files only', () => {
    expect(planLint(['a/x.ts', 'a/y.md', 'a/deleted.ts', 'b/z.mjs'], exists)).toEqual({
      mode: 'files',
      files: ['a/x.ts', 'b/z.mjs'],
      configChanged: false,
    });
  });

  it('flags a lint config change but still lints only the changed files', () => {
    expect(planLint(['eslint.config.mjs'], exists)).toEqual({
      mode: 'files',
      files: ['eslint.config.mjs'],
      configChanged: true,
    });
    expect(planLint(['eslint-suppressions.json'], exists)).toEqual({ mode: 'skip', configChanged: true });
    expect(planLint(['pnpm-lock.yaml', 'package.json'], exists)).toEqual({ mode: 'skip', configChanged: true });
    expect(planLint(['apps/client/package.json', 'apps/client/a.ts'], exists)).toEqual({
      mode: 'files',
      files: ['apps/client/a.ts'],
      configChanged: false,
    });
  });

  it('runs the full lint only for a full run', () => {
    expect(planLint(['a/x.ts'], exists, { full: true })).toEqual({ mode: 'full' });
  });

  it('skips when nothing lintable changed', () => {
    expect(planLint(['docs/a.md'], exists)).toEqual({ mode: 'skip', configChanged: false });
  });
});

describe('parseArgs', () => {
  it('passes unknown flags through to turbo', () => {
    expect(parseArgs(['--tasks', 'typecheck', '--no-lint', '--concurrency=4'])).toEqual({
      tasks: ['typecheck'],
      lint: false,
      guards: true,
      full: false,
      repoScan: false,
      dry: false,
      skipIfVerified: false,
      turboArgs: ['--concurrency=4'],
    });
  });

  it('reads --skip-if-verified as its own flag, not a turbo arg', () => {
    expect(parseArgs(['--skip-if-verified'])).toMatchObject({ skipIfVerified: true, turboArgs: [] });
  });

  it('turns the repo guards off with --no-guards only', () => {
    expect(parseArgs([]).guards).toBe(true);
    expect(parseArgs(['--no-guards'])).toMatchObject({ guards: false, lint: true, turboArgs: [] });
  });

  it('reads --full and --repo-scan as its own flags', () => {
    expect(parseArgs(['--full', '--repo-scan'])).toMatchObject({ full: true, repoScan: true, turboArgs: [] });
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

  it('runs the guards but leaves the repo-scan tests to CI for plain `pnpm verify`', () => {
    expect(planRepoChecks(parseArgs([]), 'abc123', ['--concurrency=2'])).toEqual({ guards, repoScan: [] });
  });

  it('builds core before the repo-scan tests with --repo-scan or --full', () => {
    expect(planRepoChecks(parseArgs(['--repo-scan']), 'abc123', ['--concurrency=2'])).toEqual({ guards, repoScan });
    expect(planRepoChecks(parseArgs(['--full']), 'abc123', ['--concurrency=2'])).toEqual({ guards, repoScan });
  });

  it('runs the guards but not the repo-scan tests for the pre-push hook', () => {
    const [, script, ...args] = rootPackage.scripts['pre-push'].split(' ');
    expect(script).toBe('scripts/verify-affected.mjs');
    expect(planRepoChecks(parseArgs(args), 'abc123', ['--concurrency=2'])).toEqual({ guards, repoScan: [] });
  });

  it('honours --no-guards', () => {
    expect(planRepoChecks(parseArgs(['--no-guards', '--repo-scan']), 'abc123', ['--concurrency=2'])).toEqual({
      guards: null,
      repoScan,
    });
  });

  it('hands the guards an empty base, never their own origin/main default, without a merge-base', () => {
    expect(planRepoChecks(parseArgs([]), undefined).guards).toEqual(['bash', ['scripts/repo-guards.sh', '--base', '']]);
  });
});

describe('keepsFullCoverage', () => {
  it('accepts turbo args that do not narrow the run', () => {
    expect(keepsFullCoverage([])).toBe(true);
    expect(keepsFullCoverage(['--concurrency', '4', '--continue', '--force', '--concurrency=2'])).toBe(true);
  });

  it('rejects anything else, such as a filter', () => {
    expect(keepsFullCoverage(['--filter=@bike4mind/client'])).toBe(false);
    expect(keepsFullCoverage(['--concurrency=4', '--only'])).toBe(false);
  });
});

describe('stampCovers', () => {
  const verify = parseArgs([]);
  const prePush = parseArgs(rootPackage.scripts['pre-push'].split(' ').slice(2));
  const stamp = stampFor(verify, 'tree-a', 'base-a');

  it('lets the pre-push hook skip a tree that `pnpm verify` passed', () => {
    expect(stampCovers(stamp, stampFor(prePush, 'tree-a', 'base-a'))).toBe(true);
  });

  it('reruns for a different tree or merge-base', () => {
    expect(stampCovers(stamp, stampFor(prePush, 'tree-b', 'base-a'))).toBe(false);
    expect(stampCovers(stamp, stampFor(prePush, 'tree-a', 'base-b'))).toBe(false);
    expect(stampCovers(stampFor(verify, 'tree-a', undefined), stampFor(prePush, 'tree-a', 'base-a'))).toBe(false);
  });

  it('reruns when the stamp skipped a check the hook wants', () => {
    const noGuards = stampFor(parseArgs(['--no-guards']), 'tree-a', 'base-a');
    const testOnly = stampFor(parseArgs(['--tasks', 'test']), 'tree-a', 'base-a');
    expect(stampCovers(noGuards, stampFor(prePush, 'tree-a', 'base-a'))).toBe(false);
    expect(stampCovers(testOnly, stampFor(prePush, 'tree-a', 'base-a'))).toBe(false);
  });

  it('never trusts a missing or malformed stamp', () => {
    const wanted = stampFor(prePush, 'tree-a', 'base-a');
    expect(stampCovers(null, wanted)).toBe(false);
    expect(stampCovers({ tree: 'tree-a', mergeBase: 'base-a', guards: true }, wanted)).toBe(false);
  });
});

describe('forwardedConcurrency', () => {
  it("forwards the user's --concurrency in either form", () => {
    expect(forwardedConcurrency(['--force', '--concurrency=4'])).toEqual(['--concurrency=4']);
    expect(forwardedConcurrency(['--concurrency', '3', '--force'])).toEqual(['--concurrency', '3']);
  });
});

describe('parseTurboLs', () => {
  const json = JSON.stringify(
    { packages: { count: 1, items: [{ name: '@bike4mind/common', path: 'b4m-core/common' }] } },
    null,
    2
  );

  it('parses clean turbo ls output', () => {
    expect(parseTurboLs(`${json}\n`)).toEqual({ '@bike4mind/common': 'b4m-core/common' });
  });

  it('skips a pnpm engine warning whose text contains braces', () => {
    const warning =
      ' WARN  Unsupported engine: wanted: {"node":">=24.0.0"} (current: {"node":"v22.22.3","pnpm":"10.34.1"})\n';
    expect(parseTurboLs(`${warning}${json}\n`)).toEqual({ '@bike4mind/common': 'b4m-core/common' });
  });

  it('names the output when it holds no JSON object', () => {
    expect(() => parseTurboLs(' WARN  something\n')).toThrow(/printed no JSON object:\nWARN {2}something/);
  });
});

describe('nodeVersionNotice', () => {
  it('is null at or above the pinned major', () => {
    expect(nodeVersionNotice('24\n', '24.18.0')).toBeNull();
    expect(nodeVersionNotice('v24', '25.0.0')).toBeNull();
  });

  it('names both versions below the pinned major', () => {
    expect(nodeVersionNotice('24\n', '22.22.3')).toBe(
      'verify: running on Node 22.22.3, but .nvmrc pins 24; switch with `nvm use` if checks misbehave.'
    );
  });

  it('is null for an unreadable pin', () => {
    expect(nodeVersionNotice('lts/*', '22.22.3')).toBeNull();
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
