#!/usr/bin/env node

// The local "verify before pushing" loop: typecheck (tsgo, the same
// `typecheck` CI gates on), test and lint only what this branch changed against
// $TURBO_SCM_BASE (default origin/main). Every run also starts with CI's repo guards except
// actionlint (scripts/repo-guards.sh). The whole-repo checks (the full graph, the full lint and the
// repo-scan tests) are CI's job: locally they run only with --full or --repo-scan.
//
//   node scripts/verify-affected.mjs [--tasks typecheck,test] [--no-lint] [--no-guards] [--full]
//                                    [--repo-scan] [--dry] [turbo args...]
//
// Typecheck runs the packages owning a changed file plus their dependents, so a changed type in
// b4m-core/common fails here rather than in CI. Tests run the owning packages only; dependents'
// tests are left to CI's test-shards job, which selects through selectAffected below
// (scripts/ci-affected-tests.mjs). Both are widened by the cross-package inputs in turbo.json:
// @bike4mind/workers typechecks apps/client source, server-utils tests read apps/client/pages, and
// so on. Neither --affected nor a [ref] filter follows those edges, so a client-only change would
// skip workers. Unknown arguments go to turbo (e.g. --concurrency=4).
//
// A passing run records what it checked in a per-worktree stamp (see STAMP_FILE). The pre-push hook
// passes --skip-if-verified, which skips the whole run when the stamp already covers the working
// tree being pushed, so a branch verified before `git commit && git push` is not checked twice.

import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, matchesGlob, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export const DEFAULT_TASKS = ['typecheck', 'test'];

