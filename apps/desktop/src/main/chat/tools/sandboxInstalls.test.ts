import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  chosenByCall,
  desktopInstallCaches,
  installDecision,
  installLaunch,
  pnpmStorePath,
  safeStore,
  type InstallContext,
  type NpmFamilyPart,
} from './sandboxInstalls';
import { buildProfile } from './sandbox';
import { githubLoginAllowed, githubLoginUse, npmFamilyParts, proxyDeferral } from './sandboxRouting';
import type { ShellScan } from './shellScan';

const scanOf = (texts: string[]): ShellScan =>
  ({
    commands: texts.map(text => ({ text, always: text, coverable: true, words: text })),
    directories: [],
    ungranted: [],
    envFiles: [],
    outbound: [],
    potentialOutbound: false,
    sends: [],
    readOnly: false,
  }) as unknown as ShellScan;

const partsOf = (command: string): NpmFamilyPart[] => npmFamilyParts(scanOf(command.split(' && ')));

let base: string;
let home: string;
let project: string;
let store: string;
let context: InstallContext;

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'b4m-installs-')));
  home = join(base, 'home');
  project = join(base, 'work', 'app');
  store = join(home, 'Library', 'pnpm', 'store');
  await mkdir(store, { recursive: true });
  await mkdir(project, { recursive: true });
  context = { roots: [project], protectedPaths: [join(home, 'Library', 'Application Support', 'b4m')], env: {}, home };
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe('npmFamilyParts', () => {
  it.each([
    ['pnpm install', ['pnpm']],
    ['pnpm i', ['pnpm']],
    ['pnpm dlx create-vite', ['pnpm']],
    ['pnpx cowsay', ['pnpm']],
    ['npm ci', ['npm']],
    ['npm exec tsx x.ts', ['npm']],
    ['npx tsx x.ts', ['npm']],
    ['cd web && pnpm add zod && npx prettier .', ['pnpm', 'npm']],
    ['yarn add zod', []],
    ['bun install', []],
    ['pip install requests', []],
    ['pnpm test', []],
  ])('%s -> %j', (text, managers) => {
    expect(partsOf(text).map(part => part.manager)).toEqual(managers);
  });
});

describe('chosenByCall: the call never picks what becomes writable', () => {
  it.each([
    'npm_config_cache=/x npm ci',
    'NPM_CONFIG_CACHE=/x npm ci',
    'npm_config_store_dir=/x pnpm install',
    'export npm_config_store_dir=/x && pnpm install',
    'export NPM_CONFIG_PREFIX=/x && npm ci',
    'PNPM_HOME=/x pnpm install',
    'export PNPM_HOME=/x && pnpm install',
    'XDG_CACHE_HOME=/x pnpm install',
    'HOME=/x pnpm install',
    'export HOME=/x && npx tsx x.ts',
    'declare -x HOME && npm ci',
    'env npm_config_cache=/x npm ci',
    'pnpm install --store-dir /x',
    'pnpm install --store-dir=/x',
    'pnpm install --config.store-dir=/x',
    'npm ci --cache /x',
    'npm ci --cache=/x',
    'pnpm dlx --cache-dir /x cowsay',
    'npm ci --prefix /x',
    'npm ci --userconfig /x/.npmrc',
    'npm ci --globalconfig /x/npmrc',
  ])('%s', command => {
    expect(chosenByCall(command, partsOf(command))).toBe(true);
    expect(installDecision(command, partsOf(command), context)).toEqual({ kind: 'deferred', reason: 'store-unsafe' });
  });

  it.each(['pnpm install', 'npm ci --ignore-scripts', 'npx tsx x.ts', 'GOHOME=1 pnpm install'])('%s', command => {
    expect(chosenByCall(command, partsOf(command))).toBe(false);
  });
});

describe('installDecision', () => {
  it('lets npm and npx in with no folder of the user granted', () => {
    expect(installDecision('npm ci', partsOf('npm ci'), context)).toEqual({ kind: 'inside', stores: [], pnpm: false });
    expect(installDecision('npx tsx x.ts', partsOf('npx tsx x.ts'), context)).toEqual({
      kind: 'inside',
      stores: [],
      pnpm: false,
    });
  });

  it("grants pnpm the user's real store, read from this app's environment", async () => {
    expect(installDecision('pnpm install', partsOf('pnpm install'), context)).toEqual({
      kind: 'inside',
      stores: [store],
      pnpm: true,
    });
    const moved = join(base, 'stores', 'pnpm');
    await mkdir(moved, { recursive: true });
    const env = { npm_config_store_dir: moved };
    expect(installDecision('pnpm i', partsOf('pnpm i'), { ...context, env })).toEqual({
      kind: 'inside',
      stores: [moved],
      pnpm: true,
    });
  });

  it('needs no grant for a store already inside the roots', () => {
    const env = { npm_config_store_dir: join(project, '.pnpm-store') };
    expect(installDecision('pnpm i', partsOf('pnpm i'), { ...context, env })).toEqual({
      kind: 'inside',
      stores: [],
      pnpm: true,
    });
  });

  it.each(['npm i -g tsx', 'npm install --global tsx', 'npm i --location=global tsx', 'pnpm add -g tsx'])(
    'keeps a global install outside: %s',
    command => {
      expect(installDecision(command, partsOf(command), context)).toEqual({
        kind: 'deferred',
        reason: 'global-install',
      });
    }
  );

  it('has nothing to say about a call with no npm-family part', () => {
    expect(installDecision('yarn add zod', partsOf('yarn add zod'), context)).toBeNull();
  });
});

