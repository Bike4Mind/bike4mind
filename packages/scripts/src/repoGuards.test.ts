import { describe, it, expect, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readJobs, readSteps } from './ciWorkflowText';

/**
 * scripts/repo-guards.sh, the checks of ci.yml's `repo-guards` job that `pnpm verify` and the
 * pre-push hook also run. The behaviour cases copy the real script into a sandbox whose check
 * scripts are stubs, so they cover the aggregation and argument passing, not the checks.
 */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const SCRIPT = path.join(REPO_ROOT, 'scripts', 'repo-guards.sh');
const source = fs.readFileSync(SCRIPT, 'utf8');
const ci = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
const BASH = spawnSync('sh', ['-c', 'command -v bash'], { encoding: 'utf8' }).stdout.trim() || '/bin/bash';

const checkScripts = [...new Set([...source.matchAll(/scripts\/([\w.-]+\.(?:sh|mjs|py))/g)].map(m => m[1]))].filter(
  name => name !== 'repo-guards.sh'
);
const unittestFiles = [...source.matchAll(/-p '(test_\w+\.py)'/g)].map(m => m[1]);

const sandboxes: string[] = [];

afterEach(() => {
  while (sandboxes.length) fs.rmSync(sandboxes.pop()!, { recursive: true, force: true });
});

// Each stub prints its own name and arguments and exits 1 when listed in `failing`.
function makeSandbox(failing: string[] = []): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-guards-'));
  sandboxes.push(dir);
  const scripts = path.join(dir, 'scripts');
  fs.mkdirSync(scripts);
  fs.copyFileSync(SCRIPT, path.join(scripts, 'repo-guards.sh'));
  for (const name of checkScripts) {
    const code = failing.includes(name) ? 1 : 0;
    const body = name.endsWith('.sh')
      ? `echo "${name} $*"\nexit ${code}\n`
      : name.endsWith('.mjs')
        ? `console.log('${name}', process.argv.slice(2).join(' '));\nprocess.exit(${code});\n`
        : `import sys\nprint('${name}', ' '.join(sys.argv[1:]))\nsys.exit(${code})\n`;
    fs.writeFileSync(path.join(scripts, name), body);
  }
  for (const name of unittestFiles) {
    const assertion = failing.includes(name) ? 'False' : 'True';
    fs.writeFileSync(
      path.join(scripts, name),
      [
        'import os',
        'import sys',
        'import unittest',
        '',
        '',
        'class Stub(unittest.TestCase):',
        '    def test_stub(self):',
        "        sys.stderr.write('compose=%s\\n' % os.environ.get('B4M_PREFLIGHT_COMPOSE_TESTS', 'unset'))",
        `        self.assertTrue(${assertion})`,
        '',
      ].join('\n')
    );
  }
  return dir;
}

function runGuards(dir: string, args: string[], { gha = false } = {}) {
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GITHUB_ACTIONS;
  if (gha) env.GITHUB_ACTIONS = 'true';
  return spawnSync(BASH, [path.join(dir, 'scripts', 'repo-guards.sh'), ...args], { cwd: dir, env, encoding: 'utf8' });
}

