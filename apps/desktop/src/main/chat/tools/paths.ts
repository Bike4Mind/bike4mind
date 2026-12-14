import { readlinkSync, realpathSync } from 'node:fs';
import { readdir, readlink, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, parse, posix, resolve, sep } from 'node:path';
import {
  parseWslPath,
  wslLocation,
  wslOperandPlaces,
  wslRealpath,
  wslDrivePath,
  wslUncPath,
  type OperandReader,
  type WslLocation,
} from '../../wsl/wslPath';

export type { OperandReader } from '../../wsl/wslPath';

/** The kernel's own limit (MAXSYMLINKS); past it the open fails with ELOOP anyway. */
export const MAX_LINK_HOPS = 32;

/**
 * Thrown when a tool is pointed outside every granted root. Carries no filesystem detail
 * beyond the path the caller already supplied - the denial message reaches the MODEL, and a
 * probe for "does /Users/someone/secrets exist" must not be answerable from the wording.
 */
export class PathAccessDenied extends Error {
  /** Set only for the default wording, the one refusal that means "outside the shared folders". */
  readonly reasonCode: 'outside-folders' | undefined;

  /** `reason` replaces the default wording for a refusal that is not about the granted set. */
  constructor(requested: string, reason?: string) {
    super(
      reason ??
        `Access denied: ${requested} is outside the folders shared with you. ` +
          'Call request_directory with the folder that holds it and your reason, and the user can ' +
          'add it with one click. Do not tell the user you lack access instead.'
    );
    this.name = 'PathAccessDenied';
    this.reasonCode = reason === undefined ? 'outside-folders' : undefined;
  }
}

/** A WSL path with the share name and distro case that do not change where it lands made uniform. */
function comparable(path: string): string {
  const wsl = wslLocation(path);
  return wsl ? wslUncPath({ host: 'wsl.localhost', distro: wsl.distro.toLowerCase() }, wsl.linuxPath) : path;
}

const sameDistro = (a: WslLocation | null, b: WslLocation): boolean =>
  a !== null && a.distro.toLowerCase() === b.distro.toLowerCase();

/** `paths` plus, on Windows, the drive path each WSL `/mnt/<x>` share path in them reaches. */
export function withDriveSpellings(paths: readonly string[], platform: NodeJS.Platform = process.platform): string[] {
  if (platform !== 'win32') return [...paths];
  return paths.flatMap(path => {
    const drive = wslDrivePath(path);
    return drive ? [path, drive] : [path];
  });
}

/** On macOS and Windows, whose volumes ignore case by default, `path` in lower case. */
export function caseFolded(path: string, platform: NodeJS.Platform = process.platform): string {
  return platform === 'darwin' || platform === 'win32' ? path.toLowerCase() : path;
}

/** `path` as the guards compare it: case folded where volumes ignore case, and `/`-separated on Windows. */
export function guardForm(path: string, platform: NodeJS.Platform = process.platform): string {
  const folded = caseFolded(path, platform);
  return platform === 'win32' ? folded.replace(/\\/g, '/') : folded;
}

/** isWithin for two `guardForm` paths. */
export function guardFormWithin(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(root.endsWith('/') ? root : `${root}/`);
}

/** Whether any spelling of one target lies within any `guarded` path, its WSL drive spellings included. */
export function withinGuarded(
  guarded: readonly string[],
  candidates: readonly string[],
  platform: NodeJS.Platform = process.platform
): boolean {
  const spellings = withDriveSpellings(candidates, platform).map(path => guardForm(path, platform));
  return guarded.some(entry => {
    const root = guardForm(entry, platform);
    return spellings.some(spelling => guardFormWithin(root, spelling));
  });
}

/** True when `candidate` is `root` itself or lies beneath it. */
export function isWithin(rootPath: string, candidatePath: string): boolean {
  const root = comparable(rootPath);
  const candidate = comparable(candidatePath);
  if (candidate === root) return true;
  // The separator matters: without it "/Users/jude/Downloads-secret" passes a plain
  // startsWith test against "/Users/jude/Downloads".
  return candidate.startsWith(root.endsWith(sep) ? root : root + sep);
}