describe('safeStore', () => {
  it('resolves links, since Seatbelt matches real paths', async () => {
    const link = join(base, 'store-link');
    await symlink(store, link);
    expect(safeStore(link, context)).toBe(store);
  });

  it('refuses a store that does not exist yet: the main process creates nothing of the user', () => {
    expect(safeStore(join(home, 'nope', 'store'), context)).toBeNull();
  });

  it.each([
    ['home itself', () => home],
    ['~/Library', () => join(home, 'Library')],
    ['~/.cache (holds corepack)', () => join(home, '.cache')],
    ['~/.config', () => join(home, '.config')],
    ['the folder of the shared roots', () => join(base, 'work')],
    ['a shared root', () => project],
    ['a protected place', () => join(home, 'Library', 'Application Support', 'b4m', 'store')],
    ['the folder above a protected place', () => join(home, 'Library', 'Application Support')],
    ['PNPM_HOME, which holds the global bin', () => join(home, 'Library', 'pnpm')],
  ])('refuses %s', async (_label, path) => {
    await mkdir(path(), { recursive: true });
    expect(safeStore(path(), context)).toBeNull();
  });

  it('refuses a store above a settings file of the user', async () => {
    const holder = join(base, 'rc', 'deep');
    await mkdir(holder, { recursive: true });
    await writeFile(join(holder, 'npmrc'), '');
    expect(safeStore(holder, { ...context, env: { npm_config_userconfig: join(holder, 'npmrc') } })).toBeNull();
  });

  it("refuses a store inside or holding another repository's .git", async () => {
    const insideGit = join(base, 'repo', '.git', 'store');
    await mkdir(insideGit, { recursive: true });
    expect(safeStore(insideGit, context)).toBeNull();
    expect(safeStore(join(base, 'repo'), context)).toBeNull();
  });

  it('refuses a store too close to the root of the disk', () => {
    expect(safeStore('/private', context)).toBeNull();
  });
});

describe('installLaunch', () => {
  it('sets only the npm cache for a call with no pnpm part, since npm warns about the pnpm variable', async () => {
    const launch = await installLaunch([], context, false);
    expect(launch?.env).toEqual({ npm_config_cache: desktopInstallCaches(home).npm, npm_config_maxsockets: '16' });
  });

  it("grants the store and Desktop's own caches, and points npm and pnpm at those caches", async () => {
    const launch = await installLaunch([store], context);
    const caches = desktopInstallCaches(home);
    expect(launch).toEqual({
      folders: [store, caches.npm, caches.pnpm],
      env: {
        npm_config_cache: caches.npm,
        npm_config_maxsockets: '16',
        npm_config_cache_dir: caches.pnpm,
        npm_config_network_concurrency: '16',
      },
    });
    expect(caches.npm).not.toBe(join(home, '.npm'));
  });

  it('falls back when the store was swapped for a link between approval and launch', async () => {
    const elsewhere = join(base, 'elsewhere', 'store');
    await mkdir(elsewhere, { recursive: true });
    await rename(store, `${store}-old`);
    await symlink(elsewhere, store);
    expect(await installLaunch([store], context)).toBeNull();
  });

  it('falls back when the store vanished', async () => {
    await rm(store, { recursive: true });
    expect(await installLaunch([store], context)).toBeNull();
  });
});

describe('the profile and the routing around an install', () => {
  it('allows writes to the install folders before the protected-place denials', () => {
    const profile = buildProfile([project], [], undefined, undefined, null, [store]);
    const allow = profile.indexOf(`(allow file-write* (subpath "${store}"))`);
    expect(allow).toBeGreaterThan(profile.indexOf('(deny file-write*)'));
    expect(allow).toBeLessThan(profile.indexOf('(deny lsopen)'));
  });

  it('follows the install decision for npm-family parts only', () => {
    const roots = [project];
    const inside = { kind: 'inside' as const, stores: [], pnpm: true };
    expect(proxyDeferral(scanOf(['pnpm install']), roots, { github: false, installs: inside }, {}, home)).toBeNull();
    expect(proxyDeferral(scanOf(['npx tsx x.ts']), roots, { github: false, installs: inside }, {}, home)).toBeNull();
    const deferred = { kind: 'deferred' as const, reason: 'global-install' as const };
    expect(proxyDeferral(scanOf(['npm i -g x']), roots, { github: false, installs: deferred }, {}, home)).toBe(
      'global-install'
    );
    expect(proxyDeferral(scanOf(['pnpm i', 'yarn']), roots, { github: false, installs: inside }, {}, home)).toBe(
      'store-outside-roots'
    );
    // Without a decision, as every caller before this step: the old deferral.
    expect(proxyDeferral(scanOf(['pnpm install']), roots, { github: false }, {}, home)).toBe('store-outside-roots');
  });

  it.each([
    'pnpm install',
    'npm i github:o/r',
    'npm i git+https://github.com/o/r.git',
    'gh pr view 1 && pnpm install',
    'git clone https://github.com/o/r.git && cd r && pnpm install',
    'git fetch https://github.com/o/r.git && npx tsx x.ts',
  ])('never hands the GitHub login to a call with an install part: %s', command => {
    const scan = scanOf(command.split(' && '));
    expect(githubLoginAllowed(scan, command) && githubLoginUse(scan) !== 'none').toBe(false);
  });
});

it('reads the pnpm store like packageStorePaths does', () => {
  expect(pnpmStorePath({}, '/Users/dev')).toBe('/Users/dev/Library/pnpm/store');
  expect(pnpmStorePath({ PNPM_HOME: '/opt/pnpm' }, '/Users/dev')).toBe('/opt/pnpm/store');
  expect(pnpmStorePath({ npm_config_store_dir: '/s' }, '/Users/dev')).toBe('/s');
});