describe('repo-guards job in ci.yml', () => {
  const body = readJobs(ci).find(job => job.name === 'repo-guards')?.body ?? '';
  const steps = readSteps(body);
  const guardStep = steps.find(step => /^\s*run: bash scripts\/repo-guards\.sh /m.test(step)) ?? '';

  it('runs the script with the resolved base and the PR head', () => {
    expect(guardStep, 'repo-guards does not run scripts/repo-guards.sh').not.toBe('');
    expect(guardStep).toMatch(/run: bash scripts\/repo-guards\.sh --base "\$GUARD_BASE" --head "\$GUARD_HEAD"$/m);
    expect(guardStep).toMatch(/GUARD_BASE: \$\{\{ steps\.guard-base\.outputs\.base \}\}$/m);
    expect(guardStep).toMatch(/GUARD_HEAD: \$\{\{ github\.event\.pull_request\.head\.sha \}\}$/m);
    expect(steps.some(step => /id: guard-base$/m.test(step) && step.includes('resolve-guard-base.sh'))).toBe(true);
  });

  it('passes the account-id deny lists through', () => {
    expect(guardStep).toMatch(/DENY_ACCOUNT_IDS: \$\{\{ vars\.DENY_ACCOUNT_IDS \}\}$/m);
    expect(guardStep).toMatch(/DENY_BRAND_DOMAINS: \$\{\{ vars\.DENY_BRAND_DOMAINS \}\}$/m);
  });

  it('does not also run an absorbed check as its own step', () => {
    const absorbed = [...checkScripts, ...unittestFiles].filter(name => name !== 'resolve-guard-base.sh');
    const others = steps.filter(step => step !== guardStep);
    for (const name of absorbed) {
      expect(
        others.filter(step => step.includes(name)),
        `${name} runs twice`
      ).toEqual([]);
    }
  });
});