// A change to any of these can move every package's result, so they run the full graph.
const FULL_RUN_FILES = ['turbo.json', 'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'tsconfig.json'];

// A change here can flip the verdict for files this branch never touched: the lint config, or a
// root manifest/lockfile change that moves an eslint plugin or typescript-eslint version.
const FULL_LINT_GLOBS = [
  'package.json',
  'pnpm-lock.yaml',
  'eslint.config.mjs',
  'eslint-suppressions.json',
  'eslint-rules/**',
];

const LINTABLE = /\.(?:[cm]?js|jsx|[cm]?ts|tsx)$/;

// turbo.json is JSONC; every comment in it is a whole line (pinned by turbo-test-cache.test.mjs).
export function readTurboJson(root = repoRoot) {
  const text = readFileSync(join(root, 'turbo.json'), 'utf8');
  return JSON.parse(text.replace(/^\s*\/\/.*$/gm, ''));
}

// Resolves a task input to a repo-relative glob when it points outside the package's own
// directory. Inputs inside the package are already covered by turbo's [ref] filter.
export function resolveForeignInput(input, packageDir) {
  if (input.startsWith('!') || input.startsWith('$TURBO_DEFAULT$')) return null;
  if (input.startsWith('$TURBO_ROOT$/')) return input.slice('$TURBO_ROOT$/'.length);
  if (!input.startsWith('../')) return null;
  return posix.normalize(posix.join(packageDir, input));
}

// Packages whose `<pkg>#<task>` inputs reach a changed file outside the package.
export function packagesReachedByForeignInputs({ turbo, packageDirs, tasks, changedFiles }) {
  const reached = new Set();
  for (const [key, config] of Object.entries(turbo.tasks)) {
    const [name, task] = key.split('#');
    if (!task || !tasks.includes(task)) continue;
    const packageDir = packageDirs[name];
    if (!packageDir) continue;
    const globs = (config.inputs ?? []).map(input => resolveForeignInput(input, packageDir)).filter(Boolean);
    if (changedFiles.some(file => globs.some(glob => matchesGlob(file, glob)))) reached.add(name);
  }
  return reached;
}

export function needsFullRun(changedFiles, turbo) {
  const globals = turbo.globalDependencies ?? [];
  return changedFiles.some(file => FULL_RUN_FILES.includes(file) || globals.some(glob => matchesGlob(file, glob)));
}

// The workspace package owning a repo-relative path: the deepest package directory containing it.
export function packageOfFile(file, packageDirs) {
  let owner = null;
  let ownerDepth = -1;
  for (const [name, dir] of Object.entries(packageDirs)) {
    if (file.startsWith(`${dir}/`) && dir.length > ownerDepth) {
      owner = name;
      ownerDepth = dir.length;
    }
  }
  return owner;
}

// The packages owning a changed file, and those reached only through a foreign input.
export function selectPackages({ changedFiles, turbo, packageDirs, tasks }) {
  const owners = changedFiles.map(file => packageOfFile(file, packageDirs));
  const changed = new Set(owners.filter(Boolean));
  const reached = packagesReachedByForeignInputs({ turbo, packageDirs, tasks, changedFiles });
  return {
    changed: [...changed].sort(),
    extra: [...reached].filter(name => !changed.has(name)).sort(),
    // A file outside every package belongs to the root package, as in turbo's [ref] filter, so a
    // root task such as //#typecheck still runs.
    root: owners.includes(null),
  };
}

// CI's selection (scripts/ci-affected-tests.mjs): `changed` run with their dependents, `extra`
// (reached only through a foreign input) without.
export function selectAffected(input) {
  if (needsFullRun(input.changedFiles, input.turbo)) return { full: true };
  return { full: false, ...selectPackages(input) };
}

export function turboFilters({ changed, extra, root = false }, { dependents = true } = {}) {
  return [
    ...changed.map(name => (dependents ? `--filter=...${name}` : `--filter=${name}`)),
    ...extra.map(name => `--filter=${name}`),
    ...(root ? ['--filter=//'] : []),
  ];
}

const isTypecheck = task => task.startsWith('typecheck');

// The turbo runs for a local verify: typecheck tasks over the selection plus dependents (or the
// whole graph when `fullGraph`), every other task over the owning packages only. A full run
// (--full) is one unfiltered run of every task, as CI does on main.
export function planTurboRuns({ tasks, selection, fullGraph, full }) {
  if (full) return tasks.length ? [{ tasks, filters: [] }] : [];
  const runs = [];
  const typecheck = tasks.filter(isTypecheck);
  const rest = tasks.filter(task => !isTypecheck(task));
  if (typecheck.length) {
    if (fullGraph) runs.push({ tasks: typecheck, filters: [] });
    else {
      const filters = turboFilters(selection);
      if (filters.length) runs.push({ tasks: typecheck, filters });
    }
  }
  if (rest.length) {
    const filters = turboFilters(selection, { dependents: false });
    if (filters.length) runs.push({ tasks: rest, filters });
  }
  return runs;
}

// What infra/tsconfig.json compiles: infra itself plus the source it imports by relative path
// (client, workers, b4m-core, server-utils, scripts). A change anywhere else cannot move its result.
const INFRA_TYPECHECK_GLOBS = [
  'infra/**',
  'sst.config.ts',
  'sst-env.d.ts',
  'apps/client/**',
  'apps/workers/**',
  'b4m-core/**',
  'packages/server-utils/**',
  'packages/database/**',
  'scripts/**',
];

export function needsInfraTypecheck(changedFiles) {
  return changedFiles.some(file => INFRA_TYPECHECK_GLOBS.some(glob => matchesGlob(file, glob)));
}

// A lint-config change lints only the changed files locally unless `full`; CI runs the full lint.
export function planLint(changedFiles, fileExists, { full = false } = {}) {
  if (full) return { mode: 'full' };
  const configChanged = changedFiles.some(file => FULL_LINT_GLOBS.some(glob => matchesGlob(file, glob)));
  const files = changedFiles.filter(file => LINTABLE.test(file) && fileExists(file));
  return files.length ? { mode: 'files', files, configChanged } : { mode: 'skip', configChanged };
}

// The checks package selection cannot scope. The guards are CI's `repo-guards` job minus actionlint;
// the repo-scan tests (`*.repo.test.*`, CI's misc leg) read files outside their package, such as
// apps/workers, and import built core packages that the affected `test` run may not have built.
// With no merge-base the guards get an empty base and skip their changed-lines checks.
// They are slow, uncached and serial, so locally they are opt-in (--repo-scan or --full).
export function planRepoChecks({ tasks, guards, repoScan, full }, mergeBase, concurrency = []) {
  return {
    guards: guards ? ['bash', ['scripts/repo-guards.sh', '--base', mergeBase ?? '']] : null,
    repoScan:
      tasks.includes('test') && (repoScan || full)
        ? [
            ['pnpm', ['run', 'turbo:core:build', ...concurrency]],
            ['pnpm', ['--recursive', '--if-present', '--workspace-concurrency=1', 'run', 'test:repo']],
          ]
        : [],
  };
}

export function parseArgs(argv) {
  const options = {
    tasks: DEFAULT_TASKS,
    lint: true,
    guards: true,
    full: false,
    repoScan: false,
    dry: false,
    skipIfVerified: false,
    turboArgs: [],
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--tasks') {
      if (i + 1 >= argv.length) throw new Error('verify: --tasks needs a value, e.g. --tasks typecheck,test');
      options.tasks = argv[++i].split(',').filter(Boolean);
    } else if (arg.startsWith('--tasks=')) options.tasks = arg.slice('--tasks='.length).split(',').filter(Boolean);
    else if (arg === '--no-lint') options.lint = false;
    else if (arg === '--no-guards') options.guards = false;
    else if (arg === '--full') options.full = true;
    else if (arg === '--repo-scan') options.repoScan = true;
    else if (arg === '--dry') options.dry = true;
    else if (arg === '--skip-if-verified') options.skipIfVerified = true;
    else options.turboArgs.push(arg);
  }
  return options;
}