/**
 * Resolve a tool-supplied path and confirm it lies inside a granted root.
 *
 * Two resolutions, deliberately:
 *  - the lexical `resolve` handles `..` and relative input;
 *  - `realpath` then collapses symlinks, because a symlink inside a granted root pointing at
 *    /etc would otherwise pass the lexical check and read anything on the disk.
 *
 * A path that does not exist yet cannot be realpath'd, so its nearest existing ancestor is
 * checked instead - that is what makes "create a file here" verifiable without creating it
 * first, while still resolving any symlinked parent along the way.
 */
/**
 * Whether `directory` may be a read-only root (ToolContext.readOnlyRoots), judged by its real path:
 * an existing folder that is not the filesystem root, does not hold `home`, and neither lies in
 * nor holds a protected path. Those roots are read without asking, so a skill folder that is a
 * link to somewhere broad must not open that place up. The read tools check no protected paths of
 * their own (only `roots` keep them out), which is why both directions are refused here.
 */
export async function isNarrowReadOnlyRoot(
  directory: string,
  protectedPaths: readonly string[],
  home: string
): Promise<boolean> {
  const real = await realpath(directory).catch(() => null);
  if (!real || parse(real).root === real || !(await stat(real)).isDirectory()) return false;
  const realHome = await realpath(home).catch(() => resolve(home));
  if (isWithin(real, realHome)) return false;
  const realProtected = await Promise.all(protectedPaths.map(path => realpath(path).catch(() => resolve(path))));
  return !realProtected.some(path => isWithin(real, path)) && !withinGuarded(realProtected, [real]);
}

/** `path` with a leading `home` folder shown as `~`. */
export function tildify(path: string, home: string): string {
  return path === home ? '~' : isWithin(home, path) ? `~${path.slice(home.length)}` : path;
}

/** Most linked locations one scope may add, so a folder full of links cannot grow the root list without bound. */
export const MAX_LINKED_READ_TARGETS = 200;

type LinkedTargetOptions = { protectedPaths: readonly string[]; home: string; skillRoots?: readonly string[] };

/** Whether a real path is a narrow place to read and not already inside one of `realRoots`; see linkedReadTargets. */
async function linkedTargetFilter(
  realRoots: readonly string[],
  options: LinkedTargetOptions
): Promise<(real: string) => boolean> {
  const realHome = await realpath(options.home).catch(() => resolve(options.home));
  const realProtected = await Promise.all(
    options.protectedPaths.map(path => realpath(path).catch(() => resolve(path)))
  );
  return real =>
    parse(real).root !== real &&
    !isWithin(real, realHome) &&
    !realRoots.some(root => isWithin(root, real)) &&
    !realProtected.some(path => isWithin(real, path)) &&
    !withinGuarded(realProtected, [real]);
}

async function realRootsOf(roots: readonly string[]): Promise<string[]> {
  const real = await Promise.all(roots.map(root => (wslLocation(root) ? null : realpath(root).catch(() => null))));
  return real.filter((root): root is string => root !== null);
}

/**
 * The locations symlinks DIRECTLY inside `roots` point at, which a session may read (never write)
 * once those roots are allowed: a dotfiles manager (Nix home-manager, stow, chezmoi) leaves
 * `~/.claude/skills/<name>/SKILL.md` as a link out of the folder the user allowed.
 *
 * One level only: a root's own entries, plus, for each of `skillRoots`, the entries of the folders
 * directly inside it. A link deeper down is not followed, so one buried in a project cannot reach
 * elsewhere. A target that is not a narrow place (see `isNarrowReadOnlyRoot`: the filesystem root,
 * the home folder, or anything holding or inside a protected path) stays refused, and a target
 * already inside a root adds nothing. Real paths, sorted; WSL roots are not scanned.
 *
 * This reads the folders as they are NOW. A caller that must not widen what the user agreed to
 * later keeps the result (LinkedReadSnapshots) instead of calling this again.
 */
