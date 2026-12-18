import { existsSync, lstatSync, readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, sep } from 'node:path';
import { preparePrivateDirectory } from './nixTrust';
import { isWithin } from './paths';
import { protectedPlacePaths } from './sandbox';

/**
 * npm-family installs and one-off runs inside the full profile with the proxy (sandbox-network-design.md 4.10).
 * Approval decides from the call (`installDecision`); the run re-checks the same folders (`installLaunch`).
 *
 * What becomes writable is read from this app's own environment only, never from the call: the user's pnpm store,
 * shared with their other projects, and Desktop's own npm and pnpm caches. The caches are Desktop's because they
 * keep programs a later `npx` or `pnpm dlx` runs (`_npx`, dlx), and a run outside must never execute what a
 * sandboxed one wrote there.
 */

/** Why an npm-family install keeps the outside route. Must stay in step with sandboxRouting.ts `ProxyDeferral`. */
export type InstallDeferral = 'store-unsafe' | 'global-install' | 'install-outside-roots' | 'install-deferred';

/**
 * Whether npm-family installs get a proxied attempt inside the sandbox. Off: measured installs did not finish inside,
 * fell back and ran twice. Turning it back on is this one value; the rest of this file stays wired.
 */
export function installsRunInside(): boolean {
  return false;
}

/**
 * `npm pack` only downloads a tarball into the working folder and always ran inside, so it is not an install here.
 * A misread option before the subcommand counts as an install, which errs towards the outside route.
 */
function isPackPart(part: NpmFamilyPart): boolean {
  return part.manager === 'npm' && part.args.find(arg => !arg.startsWith('-')) === 'pack';
}

/**
 * What `installsRunInside` being off decides for a call's npm-family parts: any install, add, ci or runner keeps the
 * outside route with no proxied attempt; null for a call with none (including `npm pack`).
 */
export function installsKeptOutside(parts: readonly NpmFamilyPart[]): InstallDecision | null {
  return parts.some(part => !isPackPart(part)) ? { kind: 'deferred', reason: 'install-deferred' } : null;
}

/**
 * `stores`: the real paths of the user's pnpm stores the run may write, besides Desktop's caches (none when the store
 * is already inside the roots); `pnpm`: whether the call has a pnpm part.
 */
export type InstallDecision =
  { kind: 'deferred'; reason: InstallDeferral } | { kind: 'inside'; stores: string[]; pnpm: boolean };

/** One npm-family part of a call, as sandboxRouting.ts `npmFamilyParts` reads it: `args` keeps every option. */
export type NpmFamilyPart = { manager: 'npm' | 'pnpm'; args: readonly string[] };

export type InstallContext = {
  roots: readonly string[];
  /** Desktop's own protected locations (its data folder). */
  protectedPaths: readonly string[];
  env?: NodeJS.ProcessEnv;
  home?: string;
};

/** What the call itself does around its install parts, read from its scan (sandboxRouting.ts). */
export type InstallCallFacts = {
  /** It changes manager settings: `npm config set` and kin, or a write to an `.npmrc` or `pnpm-workspace.yaml`. */
  settingsWrite: boolean;
  /** It points pnpm at a folder outside the roots and temp (`-C`, `--dir`); a `cd` is not read. */
  outsideRoots: boolean;
};

/** What the profile and environment of an install run get. */
export type InstallLaunch = { folders: string[]; env: Record<string, string> };

/** Flags that move where a manager writes or which settings it reads, as `--flag=value` or `--flag value`. */
const FOLDER_FLAG =
  /^--(config\.)?(store-dir|cache|cache-dir|prefix|userconfig|globalconfig|global-dir|global-bin-dir)(=|$)/;
