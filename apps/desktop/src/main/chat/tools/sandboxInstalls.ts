import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, sep } from 'node:path';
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
export type InstallDeferral = 'store-unsafe' | 'global-install';

/**
 * `stores`: the real paths of the user's pnpm stores the run may write, besides Desktop's caches (none when the store
 * is already inside the roots); `pnpm`: whether the call has a pnpm part.
 */
export type InstallDecision =
  { kind: 'deferred'; reason: InstallDeferral } | { kind: 'inside'; stores: string[]; pnpm: boolean };

/** One npm-family part of a call, as sandboxRouting.ts `npmFamilyParts` reads it. */
export type NpmFamilyPart = { manager: 'npm' | 'pnpm'; args: readonly string[] };

export type InstallContext = {
  roots: readonly string[];
  /** Desktop's own protected locations (its data folder). */
  protectedPaths: readonly string[];
  env?: NodeJS.ProcessEnv;
  home?: string;
};

/** What the profile and environment of an install run get. */
export type InstallLaunch = { folders: string[]; env: Record<string, string> };

const GLOBAL_FLAG = /^(-g|--global|--location=global)$/;
/** Flags that move where a manager writes or which settings it reads. */
const FOLDER_FLAG =
  /^--(config\.)?(store-dir|cache|cache-dir|prefix|userconfig|globalconfig|global-dir|global-bin-dir)(=|$)/;
/** An assignment or export, anywhere in the script, of a variable a manager reads its folders from. */
const FOLDER_VARIABLE = /(^|[^A-Za-z0-9_])(npm_config_[A-Za-z0-9_]*|PNPM_[A-Za-z0-9_]*|XDG_[A-Za-z0-9_]*|HOME)\+?=/i;
const FOLDER_VARIABLE_EXPORT =
  /(^|[\s;&|(`])(export|declare|typeset|readonly|local)(\s+-\S+)*\s+(npm_config_\w*|PNPM_\w*|XDG_\w*|HOME)\b/i;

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
 * Whether a call chooses a manager's folders or settings itself: a variable assignment or export, or a folder
 * flag on an npm-family part. Read from the script text, so a quoted or commented mention also counts.
 */
export function chosenByCall(command: string, parts: readonly NpmFamilyPart[]): boolean {
  if (FOLDER_VARIABLE.test(command) || FOLDER_VARIABLE_EXPORT.test(command)) return true;
  return parts.some(part => part.args.some(arg => FOLDER_FLAG.test(arg)));
}

/**
 * Folders a granted store may neither be nor hold: home and the shared parents of other tools' data and settings,
 * and each manager settings file. Corepack's cache (it holds the pnpm a later run executes) is under `~/.cache`.
 */
function sharedParents(env: NodeJS.ProcessEnv, home: string): string[] {
  return [
    home,
    join(home, 'Library'),
    join(home, 'Library', 'Caches'),
    join(home, 'Library', 'Application Support'),
    join(home, 'Library', 'Preferences'),
    join(home, '.cache'),
    join(home, '.config'),
    join(home, '.local'),
    join(home, '.npmrc'),
    join(home, 'Library', 'Preferences', 'pnpm'),
    env.PNPM_HOME ?? join(home, 'Library', 'pnpm'),
    ...(env.npm_config_userconfig ? [env.npm_config_userconfig] : []),
    ...(env.npm_config_globalconfig ? [env.npm_config_globalconfig] : []),
  ];
}

function realOrNull(path: string): string | null {
  try {
    return realpathSync(path);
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
 * The real path of `store` when it is safe to make writable, else null. It must exist, be at least three levels
 * deep, not be or hold a shared parent or settings file, not be, hold or lie inside a shared root or a protected
 * place, and not be or lie inside a `.git` folder or hold a repository.
 */
export function safeStore(store: string, context: InstallContext): string | null {
  const env = context.env ?? process.env;
  const home = context.home ?? homedir();
  const real = realOrNull(store);
  if (!real) return null;
  if (real.split(sep).filter(Boolean).length < 3) return null;
  if (real.split(sep).includes('.git') || existsSync(join(real, '.git'))) return null;
  for (const parent of sharedParents(env, home).flatMap(spellings)) {
    if (isWithin(real, parent)) return null;
  }
  const guarded = [...context.roots, ...context.protectedPaths, ...protectedPlacePaths()].flatMap(spellings);
  if (guarded.some(place => overlaps(place, real))) return null;
  return real;
}

/**
 * How npm-family parts of an approved call run, or null when it has none. Global installs and calls that choose
 * a folder keep the outside route; a pnpm store that is not safe to grant keeps it too.
 */
export function installDecision(
  command: string,
  parts: readonly NpmFamilyPart[],
  context: InstallContext
): InstallDecision | null {
  if (parts.length === 0) return null;
  if (parts.some(part => part.args.some(arg => GLOBAL_FLAG.test(arg)))) {
    return { kind: 'deferred', reason: 'global-install' };
  }
  if (chosenByCall(command, parts)) return { kind: 'deferred', reason: 'store-unsafe' };
  if (!parts.some(part => part.manager === 'pnpm')) return { kind: 'inside', stores: [], pnpm: false };
  const path = pnpmStorePath(context.env, context.home);
  // Already writable, as before this step: nothing to grant.
  if (context.roots.some(root => isWithin(root, path))) return { kind: 'inside', stores: [], pnpm: true };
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