describe('scripts/repo-guards.sh', () => {
  it('finds the check scripts it stubs', () => {
    expect(checkScripts).toContain('check-deploy-contract.py');
    expect(unittestFiles).toContain('test_selfhost_backup.py');
  });

  it('exits 0 when every check passes', () => {
    const r = runGuards(makeSandbox(), ['--base', 'base-sha', '--head', 'head-sha']);
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/^ok .* deploy-contract$/m);
    expect(r.stdout).not.toMatch(/^FAIL/m);
  });

  it('runs every check after a failure, then names each failure with its output', () => {
    const r = runGuards(makeSandbox(['check-no-baseapi.sh', 'check-deploy-contract.py']), ['--base', 'b']);
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/^FAIL .* no-baseapi$/m);
    expect(r.stdout).toMatch(/^FAIL .* deploy-contract$/m);
    expect(r.stdout).toMatch(/^ok .* no-account-ids$/m);
    expect(r.stdout).toContain('=== FAILED: no-baseapi (bash scripts/check-no-baseapi.sh)\ncheck-no-baseapi.sh');
    expect(r.stdout).toContain('=== FAILED: deploy-contract (python3 scripts/check-deploy-contract.py)');
    expect(r.stdout).toContain('2 check(s) failed');
  });

  it('fails on a failing python unittest file', () => {
    const r = runGuards(makeSandbox(['test_selfhost_backup.py']), ['--base', 'b']);
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/^FAIL .* selfhost-backup-tests$/m);
  });

  it('passes --base to the changed-lines checks and the provider inventory, and --head to migration ids', () => {
    const failing = ['check-no-control-bytes.sh', 'check-provider-call-inventory.mjs', 'check-migration-ids.mjs'];
    const r = runGuards(makeSandbox(failing), ['--base', 'base-sha', '--head', 'head-sha']);
    expect(r.stdout).toContain('check-no-control-bytes.sh --changed base-sha');
    expect(r.stdout).toContain('check-provider-call-inventory.mjs --base base-sha');
    expect(r.stdout).toContain('check-migration-ids.mjs --base base-sha --head head-sha');
  });

  it('under GitHub Actions, scans everything on an empty base and leaves the inventory base to the event', () => {
    const failing = ['check-no-control-bytes.sh', 'check-provider-call-inventory.mjs'];
    const r = runGuards(makeSandbox(failing), ['--base', '', '--head', ''], { gha: true });
    expect(r.stdout).toMatch(/^check-no-control-bytes\.sh --changed $/m);
    expect(r.stdout).toMatch(/^check-provider-call-inventory\.mjs $/m);
    expect(r.stdout).toMatch(/^skip +migration-ids/m);
  });

  // These would fail if they ran; locally a whole-tree scan fails on what main already holds.
  const needBase = [
    'check-provider-call-inventory.mjs',
    'check-no-control-bytes.sh',
    'check-no-smart-punctuation.sh',
    'check-migration-ids.mjs',
  ];

  it.each([
    ['an empty --base', ['--base', '']],
    ['no merge-base to default to', []],
  ])('locally skips the checks that need a base given %s', (_, args) => {
    const r = runGuards(makeSandbox(needBase), args);
    expect(r.status).toBe(0);
    for (const label of ['provider-call-inventory', 'no-control-bytes', 'no-smart-punctuation', 'migration-ids']) {
      expect(r.stdout).toMatch(new RegExp(`^skip +${label} \\(no base`, 'm'));
    }
  });

  it('locally skips the python suites unless the change touches scripts/ or .github/', () => {
    const dir = makeSandbox(['test_selfhost_backup.py']);
    const git = (...args: string[]) =>
      spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
        cwd: dir,
        encoding: 'utf8',
      });
    git('init', '-q');
    git('add', '-A');
    git('commit', '-qm', 'base');
    fs.writeFileSync(path.join(dir, 'notes.md'), 'docs only\n');
    const docsOnly = runGuards(dir, ['--base', 'HEAD']);
    expect(docsOnly.status).toBe(0);
    expect(docsOnly.stdout).toMatch(/^skip +selfhost-backup-tests \(nothing under scripts\/ or \.github\/ changed/m);
    expect(runGuards(dir, ['--base', 'HEAD'], { gha: true }).stdout).toMatch(/^FAIL .* selfhost-backup-tests$/m);
    fs.writeFileSync(path.join(dir, 'scripts', 'new_helper.py'), '\n');
    expect(runGuards(dir, ['--base', 'HEAD']).stdout).toMatch(/^FAIL .* selfhost-backup-tests$/m);
  });

  it('runs the compose tests and scans untracked files under GitHub Actions only', () => {
    const failing = ['test_selfhost_production_preflight.py', 'check-no-account-ids.sh'];
    const local = runGuards(makeSandbox(failing), ['--base', 'b']).stdout;
    expect(local).toContain('compose=unset');
    expect(local).toMatch(/^check-no-account-ids\.sh --tracked$/m);
    const gha = runGuards(makeSandbox(failing), ['--base', 'b'], { gha: true }).stdout;
    expect(gha).toContain('compose=1');
    expect(gha).toMatch(/^check-no-account-ids\.sh $/m);
  });

  it('groups each check and annotates each failure under GitHub Actions', () => {
    const r = runGuards(makeSandbox(['check-deploy-contract.py']), ['--base', 'b'], { gha: true });
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/^::group::no-baseapi \(\d+s\)$/m);
    expect(r.stdout).toMatch(
      /^::error title=Repo Guards \/ deploy-contract::python3 scripts\/check-deploy-contract\.py exited 1$/m
    );
    expect(r.stdout.match(/^::group::/gm)?.length).toBe(r.stdout.match(/^::endgroup::/gm)?.length);
  });

  it('pauses workflow commands while repeating failures, so a check annotates only once', () => {
    const r = runGuards(makeSandbox(['check-deploy-contract.py']), ['--base', 'b'], { gha: true });
    const token = /^::stop-commands::(\S+)$/m.exec(r.stdout)?.[1];
    expect(token, 'no ::stop-commands:: before the repeat').toBeDefined();
    const paused = r.stdout.slice(r.stdout.indexOf(`::stop-commands::${token}`), r.stdout.indexOf(`::${token}::`));
    expect(paused).toContain('=== FAILED: deploy-contract');
    expect(runGuards(makeSandbox(['check-deploy-contract.py']), ['--base', 'b']).stdout).not.toContain('::');
  });

  it('rejects an unknown argument or a flag with no value', () => {
    expect(runGuards(makeSandbox(), ['--bogus']).status).toBe(2);
    expect(runGuards(makeSandbox(), ['--base']).status).toBe(2);
  });
});