export async function linkedReadTargets(roots: readonly string[], options: LinkedTargetOptions): Promise<string[]> {
  const accept = await linkedTargetFilter(await realRootsOf(roots), options);
  const skillRoots = new Set(options.skillRoots ?? []);

  const linksIn = async (directory: string): Promise<string[]> => {
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
    return entries.filter(entry => entry.isSymbolicLink()).map(entry => join(directory, entry.name));
  };
  const perRoot = await Promise.all(
    roots
      .filter(root => !wslLocation(root))
      .map(async root => {
        const links = await linksIn(root);
        if (!skillRoots.has(root)) return links;
        const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
        const nested = await Promise.all(
          entries.filter(entry => entry.isDirectory()).map(entry => linksIn(join(root, entry.name)))
        );
        return [...links, ...nested.flat()];
      })
  );

  const candidates = perRoot.flat().slice(0, MAX_LINKED_READ_TARGETS * 4);
  const reals = await Promise.all(candidates.map(link => realpath(link).catch(() => null)));
  const targets = new Set(reals.filter((real): real is string => real !== null && accept(real)));
  return [...targets].sort().slice(0, MAX_LINKED_READ_TARGETS);
}

/**
 * The `targets` an earlier linkedReadTargets found that still qualify: each must still be its own
 * real path (the place was not swapped for a link elsewhere) and still a narrow place outside `roots`.
 * It lists no folder, so it is cheap to run every turn.
 */
export async function stillLinkedTargets(
  targets: readonly string[],
  roots: readonly string[],
  options: LinkedTargetOptions
): Promise<string[]> {
  const accept = await linkedTargetFilter(await realRootsOf(roots), options);
  const reals = await Promise.all(targets.map(target => realpath(target).catch(() => null)));
  return targets.filter((target, index) => reals[index] === target && accept(target));
}

/** The folders a READ may reach: the granted roots plus the read-only ones. Never pass this to a write. */
export function readableRoots(context: {
  roots: readonly string[];
  readOnlyRoots?: readonly string[];
}): readonly string[] {
  return context.readOnlyRoots?.length ? [...context.roots, ...context.readOnlyRoots] : context.roots;
}

export async function resolveWithinRoots(
  requested: string,
  roots: readonly string[],
  baseDirectory?: string
): Promise<string> {
  if (!requested) throw new PathAccessDenied(requested);
  if (roots.length === 0) throw new PathAccessDenied(requested);

  // A relative path resolves against the SESSION's working directory, not process.cwd() -
  // which for a packaged Electron app is wherever the app happened to be launched from, and
  // is never somewhere the user granted.
  // In a WSL folder a Linux program writes `/home/...` for a path in its own distro.
  const base = baseDirectory ? wslLocation(baseDirectory) : null;
  const spelled = base && /^\/(?!\/)/.test(requested) ? wslUncPath(base, requested) : requested;
  const lexical = isAbsolute(spelled) || !baseDirectory ? resolve(spelled) : resolve(baseDirectory, spelled);

  const wsl = wslLocation(lexical);
  // Asking a distro no root lives in would start it only to refuse.
  if (wsl && !roots.some(root => sameDistro(wslLocation(root), wsl))) throw new PathAccessDenied(requested);
  const realRoots = await Promise.all(roots.map(root => realRoot(root, wsl)));
  const real = wsl ? await inDistro(wsl, wsl.linuxPath) : await physicalTarget(lexical);
  if (real === null || !realRoots.some(root => isWithin(root, real))) throw new PathAccessDenied(requested);

  // The lexical path is what the caller gets back: `real` may point at the symlink TARGET,
  // and returning that would silently redirect a write the user believes is going elsewhere.
  // It is safe only because the target was just proven to be inside a granted root too.
  return lexical;
}

