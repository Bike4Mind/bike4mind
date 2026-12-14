import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  chosenByCall,
  installsGlobally,
  desktopInstallCaches,
  installDecision,
  installLaunch,
  pnpmStorePath,
  safeStore,
  type InstallContext,
  type NpmFamilyPart,
} from './sandboxInstalls';
import { buildProfile } from './sandbox';
import { githubLoginAllowed, githubLoginUse, installCallFacts, npmFamilyParts, proxyDeferral } from './sandboxRouting';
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
    writes: [],
    writtenTrees: [],
  }) as unknown as ShellScan;

const partsOf = (command: string): NpmFamilyPart[] => npmFamilyParts(scanOf(command.split(' && ')));

/** As the scanner normalises a part: options before the subcommand leave `text` but stay in `words`. */
const normalisedPart = (words: string): NpmFamilyPart[] =>
  npmFamilyParts({
    ...scanOf([]),
    commands: [{ text: words.replace(/ --?\S+( \/x)?(?= )/, ''), always: '', coverable: false, words }],
  } as ShellScan);

/** A pnpm store as pnpm makes it: a versioned folder with its `files`. */
async function pnpmStoreAt(path: string): Promise<string> {
  await mkdir(join(path, 'v10', 'files'), { recursive: true });
  return path;
}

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

  it.each([
    'unset HOME && pnpm install',
    'unset -v npm_config_cache && npm ci',
    'env -u npm_config_cache npm ci',
    'env --unset=PNPM_HOME pnpm install',
    'env -i PATH=/usr/bin npm ci',
  ])('%s', command => {
    expect(chosenByCall(command, partsOf(command))).toBe(true);
  });

  it.each(['npm i "--prefix=/x"', 'npm i --"prefix"=/x', "npm i '--cache' /x foo"])(
    'reads a quoted folder flag as bash hands it over: %s',
    command => {
      expect(chosenByCall(command, partsOf(command))).toBe(true);
    }
  );

  it('reads a quoted option before the subcommand as bash hands it over', () => {
    expect(partsOf('pnpm "--silent" install')).toEqual([{ manager: 'pnpm', args: ['--silent', 'install'] }]);
    const command = 'pnpm "--config.store-dir=/x" install';
    expect(partsOf(command)).toHaveLength(1);
    expect(installDecision(command, partsOf(command), context)).toEqual({ kind: 'deferred', reason: 'store-unsafe' });
  });

  it.each(['pnpm --config.store-dir=/x install', 'npm --prefix /x install', 'pnpm --store-dir /x install'])(
    'sees a folder flag before the subcommand, which the scan drops from the part text: %s',
    words => {
      const parts = normalisedPart(words);
      expect(parts).toHaveLength(1);
      expect(chosenByCall(words, parts)).toBe(true);
    }
  );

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
    const moved = await pnpmStoreAt(join(base, 'stores', 'pnpm'));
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

  it.each([
    'npm i -g tsx',
    'npm install --global tsx',
    'npm i --global=true tsx',
    'npm i --location=global tsx',
    'npm i --location global tsx',
    'npm i -gS tsx',
    'pnpm add -g tsx',
    "npm i '--global' foo",
    'npm i "-g" foo',
    'npm i "--location=global" foo',
    'npm i -"g" foo',
  ])('keeps a global install outside: %s', command => {
    expect(installDecision(command, partsOf(command), context)).toEqual({
      kind: 'deferred',
      reason: 'global-install',
    });
  });

  it('keeps a call that changes manager settings, or aims outside the roots, outside', () => {
    const facts = { settingsWrite: true, outsideRoots: false };
    expect(installDecision('pnpm i', partsOf('pnpm i'), context, facts)).toEqual({
      kind: 'deferred',
      reason: 'store-unsafe',
    });
    expect(installDecision('pnpm i', partsOf('pnpm i'), context, { settingsWrite: false, outsideRoots: true })).toEqual(
      { kind: 'deferred', reason: 'install-outside-roots' }
    );
  });

  it('has nothing to say about a call with no npm-family part', () => {
    expect(installDecision('yarn add zod', partsOf('yarn add zod'), context)).toBeNull();
  });
});

describe('installsGlobally', () => {
  it.each([
    [['i', '-D', 'x'], false],
    [['i', '--save-dev', 'x'], false],
    [['i', '--location', 'project'], false],
    [['i', '-gS'], true],
    [['i', '-Sg'], true],
    [['i', '--global=false'], true],
  ])('%j -> %s', (args, expected) => {
    expect(installsGlobally(args)).toBe(expected);
  });
});