function git(args) {
  return execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' }).split('\n').filter(Boolean);
}

// Lives in the worktree's own git dir, so worktrees never share one and it is never committed.
const STAMP_FILE = 'b4m-verify-stamp.json';

// Turbo args that do not narrow what a run checks; a run with any other turbo arg (a --filter, say)
// checked less than its tasks imply, so it leaves no stamp.
export function keepsFullCoverage(turboArgs) {
  for (let i = 0; i < turboArgs.length; i++) {
    const arg = turboArgs[i];
    if (arg === '--concurrency') i++;
    else if (!(arg.startsWith('--concurrency=') || arg === '--continue' || arg === '--force')) return false;
  }
  return true;
}

// What a run checks: the content of the working tree (tracked and untracked files, not ignored ones),
// the merge-base that picked the affected packages, and which checks ran.
export function stampFor(options, tree, mergeBase) {
  return { tree, mergeBase: mergeBase ?? null, tasks: options.tasks, guards: options.guards, lint: options.lint };
}

export function stampCovers(stamp, wanted) {
  if (!stamp || stamp.tree !== wanted.tree || stamp.mergeBase !== wanted.mergeBase) return false;
  if ((wanted.guards && !stamp.guards) || (wanted.lint && !stamp.lint)) return false;
  return Array.isArray(stamp.tasks) && wanted.tasks.every(task => stamp.tasks.includes(task));
}

function stampPath() {
  return resolve(repoRoot, git(['rev-parse', '--git-path', STAMP_FILE])[0]);
}