/**
 * Resolve `requested` the way the KERNEL will, and prove THAT is inside a granted root.
 *
 * For `resolveWithinRoots` above, the lexical collapse is sound, because every caller of it
 * opens the collapsed path it hands back - the kernel is never shown the original spelling, so
 * the path that was checked and the path that is opened are the same string.
 *
 * A shell command is the one case where that does not hold. Its arguments reach bash as
 * written, and the kernel applies `..` to wherever the symlinks BEFORE it actually landed,
 * while `path.resolve` applies it to the name on the left. Those differ exactly when a granted
 * root holds a link back to itself or to an ancestor: with `r/l -> r`, `cat l/../secret` reads
 * `r/../secret` while `resolve` reports `r/secret` and calls it contained. Verified, not
 * assumed.
 *
 * So the components are walked in order here instead, each prefix resolved before the next is
 * applied, which is what lets a `..` land where the kernel will put it. A component that does
 * not exist cannot hide a symlink under it, so from there the rest is appended as written.
 */
export async function resolveWithinRootsPhysically(
  requested: string,
  roots: readonly string[],
  baseDirectory: string,
  reader: OperandReader = 'program'
): Promise<string> {
  if (!requested) throw new PathAccessDenied(requested);
  if (roots.length === 0) throw new PathAccessDenied(requested);

  const [landed, ...others] = await operandPlaces(requested, roots, baseDirectory, reader);
  if (!landed?.inside || landed.physical === null || others.some(place => !place.inside)) {
    throw new PathAccessDenied(requested);
  }
  return landed.physical;
}

export interface OperandPlace {
  /** Where the operand lands as written. */
  lexical: string;
  /** With every symlink followed; null when it cannot be resolved, or would start a distro to find out. */
  physical: string | null;
  /** Whether `physical` lies inside one of the roots the place was checked against. */
  inside: boolean;
}

/**
 * Each place a command run in `baseDirectory` reaches with `operand`, resolved as the kernel will
 * (see `resolveWithinRootsPhysically`) and checked against `roots`; the first is where the shell
 * itself lands. In a WSL folder the operand is read by Linux rules, plus every other way
 * `wslOperandPlaces` lists, so it is inside only when every reading is.
 */
export async function operandPlaces(
  operand: string,
  roots: readonly string[],
  baseDirectory: string,
  reader: OperandReader = 'program'
): Promise<OperandPlace[]> {
  const wsl = wslLocation(baseDirectory);
  const realRoots = await Promise.all(roots.map(root => realRoot(root, wsl)));
  // Asking a distro no root lives in would start it only to refuse.
  const rooted = (place: string): boolean => {
    const distro = wslLocation(place);
    return !distro || roots.some(root => sameDistro(wslLocation(root), distro));
  };
  const resolved = wsl
    ? await Promise.all(
        wslOperandPlaces(wsl, operand, reader).map(async place => ({
          lexical: lexicalPlace(place),
          physical: rooted(place) ? await physicalPlace(wsl, place) : null,
        }))
      )
    : [
        {
          lexical: resolve(baseDirectory, operand),
          physical: rooted(resolve(baseDirectory, operand))
            ? await physicallyOnHost(operand, baseDirectory).catch(() => null)
            : null,
        },
      ];
  return resolved.map(({ lexical, physical }) => ({
    lexical,
    physical,
    inside: physical !== null && realRoots.some(root => isWithin(root, physical)),
  }));
}

/** Where `operand` lands from `directory` as written: the places `operandPlaces` checks, symlinks left as they are. */
export function operandTargets(directory: string, operand: string, reader: OperandReader = 'program'): string[] {
  const wsl = wslLocation(directory);
  return wsl ? wslOperandPlaces(wsl, operand, reader).map(lexicalPlace) : [resolve(directory, operand)];
}