describe('installCallFacts', () => {
  const facts = (texts: string[], extra: Partial<ShellScan> = {}) =>
    installCallFacts({ ...scanOf(texts), ...extra }, '/w/app', ['/w/app'], ['/tmp']);

  it.each([
    [['npm config set cache /x', 'npm ci']],
    [['npm set store-dir /x', 'pnpm i']],
    [['pnpm config delete store-dir', 'pnpm i']],
    [['npm config edit', 'npm ci']],
  ])('counts a settings command: %j', texts => {
    expect(facts(texts).settingsWrite).toBe(true);
  });

  it('counts a write to a settings file from the scan', () => {
    expect(facts(['pnpm i'], { writes: ['/w/app/.npmrc'] }).settingsWrite).toBe(true);
    expect(facts(['pnpm i'], { writtenPlaces: ['/w/app/pnpm-workspace.yaml'] }).settingsWrite).toBe(true);
    expect(facts(['pnpm i'], { writes: ['/w/app/notes.txt'] }).settingsWrite).toBe(false);
    expect(facts(['npm config get cache', 'npm ci']).settingsWrite).toBe(false);
  });

  it.each([
    'pnpm -C ../other install',
    'pnpm -C/opt/other install',
    'pnpm --dir ../other install',
    'pnpm --dir=/opt/other install',
    'pnpm install -C ../other',
    'pnpm install --dir /opt/other',
    'pnpm -C "$DIR" install',
  ])('counts a pnpm folder option outside the roots, before or after the subcommand: %s', text => {
    expect(facts([text]).outsideRoots).toBe(true);
  });

  it.each(['pnpm -C sub install', 'pnpm --dir=./sub install', 'pnpm install', 'pnpm -C /tmp/x install'])(
    'does not count one inside the roots or temp: %s',
    text => {
      expect(facts([text]).outsideRoots).toBe(false);
    }
  );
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

  it("accepts a pnpm store under the app's own PNPM_HOME, even in a home dot-folder", async () => {
    const pnpmHome = join(home, '.local', 'share', 'pnpm');
    await mkdir(join(pnpmHome, 'store'), { recursive: true });
    expect(safeStore(join(pnpmHome, 'store'), { ...context, env: { PNPM_HOME: pnpmHome } })).toBe(
      join(pnpmHome, 'store')
    );
  });

  it('accepts a folder elsewhere only when pnpm made it', async () => {
    const elsewhere = await pnpmStoreAt(join(base, 'volumes', 'pnpm-store'));
    expect(safeStore(elsewhere, context)).toBe(elsewhere);
    const plain = join(base, 'volumes', 'plain');
    await mkdir(plain, { recursive: true });
    expect(safeStore(plain, context)).toBeNull();
  });

  it('refuses a marker folder whose versioned folder is a link', async () => {
    const real = await pnpmStoreAt(join(base, 'volumes', 'real'));
    const linked = join(base, 'volumes', 'linked');
    await mkdir(linked, { recursive: true });
    await symlink(join(real, 'v10'), join(linked, 'v10'));
    expect(safeStore(linked, context)).toBeNull();
  });

  it('refuses a marker folder that holds anything but versioned folders and dotfiles', async () => {
    const store = await pnpmStoreAt(join(base, 'volumes', 'mixed'));
    await mkdir(join(store, 'repo-a', '.git'), { recursive: true });
    await mkdir(join(store, 'repo-b', '.git'), { recursive: true });
    expect(safeStore(store, context)).toBeNull();
    const dotted = await pnpmStoreAt(join(base, 'volumes', 'dotted'));
    await writeFile(join(dotted, '.DS_Store'), '');
    expect(safeStore(dotted, context)).toBe(dotted);
    const dotFolder = await pnpmStoreAt(join(base, 'volumes', 'dot-folder'));
    await mkdir(join(dotFolder, '.bin'));
    expect(safeStore(dotFolder, context)).toBeNull();
    const dotLink = await pnpmStoreAt(join(base, 'volumes', 'dot-link'));
    await symlink(join(base, 'volumes', 'dotted', '.DS_Store'), join(dotLink, '.DS_Store'));
    expect(safeStore(dotLink, context)).toBeNull();
  });

  it.each([
    ['home', () => home],
    ['the root of the disk', () => '/'],
    ['a temp folder', () => base],
    ['~/.ssh', () => join(home, '.ssh')],
    ['~/Library/LaunchAgents', () => join(home, 'Library', 'LaunchAgents')],
    ['a folder not named pnpm', () => join(base, 'tools', 'npm')],
  ])('ignores a PNPM_HOME that is %s, so a plain folder beneath it is refused', async (_label, pnpmHome) => {
    const beneath = join(pnpmHome() === '/' ? base : pnpmHome(), 'beneath');
    await mkdir(beneath, { recursive: true });
    expect(safeStore(beneath, { ...context, env: { PNPM_HOME: pnpmHome() } })).toBeNull();
  });

  it('refuses a file', async () => {
    const file = join(base, 'volumes', 'file');
    await mkdir(join(base, 'volumes'), { recursive: true });
    await writeFile(file, '');
    expect(safeStore(file, context)).toBeNull();
  });

  it.each([
    ['inside ~/.local', () => join(home, '.local', 'store')],
    ['inside ~/Library/Caches', () => join(home, 'Library', 'Caches', 'store')],
    ['~/Library/LaunchAgents', () => join(home, 'Library', 'LaunchAgents')],
    ['inside a home dot-folder', () => join(home, '.config', 'pnpm', 'store')],
  ])('refuses a pnpm-made folder %s', async (_label, path) => {
    expect(safeStore(await pnpmStoreAt(path()), context)).toBeNull();
  });

  it("refuses a pnpm-made folder inside another repository's working tree", async () => {
    await mkdir(join(base, 'repo', '.git'), { recursive: true });
    expect(safeStore(await pnpmStoreAt(join(base, 'repo', 'vendor', 'store')), context)).toBeNull();
  });

  it('refuses a folder that holds repositories', async () => {
    await mkdir(join(base, 'src', 'a', '.git'), { recursive: true });
    await mkdir(join(base, 'src', 'b', '.git'), { recursive: true });
    expect(safeStore(join(base, 'src'), context)).toBeNull();
  });

  it('refuses a pnpm-made folder that holds a folder on PATH', async () => {
    const store = await pnpmStoreAt(join(base, 'volumes', 'tools'));
    await mkdir(join(store, 'bin'), { recursive: true });
    expect(safeStore(store, { ...context, env: { PATH: `/usr/bin:${join(store, 'bin')}` } })).toBeNull();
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

/** The test folders sit on the host disk; macOS formats it case-insensitive by default. */
const caseInsensitive = (() => {
  try {
    return realpathSync.native(tmpdir().toUpperCase()) !== '';
  } catch {
    return false;
  }
})();

describe.skipIf(!caseInsensitive)('safeStore on a case-insensitive disk', () => {
  const upper = (path: string, from: string) => from + path.slice(from.length).toUpperCase();

  it.each([
    ['~/LIBRARY/Caches/x', () => join(home, 'LIBRARY', 'Caches', 'x'), () => join(home, 'Library', 'Caches', 'x')],
    [
      '~/library/launchagents/y',
      () => join(home, 'library', 'launchagents', 'y'),
      () => join(home, 'Library', 'LaunchAgents', 'y'),
    ],
  ])('refuses %s, spelled in another case', async (_label, spelled, onDisk) => {
    await pnpmStoreAt(onDisk());
    expect(safeStore(spelled(), context)).toBeNull();
  });

  it('refuses a store in ~/Library when home is given in another case', async () => {
    const store = await pnpmStoreAt(join(home, 'Library', 'Caches', 'z'));
    expect(safeStore(store, { ...context, home: home.toUpperCase() })).toBeNull();
  });

  it('refuses a store inside a root spelled in another case', async () => {
    const store = await pnpmStoreAt(join(project, 'vendor', 'store'));
    expect(safeStore(upper(store, base), context)).toBeNull();
    expect(safeStore(store, { ...context, roots: [upper(project, base)] })).toBeNull();
  });

  it('refuses the protected data folder named in upper case', async () => {
    const data = join(home, 'Library', 'Application Support', 'b4m');
    const store = await pnpmStoreAt(join(base, 'data', 'store'));
    await mkdir(data, { recursive: true });
    const guardedHere = { ...context, protectedPaths: [upper(join(base, 'data'), base)] };
    expect(safeStore(store, guardedHere)).toBeNull();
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