function readStamp() {
  try {
    return JSON.parse(readFileSync(stampPath(), 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn(`verify: ignoring an unreadable stamp (${error.message}).`);
    return null;
  }
}

function removeStamp() {
  try {
    unlinkSync(stampPath());
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

// The tree object the working tree would commit as: `git add --all` into a throwaway copy of the
// index, so the real index and staging are untouched. After `git commit`, it equals HEAD^{tree}.
// Null when it cannot be computed, which means no stamp is written or trusted.
function workingTreeHash() {
  const dir = mkdtempSync(join(tmpdir(), 'b4m-verify-'));
  try {
    const index = join(dir, 'index');
    const realIndex = resolve(repoRoot, git(['rev-parse', '--git-path', 'index'])[0]);
    if (existsSync(realIndex)) copyFileSync(realIndex, index);
    const env = { ...process.env, GIT_INDEX_FILE: index };
    execFileSync('git', ['add', '--all'], { cwd: repoRoot, env, stdio: 'ignore' });
    return execFileSync('git', ['write-tree'], { cwd: repoRoot, env, encoding: 'utf8' }).trim();
  } catch (error) {
    console.warn(`verify: cannot hash the working tree, so no verify stamp is used (${error.message}).`);
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function changedFilesSince(mergeBase) {
  // Deleted files count: removing a client file can break the workers typecheck. --no-renames
  // keeps the old path of a move, which rename detection would otherwise drop.
  const tracked = git(['diff', '--no-renames', '--name-only', mergeBase]);
  const untracked = git(['ls-files', '--others', '--exclude-standard']);
  return [...new Set([...tracked, ...untracked])];
}

// Name -> directory of the workspace packages `turbo ls` resolves for these filters (all when none).
export function readPackageDirs(filters = []) {
  let out;
  try {
    out = execFileSync('pnpm', ['--silent', 'exec', 'turbo', 'ls', ...filters, '--output=json'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    const reason = String(error.stderr ?? '').trim() || error.message;
    throw new Error(`\`turbo ls\` failed (is \`pnpm install\` done?)\n${reason}`);
  }
  return parseTurboLs(out);
}

// pnpm can print warnings to stdout ahead of the JSON (its engine warning even contains braces), so
// parsing starts at the first line that opens an object.
export function parseTurboLs(out) {
  const start = out.search(/^\{\s*$/m);
  if (start === -1) throw new Error(`\`turbo ls\` printed no JSON object:\n${out.trim()}`);
  const { packages } = JSON.parse(out.slice(start));
  return Object.fromEntries(packages.items.map(({ name, path }) => [name, path]));
}

// Null when the running Node major meets .nvmrc, else a one-line notice.
export function nodeVersionNotice(nvmrc, version = process.versions.node) {
  const wanted = Number.parseInt(String(nvmrc).trim().replace(/^v/, ''), 10);
  const current = Number.parseInt(version, 10);
  if (!Number.isFinite(wanted) || current >= wanted) return null;
  return `verify: running on Node ${version}, but .nvmrc pins ${wanted}; switch with \`nvm use\` if checks misbehave.`;
}

// Worktrees on one machine share a content-addressed turbo cache; a per-worktree one rebuilds every
// upstream package in each fresh worktree. An explicit TURBO_CACHE_DIR wins.
function turboEnv() {
  return { ...process.env, TURBO_CACHE_DIR: process.env.TURBO_CACHE_DIR || join(homedir(), '.cache', 'turbo-b4m') };
}

// Turbo's default is 10 concurrent multi-threaded tasks, which oversubscribes the host when several
// sessions push at once. TURBO_CONCURRENCY is this script's own override, not a turbo variable.
function concurrencyArgs(turboArgs) {
  if (turboArgs.some(arg => arg === '--concurrency' || arg.startsWith('--concurrency='))) return [];
  return [`--concurrency=${process.env.TURBO_CONCURRENCY || '25%'}`];
}

// The user's own --concurrency (either form), or the default, for a turbo run that takes no other
// turbo args.
export function forwardedConcurrency(turboArgs) {
  const i = turboArgs.findIndex(arg => arg === '--concurrency' || arg.startsWith('--concurrency='));
  if (i === -1) return concurrencyArgs([]);
  return turboArgs[i] === '--concurrency' ? turboArgs.slice(i, i + 2) : [turboArgs[i]];
}

// Each vitest pool defaults to every core; under turbo's 25% task concurrency, 25% workers per pool
// keeps one run near the whole box. An explicit VITEST_MAX_WORKERS wins.
function childEnv() {
  return { ...turboEnv(), VITEST_MAX_WORKERS: process.env.VITEST_MAX_WORKERS || '25%' };
}

function run(command, args, dry) {
  console.log(`\n$ ${[command, ...args].join(' ')}`);
  if (dry) return;
  const { status, error } = spawnSync(command, args, { cwd: repoRoot, stdio: 'inherit', env: childEnv() });
  if (error) throw error;
  if (status !== 0) process.exit(status ?? 1);
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const nvmrc = join(repoRoot, '.nvmrc');
  const notice = existsSync(nvmrc) ? nodeVersionNotice(readFileSync(nvmrc, 'utf8')) : null;
  if (notice) console.warn(notice);
  const base = process.env.TURBO_SCM_BASE || 'origin/main';

  let mergeBase;
  try {
    [mergeBase] = git(['merge-base', base, 'HEAD']);
  } catch {
    console.warn(`verify: no merge-base with ${base}; running the whole repo, as with --full.`);
  }

  const tree = options.dry ? null : workingTreeHash();
  if (options.skipIfVerified && tree && stampCovers(readStamp(), stampFor(options, tree, mergeBase))) {
    console.log(
      `verify: \`pnpm verify\` already passed on this exact tree; skipping. Delete ${stampPath()} to force a rerun.`
    );
    return;
  }
  // A run that would stamp clears the old stamp first, so a failing run never leaves one behind.
  const stamps = tree !== null && keepsFullCoverage(options.turboArgs);
  if (stamps) removeStamp();

  // Without a merge-base nothing can be scoped, so the run is the whole repo, as with --full.
  const full = options.full || !mergeBase;
  const changedFiles = mergeBase ? changedFilesSince(mergeBase) : [];
  const turbo = readTurboJson();
  const repoChecks = planRepoChecks({ ...options, full }, mergeBase, forwardedConcurrency(options.turboArgs));

  if (repoChecks.guards) run(...repoChecks.guards, options.dry);

  if (options.tasks.length) {
    let selection = { changed: [], extra: [], root: false };
    if (!full) {
      try {
        selection = selectPackages({ changedFiles, turbo, packageDirs: readPackageDirs(), tasks: options.tasks });
      } catch (error) {
        console.error(`verify: ${error.message}`);
        process.exit(1);
      }
      if (selection.extra.length) {
        console.log(`verify: also running ${selection.extra.join(', ')} (cross-package inputs in turbo.json)`);
      }
    }
    const fullGraph = needsFullRun(changedFiles, turbo);
    if (fullGraph && !full) console.log('verify: root config changed; typechecking the whole graph.');
    const runs = planTurboRuns({ tasks: options.tasks, selection, fullGraph, full });
    if (!runs.length) console.log('\nverify: no workspace package changed; skipping turbo.');
    const turboTail = [...concurrencyArgs(options.turboArgs), ...options.turboArgs];
    for (const { tasks, filters } of runs) {
      run('pnpm', ['exec', 'turbo', 'run', ...tasks, ...filters, ...turboTail], options.dry);
    }
    if (options.tasks.some(isTypecheck)) {
      if (full || fullGraph || needsInfraTypecheck(changedFiles))
        run('pnpm', ['run', 'typecheck:infra:local'], options.dry);
      else console.log('\nverify: nothing infra compiles changed; skipping the infra typecheck.');
    }
  }

  for (const command of repoChecks.repoScan) run(...command, options.dry);

  if (options.lint) {
    const lint = planLint(changedFiles, file => existsSync(join(repoRoot, file)), { full });
    if (lint.configChanged) {
      console.log('\nverify: lint config changed; linting changed files only (`--full` or CI runs the full lint).');
    }
    if (lint.mode === 'skip') console.log('\nverify: no lintable files changed; skipping lint.');
    else if (lint.mode === 'full') run('pnpm', ['run', 'lint:check'], options.dry);
    else run('pnpm', ['run', 'lint:check:files', '--no-warn-ignored', ...lint.files], options.dry);
  }

  if (!stamps) return;
  // A file edited while the checks ran means they may have checked neither version.
  if (workingTreeHash() !== tree) {
    console.warn('verify: the working tree changed during the run, so it is not stamped as verified.');
    return;
  }
  writeFileSync(stampPath(), `${JSON.stringify(stampFor(options, tree, mergeBase))}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