/** `path.resolve` for a command's operands, which a command in a WSL folder reads by Linux rules. */
export function resolveOperand(directory: string, ...operands: string[]): string {
  return operands.reduce((from, operand) => operandTargets(from, operand, 'shell')[0] ?? from, resolve(directory));
}

/** A place from `wslOperandPlaces` with its `..` applied to the names before it. */
function lexicalPlace(place: string): string {
  const wsl = parseWslPath(place);
  return wsl ? wslUncPath(wsl, posix.resolve(wsl.linuxPath)) : resolve(place);
}

/** A Windows path to another computer, which a command in a WSL folder names without opening a connection to it. */
export const onAnotherComputer = (path: string): boolean => /^[\\/]{2}/.test(path) && !parseWslPath(path);

async function physicallyOnHost(requested: string, baseDirectory: string): Promise<string> {
  const prefix = parse(requested).root;
  // A Windows drive-relative path - `C:notes.txt` - has a root and is still not absolute, and
  // the directory it is relative to is per-drive state no part of this app can see. Only ever
  // true on Windows, since `parse` is the posix one everywhere else and reads that as a name.
  if (prefix !== '' && !isAbsolute(requested)) throw new PathAccessDenied(requested);

  let current = prefix === '' ? await realpathOrSelf(resolve(baseDirectory)) : prefix;
  for (const part of requested.slice(prefix.length).split(/[\\/]+/)) {
    if (part === '' || part === '.') continue;
    // `current` is already resolved, so its parent is the one the kernel would step back to.
    current = part === '..' ? dirname(current) : await realpathOrSelf(join(current, part));
  }
  return current;
}

/**
 * A place from `wslOperandPlaces` for a command in the WSL folder `base`, with every symlink
 * followed: by the distro itself for a place in it. A place in another distro is not on the
 * command's filesystem, and a Windows path to another computer is not looked at; both are null.
 */
async function physicalPlace(base: WslLocation, place: string): Promise<string | null> {
  const named = parseWslPath(place);
  if (named) return sameDistro(named, base) ? inDistro(named, named.linuxPath) : null;
  return onAnotherComputer(place) ? null : physicallyOnHost(place, place).catch(() => null);
}

/**
 * Linux symlinks under the share do not resolve from Windows, so the distro follows them; null when it cannot.
 * A backslash in a Linux name stays in that name, spelled as the share spells it (see `shareName`).
 */
async function inDistro(location: WslLocation, linuxPath: string): Promise<string | null> {
  const real = await wslRealpath(location.distro, linuxPath);
  return real === null ? null : wslUncPath(location, real);
}

/** A WSL root is resolved in its distro only when the path checked against it is in that distro too. */
async function realRoot(root: string, checked: WslLocation | null): Promise<string> {
  const wsl = wslLocation(root);
  if (wsl && !(checked && sameDistro(wsl, checked))) return resolve(root);
  const real = wsl ? await inDistro(wsl, wsl.linuxPath) : await realpath(root).catch(() => null);
  return real ?? resolve(root);
}

/**
 * `realpath`, failures included, except that a WSL path has its symlinks followed by its distro;
 * Windows cannot follow them over the share.
 */
export async function hostRealpath(path: string): Promise<string> {
  const wsl = wslLocation(path);
  if (!wsl) return realpath(path);
  const real = await inDistro(wsl, wsl.linuxPath);
  if (real === null) throw new Error(`Cannot resolve ${path} in its WSL distro`);
  // The distro also answers for a path that does not exist, which realpath refuses.
  await stat(real);
  return real;
}

/** `physicalTarget`, except that a WSL path has its symlinks followed by its distro. */
export async function hostPhysicalTarget(target: string): Promise<string> {
  const wsl = wslLocation(target);
  if (!wsl) return physicalTarget(target);
  const real = await inDistro(wsl, wsl.linuxPath);
  if (real === null) throw new Error(`Cannot resolve ${target} in its WSL distro`);
  return real;
}