/** An assignment, export or unset, anywhere in the script, of a variable a manager reads its folders from. */
const FOLDER_VARIABLE = /(^|[^A-Za-z0-9_])(npm_config_[A-Za-z0-9_]*|PNPM_[A-Za-z0-9_]*|XDG_[A-Za-z0-9_]*|HOME)\+?=/i;
const FOLDER_VARIABLE_EXPORT =
  /(^|[\s;&|(`])(export|declare|typeset|readonly|local|unset)(\s+-\S+)*\s+['"]?(npm_config_\w*|PNPM_\w*|XDG_\w*|HOME)\b/i;
const FOLDER_VARIABLE_UNSET =
  /(^|[\s;&|(`])env\s(.*\s)?(-u\s*|--unset[=\s])['"]?(npm_config_\w*|PNPM_\w*|XDG_\w*|HOME)\b/i;
/** `env -i` drops every variable, `HOME` included, so a manager would pick its folders afresh. */
const ENV_CLEARED = /(^|[\s;&|(`])env\s(.*\s)?(-i|--ignore-environment|-)(\s|$)/;

/** Connections each manager may open at once: half of the proxy's tunnels per call (sandboxProxy.ts). */
const INSTALL_CONNECTIONS = '16';

/** Desktop's own caches for sandboxed npm-family runs, beside its Nix cache (nixTrust.ts). */
export function desktopInstallCaches(home: string = homedir()): { npm: string; pnpm: string } {
  const base = join(home, 'Library', 'Caches', 'bike4mind-desktop');
  return { npm: join(base, 'npm'), pnpm: join(base, 'pnpm') };
}

/** The user's pnpm store, from this app's environment, else pnpm's macOS default. */
export function pnpmStorePath(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  return env.npm_config_store_dir ?? join(env.PNPM_HOME ?? join(home, 'Library', 'pnpm'), 'store');
}

/**
 * Whether a part installs globally: `-g` (also inside a short-option cluster such as `-gS`), `--global` with or
 * without a value, or `--location global` in either form.
 */
export function installsGlobally(args: readonly string[]): boolean {
  return args.some(
    (arg, at) =>
      /^--global(=|$)/.test(arg) ||
      arg === '--location=global' ||
      (arg === '--location' && args[at + 1] === 'global') ||
      /^-[A-Za-z]*g[A-Za-z]*$/.test(arg)
  );
}

/**
 * Whether a call chooses a manager's folders or settings itself: a variable assignment, export or unset, a cleared
 * environment, or a folder flag anywhere in an npm-family part. Read from the script text, so a quoted or commented
 * mention also counts.
 */
export function chosenByCall(command: string, parts: readonly NpmFamilyPart[]): boolean {
  if ([FOLDER_VARIABLE, FOLDER_VARIABLE_EXPORT, FOLDER_VARIABLE_UNSET, ENV_CLEARED].some(re => re.test(command))) {
    return true;
  }
  return parts.some(part => part.args.some(arg => FOLDER_FLAG.test(arg)));
}

/**
 * The real path as the disk spells it. The native call returns the on-disk case, so on a case-insensitive disk
 * `~/LIBRARY/caches` and `~/Library/Caches` compare equal; the JavaScript one keeps the case it was given.
 */
function realOrNull(path: string | undefined): string | null {
  if (!path) return null;
  try {
    return realpathSync.native(path);
  } catch {
    return null;
  }
}

/** Both spellings of a place, so a link on either side cannot hide an overlap. */
function spellings(path: string): string[] {
  const real = realOrNull(path);
  return real && real !== path ? [path, real] : [path];
}

const overlaps = (a: string, b: string): boolean => isWithin(a, b) || isWithin(b, a);

/**
 * A folder pnpm itself made: every entry is a real (not linked) versioned store folder (`v3`, `v10`) or a regular dotfile,
 * and at least one holds a real `files` folder. So a folder holding anything else, repositories included, is not.
 */
function looksLikePnpmStore(directory: string): boolean {
  try {
    const entries = readdirSync(directory);
    const realFolder = (path: string) => lstatSync(path).isDirectory();
    const versions = entries.filter(name => /^v\d+$/.test(name));
    const regularFile = (path: string) => lstatSync(path).isFile();
    const allowed = (name: string) =>
      name.startsWith('.')
        ? regularFile(join(directory, name))
        : /^v\d+$/.test(name) && realFolder(join(directory, name));
    if (!entries.every(allowed)) return false;
    return versions.some(name => {
      try {
        return realFolder(join(directory, name, 'files'));
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

/**
 * The app's `PNPM_HOME` as the disk spells it, when it looks like one: a real folder named `pnpm`, at least three
 * levels deep, and neither home nor above it. Anything else is ignored, so a store beneath it gains nothing.
 */
function trustedPnpmHome(pnpmHome: string | undefined, home: string): string | null {
  const real = realOrNull(pnpmHome);
  if (!real || basename(real) !== 'pnpm' || real.split(sep).filter(Boolean).length < 3) return null;
  return isWithin(real, home) ? null : real;
}

/** A `.git` at `directory` or any folder above it, up to home (or the root of the disk outside home). */
function gitAtOrAbove(directory: string, home: string): boolean {
  for (let at = directory; ; at = dirname(at)) {
    if (existsSync(join(at, '.git'))) return true;
    if (at === home || dirname(at) === at) return false;
  }
}

/**
 * The real path of `store` when it may be made writable, else null. An allowlist: it must be a directory that is
 * pnpm's default store, or lies strictly inside the app's own `PNPM_HOME`, or holds a versioned store folder; with no
 * `.git` at or above it; not in a home dot-folder or `~/Library` other than `~/Library/pnpm` and `PNPM_HOME`; not
 * holding home, `PNPM_HOME`, a settings file or a folder on `PATH`; and not overlapping a shared root or a protected
 * place.
 */
/** Exported for sandboxRouting.ts `installCallFacts`: both spellings of a place. */
export { spellings as placeSpellings };

export function safeStore(store: string, context: InstallContext): string | null {
  const env = context.env ?? process.env;
  const home = realOrNull(context.home ?? homedir()) ?? context.home ?? homedir();
  const real = realOrNull(store);
  if (!real || !lstatSync(real).isDirectory()) return null;
  if (real.split(sep).filter(Boolean).length < 3) return null;
  const pnpmHome = trustedPnpmHome(env.PNPM_HOME, home);
  const libraryPnpm = join(home, 'Library', 'pnpm');
  const inPnpmHome = pnpmHome !== null && real !== pnpmHome && isWithin(pnpmHome, real);
  const recognised = real === realOrNull(join(libraryPnpm, 'store')) || inPnpmHome || looksLikePnpmStore(real);
  if (!recognised) return null;
  if (gitAtOrAbove(real, home)) return null;
  if (isWithin(home, real) && real !== home) {
    const top = relative(home, real).split(sep)[0] ?? '';
    const tucked = top.startsWith('.') || top === 'Library';
    if (tucked && !inPnpmHome && !(real !== libraryPnpm && isWithin(libraryPnpm, real))) return null;
  }
  // Home, PNPM_HOME (the global bin), a settings file, or a folder on PATH inside the store would become writable.
  const held = [
    home,
    env.PNPM_HOME,
    join(home, '.npmrc'),
    env.npm_config_userconfig,
    env.npm_config_globalconfig,
    ...(env.PATH ?? '').split(':'),
  ].filter((path): path is string => !!path);
  if (held.flatMap(spellings).some(path => isWithin(real, path))) return null;
  const guarded = [...context.roots, ...context.protectedPaths, ...protectedPlacePaths()].flatMap(spellings);
  if (guarded.some(place => overlaps(place, real))) return null;
  return real;
}

/**
 * How npm-family parts of an approved call run, or null when it has none. Global installs, calls that choose a
 * folder or change manager settings, and calls aimed at a folder outside the roots keep the outside route; a pnpm
 * store that is not safe to grant keeps it too.
 */
export function installDecision(
  command: string,
  parts: readonly NpmFamilyPart[],
  context: InstallContext,
  facts: InstallCallFacts = { settingsWrite: false, outsideRoots: false }
): InstallDecision | null {
  if (parts.length === 0) return null;
  if (parts.some(part => installsGlobally(part.args))) return { kind: 'deferred', reason: 'global-install' };
  if (facts.settingsWrite || chosenByCall(command, parts)) return { kind: 'deferred', reason: 'store-unsafe' };
  if (facts.outsideRoots) return { kind: 'deferred', reason: 'install-outside-roots' };
  if (!parts.some(part => part.manager === 'pnpm')) return { kind: 'inside', stores: [], pnpm: false };
  const path = pnpmStorePath(context.env, context.home);
  // Already writable, as before this step: nothing to grant.
  const realPath = realOrNull(path) ?? path;
  if (context.roots.flatMap(spellings).some(root => isWithin(root, realPath))) {
    return { kind: 'inside', stores: [], pnpm: true };
  }
  const store = safeStore(path, context);
  return store ? { kind: 'inside', stores: [store], pnpm: true } : { kind: 'deferred', reason: 'store-unsafe' };
}

/**
 * The folders and variables for the run of an install approval let inside, or null to fall back: each store must
 * still resolve to the same real path and pass the same check (a folder swapped for a link since approval does not),
 * and Desktop's caches must be usable.
 */
export async function installLaunch(
  stores: readonly string[],
  context: InstallContext,
  pnpm = stores.length > 0
): Promise<InstallLaunch | null> {
  for (const store of stores) {
    if (safeStore(store, context) !== store) return null;
  }
  const caches = desktopInstallCaches(context.home);
  const [npm, pnpmCache] = await Promise.all([
    preparePrivateDirectory(caches.npm),
    preparePrivateDirectory(caches.pnpm),
  ]);
  if (!npm || !pnpmCache) return null;
  return {
    folders: [...stores, npm, pnpmCache],
    // npm reads `npm_config_cache` (its cache and `_npx`); pnpm reads `npm_config_cache_dir` (metadata and dlx).
    // Each manager is held under the proxy's tunnels per call (sandboxProxy.ts), which pnpm's default can pass. The
    // pnpm settings are set only for a call with a pnpm part, since npm warns about them as unknown.
    env: {
      npm_config_cache: npm,
      npm_config_maxsockets: INSTALL_CONNECTIONS,
      ...(pnpm ? { npm_config_cache_dir: pnpmCache, npm_config_network_concurrency: INSTALL_CONNECTIONS } : {}),
    },
  };
}