/**
 * `path`, plus its real path when a symlink makes the two differ, so a guard built from it holds
 * against targets the checks have resolved. A path that does not exist yet is spelled under its
 * nearest existing parent's real path. Sync, and runs per decision, so keep callers off hot loops.
 */
export function withRealPath(path: string): string[] {
  return spellingsOf(path).known;
}

/** `withRealPath`, and whether both its real path and its own location resolved. */
export function spellingsOf(path: string): { known: string[]; resolved: boolean } {
  const real = realpathSyncNearest(path);
  const own = ownLocation(path);
  const known = [path, ...(real === null ? [] : [real]), ...(own === null ? [] : [own])];
  return { known: [...new Set(known)], resolved: real !== null && own !== null };
}

/**
 * Where `path` itself sits: its parent's real path plus its name, without following a final link.
 * A relative path or a root is returned as given; null only when the parent cannot be resolved.
 */
export function ownLocation(path: string): string | null {
  const parent = dirname(path);
  if (!isAbsolute(path) || parent === path) return path;
  const real = realpathSyncNearest(parent);
  return real === null ? null : join(real, basename(path));
}

/**
 * Codes meaning no file by this name exists. ERR_INVALID_ARG_VALUE is a NUL in the name; ENAMETOOLONG
 * counts only when one component exceeds 255 bytes on POSIX or 255 UTF-16 units on Windows
 * (see isMissingPathError).
 */
export const MISSING_PATH_CODES: ReadonlySet<string> = new Set(['ENOENT', 'ENOTDIR', 'ERR_INVALID_ARG_VALUE']);

const MAX_COMPONENT_LENGTH = 255;

/** True when `code` from resolving `path` means no such file exists. A too-long total path could still hold a real link. */
export function isMissingPathError(code: unknown, path: string): boolean {
  if (MISSING_PATH_CODES.has(String(code))) return true;
  if (code !== 'ENAMETOOLONG') return false;
  // POSIX limits a component in bytes and allows a backslash in a name; Windows counts UTF-16 units.
  const win = process.platform === 'win32';
  return path
    .split(win ? /[\\/]/ : '/')
    .some(part => (win ? part.length : Buffer.byteLength(part, 'utf8')) > MAX_COMPONENT_LENGTH);
}

// Windows volumes outside the mount manager (RAM disks, some virtual drives) make native throw EISDIR.
function nativeOrJsRealpath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch (error) {
    if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EISDIR') throw error;
    return realpathSync(path);
  }
}

/**
 * Whether `code` from reading the link `name` at `candidate` means nothing by that name exists.
 * APFS, HFS+ and drvfs take 255 UTF-16 units, up to 765 bytes, so ENAMETOOLONG proves the name too
 * long only while `candidate` is under PATH_MAX; past it the path's length may be what failed.
 */
export function isMissingNameError(code: unknown, candidate: string, name: string): boolean {
  if (!isMissingPathError(code, name)) return false;
  if (code !== 'ENAMETOOLONG' || process.platform === 'win32') return true;
  return Buffer.byteLength(candidate) < (process.platform === 'darwin' ? 1024 : 4096);
}

/** A path resolved as far as it exists, the rest kept as given, and whether all of it exists. */
export interface NearestPath {
  path: string;
  exists: boolean;
}

/** What one resolution has walked: link hops and names, each bounded. */
export interface NearestWalk {
  hops: number;
  names: number;
}

/** Half of Linux PATH_MAX: more names than any path the kernel accepts can hold. */
export const MAX_WALK_NAMES = 2048;

/**
 * `path` with symlinks resolved as far as it exists, the rest kept as given. Null when resolution
 * fails for any reason but a missing component (EACCES, ELOOP, ...): where it lands is then unknown.
 */
export function realpathSyncNearest(path: string): string | null {
  return nearestSync(path, { hops: 0, names: 0 })?.path ?? null;
}

/**
 * When realpath fails as missing or too long, `path` is resolved one name at a time under its
 * parent's physical path: macOS realpath refuses any path of PATH_MAX (1024) bytes or more, and
 * Linux readlink past 4096, while the physical spelling may be short. A name that cannot be read
 * under an existing parent is null. resolveSubject's `nearest` mirrors this.
 */
function nearestSync(path: string, walk: NearestWalk): NearestPath | null {
  try {
    return { path: nativeOrJsRealpath(path), exists: true };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENAMETOOLONG' && !isMissingPathError(code, path)) return null;
  }
  const parentPath = dirname(path);
  if (++walk.names > MAX_WALK_NAMES || parentPath === path) return null;
  const parent = nearestSync(parentPath, walk);
  if (parent === null) return null;
  const name = basename(path);
  const candidate = join(parent.path, name);
  // Nothing under a missing folder can be a link, but `..` climbs back out to where one can be.
  if (!parent.exists) return name === '..' ? null : { path: candidate, exists: false };
  let target: string;
  try {
    target = readlinkSync(candidate);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EINVAL') {
      try {
        return { path: nativeOrJsRealpath(candidate), exists: true };
      } catch {
        return null;
      }
    }
    return isMissingNameError(code, candidate, name) ? { path: candidate, exists: false } : null;
  }
  // A dangling link is still followed by a write, which creates its target.
  if (++walk.hops > MAX_LINK_HOPS) return null;
  return nearestSync(isAbsolute(target) ? target : `${parent.path}${sep}${target}`, walk);
}

async function realpathOrSelf(target: string): Promise<string> {
  return realpath(target).catch(() => target);
}

/**
 * The real path of `target`, or of its nearest existing ancestor when it does not exist.
 * Walking up terminates at the filesystem root, which always exists.
 */
export async function realpathNearest(target: string): Promise<string> {
  let current = target;
  for (;;) {
    try {
      return await realpath(current);
    } catch {
      const parent = resolve(current, '..');
      if (parent === current) return current;
      current = parent;
    }
  }
}

/**
 * Where opening `target` would land, every symlink followed - including a dangling one, which
 * `open(O_CREAT)` follows to create its target. `realpathNearest` stops at the nearest existing
 * ancestor, so a link in a granted folder aimed at a file that does not exist yet would look
 * like a new file inside the folder.
 */
export async function physicalTarget(target: string): Promise<string> {
  try {
    return await realpath(target);
  } catch {
    // A dangling link can contain `..` after another link. Resolve its components in order:
    // path.resolve(directory, link) would collapse that `..` before following the earlier link.
    const absolute = resolve(target);
    let current = parse(absolute).root;
    let pending = absolute.slice(current.length).split(sep);
    let hops = 0;
    while (pending.length > 0) {
      const part = pending.shift();
      if (!part || part === '.') continue;
      if (part === '..') {
        current = dirname(current);
        continue;
      }
      const candidate = join(current, part);
      const link = await linkAt(candidate, target);
      if (link === undefined) {
        current = candidate;
        continue;
      }
      if (link === null) {
        // Existing components also supply their canonical casing on case-insensitive volumes.
        current = await realpath(candidate).catch(() => {
          throw new PathAccessDenied(target);
        });
        continue;
      }
      if (++hops > MAX_LINK_HOPS) throw new PathAccessDenied(target);
      const root = parse(link).root;
      if (isAbsolute(link)) current = root;
      pending = [...link.slice(root.length).split(sep), ...pending];
    }
    return current;
  }
}

/**
 * The link text at `candidate`: null when it is no link, undefined when it does not exist; any other
 * failure refuses, worded like a path outside the roots so the refusal does not tell the two apart.
 */
async function linkAt(candidate: string, target: string): Promise<string | null | undefined> {
  try {
    return await readlink(candidate);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EINVAL') return null;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    // ENAMETOOLONG, EACCES, ...: the name could still be a link.
    throw new PathAccessDenied(target);
  }
}
