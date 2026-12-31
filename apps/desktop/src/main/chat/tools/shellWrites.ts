import { isProjectLoadedPath } from '../permissions/protectedPlaces';
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, lstat, readFile, readlink, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import type { Node } from 'web-tree-sitter';
import { gitArgumentPath, gitCommand, gitCommandEnv, hostGitArgs, quickGitTimeout } from '../../git/hostGitArgs';
import { withWslEnv, wslLocation, wslUncPath } from '../../wsl/wslPath';
import type { ConfigEntry } from './gitTable';
import { isWithin, resolveOperand } from './paths';
import { findOnPath, resolveUserPath, WINDOWS_ROOTED } from './userPath';
import { own } from '@shared/ownKeys';

/**
 * Paths a command rewrites in place: `files` are single files, `trees` are folders whose
 * contents may all have changed. Relative paths resolve against the command's folder, by Linux
 * rules in a WSL folder.
 */
export interface InPlaceWrites {
  files: string[];
  trees: string[];
  /** Whether what it writes may include symlinks: an extracted archive, an applied diff or a checkout. */
  links?: boolean;
  /** Whether it may write somewhere the scan cannot name. */
  unread?: boolean;
  /**
   * `trees` hold nothing new beyond `files`: paths git took from a commit or the index, or a patch limited to `files`,
   * in the work tree git found where it ran.
   */
  restored?: true;
  /** The only missing information is a ref changed by an earlier, otherwise readable Git command. */
  refsMovedOnly?: true;
  /** The folder operand, as written, of a clone from another computer, whose tree the scan cannot list. */
  remote?: string;
}

const MAX_PATCH_BYTES = 2 * 1024 * 1024;

/** Short options whose value is the next word when nothing is attached. */
const AWK_VALUED = 'fvieEl';
const PATCH_VALUED = 'BDdFgioprVYz';
const TAR_VALUED = 'bCfFgHIKLNTVX';

const DECOMPRESSORS: Record<string, { always: boolean }> = {
  gunzip: { always: true },
  gzip: { always: false },
  bunzip2: { always: true },
  bzip2: { always: false },
  unxz: { always: true },
  xz: { always: false },
  unlzma: { always: true },
  lzma: { always: false },
  unzstd: { always: true },
  zstd: { always: false },
  uncompress: { always: true },
};
const COMPRESSED_SUFFIX: [RegExp, string][] = [
  [/\.(tgz|taz|tbz2?|txz|tzst)$/, '.tar'],
  [/\.(gz|z|Z|bz2|xz|lzma|zst)$/, ''],
];

/** Operands other than option values, with `--` ending the options. */
function operands(args: readonly string[], valued: string, leadingOnly = false): string[] {
  const out: string[] = [];
  let options = true;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (options && arg === '--') {
      options = false;
      continue;
    }
    if (options && arg.length > 1 && arg.startsWith('-')) {
      if (!arg.startsWith('--') && valued.includes(arg.at(-1) ?? '')) index++;
      continue;
    }
    if (leadingOnly) options = false;
    out.push(arg);
  }
  return out;
}

/** Value of a short option (`-dX`, `-d X`) or long one (`--directory=X`, `--directory X`). */
function optionValue(args: readonly string[], short: string | null, long: string | null): string | undefined {
  for (const [index, arg] of args.entries()) {
    if (long && arg === long) return args[index + 1];
    if (long && arg.startsWith(`${long}=`)) return arg.slice(long.length + 1);
    if (short && arg === short) return args[index + 1];
    if (short && arg.startsWith(short) && !arg.startsWith('--')) return arg.slice(short.length);
  }
  return undefined;
}

function shortCluster(arg: string): string {
  return arg.length > 1 && arg.startsWith('-') && !arg.startsWith('--') ? arg.slice(1) : '';
}

const hasGlob = (path: string): boolean => /[?*[]/.test(path);
/** A glob's fixed leading folder, so `src/*.sh` counts as all of `src`. */
function treeOf(path: string): string {
  if (!hasGlob(path)) return path;
  const prefix = path.slice(0, /[?*[]/.exec(path)?.index);
  return prefix.endsWith('/') ? prefix.slice(0, -1) || '/' : dirname(prefix);
}

/** An archive member under the folder it is extracted to, joined with `/` so a WSL folder's command reads it by Linux rules. */
const memberIn = (base: string, member: string): string => `${base}/${treeOf(member)}`;

interface EditOptions {
  /** Options that give the program, so the first operand is a file. */
  script: string;
  scriptLong: string[];
  valued: string;
  valuedLong: string[];
  /** Short options whose value is always attached (`perl -Mstrict`). */
  attached: string;
}

/**
 * The files a sed, perl or ruby run edits in place, or none without `-i`. A short `i` takes the
 * rest of its cluster as the backup suffix (`-ie` is suffix `e`), and the first operand is the
 * program unless an option gave one.
 */
function editedFiles(args: readonly string[], options: EditOptions, stopAtOperand: boolean): string[] {
  let inPlace = false;
  let scriptGiven = false;
  const words: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--') {
      words.push(...args.slice(index + 1));
      break;
    }
    if (arg.startsWith('--')) {
      const [name, value] = arg.slice(2).split(/=(.*)/s);
      if (name.startsWith('in-place')) inPlace = true;
      if (options.scriptLong.includes(name)) scriptGiven = true;
      if (value === undefined && options.valuedLong.includes(name)) index++;
      continue;
    }
    if (arg.length > 1 && arg.startsWith('-')) {
      for (let at = 1; at < arg.length; at++) {
        const letter = arg[at];
        if (letter === 'i') {
          inPlace = true;
          break;
        }
        if (options.script.includes(letter)) scriptGiven = true;
        if (options.valued.includes(letter)) {
          if (at === arg.length - 1) index++;
          break;
        }
        if (options.attached.includes(letter)) break;
      }
      continue;
    }
    words.push(arg);
    if (stopAtOperand) {
      words.push(...args.slice(index + 1));
      break;
    }
  }
  // BSD `sed -i ''` passes an empty suffix word.
  const operands = words.filter(Boolean);
  if (!inPlace) return [];
  return scriptGiven ? operands : operands.slice(1);
}

const SED: EditOptions = {
  script: 'ef',
  scriptLong: ['expression', 'file'],
  valued: 'efl',
  valuedLong: ['expression', 'file', 'line-length'],
  attached: '',
};
const SCRIPT: EditOptions = { script: 'eE', scriptLong: [], valued: 'eE', valuedLong: [], attached: '0CdDFIlmMrx' };

function awkFiles(args: readonly string[]): string[] {
  let inPlace = false;
  let scriptGiven = false;
  const words: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--') {
      words.push(...args.slice(index + 1));
      break;
    }
    if (arg.startsWith('--')) {
      const [name, value] = arg.slice(2).split(/=(.*)/s);
      const next = value ?? args[index + 1];
      if (name === 'include' && next === 'inplace') inPlace = true;
      if (['file', 'source', 'exec'].includes(name)) scriptGiven = true;
      if (value === undefined && ['file', 'source', 'exec', 'include', 'assign', 'load'].includes(name)) index++;
      continue;
    }
    if (arg.length > 1 && arg.startsWith('-')) {
      const letter = arg[1];
      const value = arg.length > 2 ? arg.slice(2) : args[index + 1];
      if (letter === 'i' && value === 'inplace') inPlace = true;
      if ('feE'.includes(letter)) scriptGiven = true;
      if (AWK_VALUED.includes(letter) && arg.length === 2) index++;
      continue;
    }
    words.push(arg);
  }
  if (!inPlace) return [];
  return scriptGiven ? words : words.slice(1);
}

function inPlaceEdit(program: string, args: readonly string[]): string[] {
  if (program === 'sed') return editedFiles(args, SED, false);
  if (program === 'perl' || program === 'ruby') return editedFiles(args, SCRIPT, true);
  if (program === 'awk' || program === 'gawk') return awkFiles(args);
  return [];
}

/** tar long options that take a value in the next word. */
const TAR_VALUED_LONG = [
  'file',
  'files-from',
  'exclude-from',
  'blocking-factor',
  'directory',
  'to-command',
  'use-compress-program',
  'info-script',
  'new-volume-script',
  'rsh-command',
  'rmt-command',
  'transform',
  'xform',
  'checkpoint-action',
  'index-file',
];

/** tar options that run a program, rename members or write a file of their own, so what it writes is unread. */
const TAR_UNREAD_LONG = TAR_VALUED_LONG.slice(5);

/**
 * GNU and BSD tar, including the old `tar xzf a.tgz` form whose letters take values in order; null when an
 * option makes what it writes unreadable. A long option is matched by any prefix, as getopt_long takes one.
 */
function tarTrees(args: readonly string[]): string[] | null {
  return tarExtraction(args)?.trees ?? null;
}

/** What `tarTrees` reads, with the archive an extraction reads and how many leading components it strips. */
function tarExtraction(
  args: readonly string[]
): { trees: string[]; archive?: string; directory: string; strip: number; whole: boolean } | null {
  const rest = [...args];
  let extract = false;
  let absolute = false;
  let unread = false;
  let directory: string | undefined;
  let archive: string | undefined;
  let strip = 0;
  const members: string[] = [];
  const changeDirectory = (value: string | undefined): void => {
    // Repeated -C options are relative to the previous directory, including through links.
    if (directory !== undefined) unread = true;
    directory = value;
  };
  const takeShort = (letters: string, attached: boolean): void => {
    for (let index = 0; index < letters.length; index++) {
      const letter = letters[index];
      if (letter === 'x') extract = true;
      if (letter === 'P') absolute = true;
      if (letter === 'I' || letter === 'F') unread = true;
      if (!TAR_VALUED.includes(letter)) continue;
      const tail = letters.slice(index + 1);
      const value = attached && tail ? tail : rest.shift();
      if (letter === 'C') changeDirectory(value);
      if (letter === 'f') archive = value;
      if (attached) return;
    }
  };
  const first = rest[0];
  if (first !== undefined && /^[A-Za-z]+$/.test(first)) takeShort(rest.shift() as string, false);
  while (rest.length > 0) {
    const arg = rest.shift() as string;
    if (arg === '--') {
      members.push(...rest.splice(0));
    } else if (arg.startsWith('--')) {
      const [name = '', value] = arg.slice(2).split(/=(.*)/s);
      const names = (option: string): boolean => name.length >= 2 && option.startsWith(name);
      if (names('extract') || names('get')) extract = true;
      if (names('absolute-names')) absolute = true;
      if (TAR_UNREAD_LONG.some(names)) unread = true;
      if (name.length >= 3 && 'directory'.startsWith(name)) changeDirectory(value ?? rest.shift());
      else if (name.length >= 3 && 'strip-components'.startsWith(name)) strip = Number(value ?? rest.shift());
      else if (name === 'file') archive = value ?? rest.shift();
      else if (value === undefined && TAR_VALUED_LONG.some(names)) rest.shift();
    } else if (arg.length > 1 && arg.startsWith('-')) {
      takeShort(arg.slice(1), true);
    } else {
      members.push(arg);
    }
  }
  if (unread) return null;
  const base = directory ?? '.';
  if (!extract) return { trees: [], directory: base, strip, whole: false };
  // Members keep a leading `/` and `..`, so the archive may write anywhere.
  if (absolute) return { trees: ['/'], directory: base, strip, whole: false };
  const trees = members.length > 0 ? members.map(member => memberIn(base, member)) : [base];
  return { trees, ...(archive === undefined ? {} : { archive }), directory: base, strip, whole: true };
}

/** Archive members an extraction lists before the scan reads them as paths instead of a whole tree. */
const LISTED_MEMBERS = 10_000;

/** The granted roots of the scan running now, for the git calls that do not take them, and its PATH lookups. */
const scanRoots = new AsyncLocalStorage<{ roots: readonly string[] }>();

/** Runs `scan` with `roots` as the granted roots git is found outside of (see pathOutside). */
export function withGrantedRoots<T>(roots: readonly string[], scan: () => Promise<T>): Promise<T> {
  return scanRoots.run({ roots }, scan);
}

/** pathOutside and the programs found on it, by PATH and roots: reading PATH entries is slow over a WSL mount. */
const outsidePaths = new Map<string, Promise<string>>();
const foundPrograms = new Map<string, Promise<string | null>>();

function outsidePath(roots: readonly string[]): Promise<string> {
  const key = JSON.stringify([process.env.PATH ?? '', roots]);
  let path = outsidePaths.get(key);
  if (path === undefined) outsidePaths.set(key, (path = pathOutside(roots)));
  return path;
}

/** `program` on pathOutside(roots). */
async function scanProgram(program: string, roots: readonly string[]): Promise<{ path: string; file: string } | null> {
  const outside = await outsidePath(roots);
  const name = `${program}\0${outside}`;
  let file = foundPrograms.get(name);
  if (file === undefined) {
    file = findOnPath(program, outside);
    foundPrograms.set(name, file);
    // A program not found is looked for again, as it may be installed meanwhile.
    void file.then(found => {
      if (found === null && foundPrograms.get(name) === file) foundPrograms.delete(name);
    });
  }
  const found = await file;
  return found === null ? null : { path: outside, file: found };
}

/**
 * PATH with only its absolute entries outside every granted root, physically as well as by name, so neither a
 * program the scan starts nor a filter that program starts (tar's `gzip -d`) is one a granted folder holds.
 */
async function pathOutside(roots: readonly string[]): Promise<string> {
  const windows = process.platform === 'win32';
  const separator = windows ? ';' : ':';
  const realRoots = await Promise.all(roots.map(root => realpath(root).catch(() => root)));
  const granted = [...roots, ...realRoots];
  const entries = (process.env.PATH ?? '')
    .split(separator)
    .map(raw => raw.trim().replace(/^"(.*)"$/, '$1'))
    .filter(entry => (windows ? WINDOWS_ROOTED.test(entry) : isAbsolute(entry)));
  // Links are read side by side: each is a round trip over a WSL mount.
  const kept = await Promise.all(
    entries.map(async entry => {
      const places = [entry, await realpath(entry).catch(() => entry)];
      return places.some(place => granted.some(root => isWithin(root, place))) ? null : entry;
    })
  );
  return kept.filter((entry): entry is string => entry !== null).join(separator);
}

/** Runs a listing program from its own folder with `path` as its only PATH, so it starts nothing from the project. */
function runListing(
  file: string,
  args: readonly string[],
  path: string,
  cwd = dirname(file),
  extra: NodeJS.ProcessEnv = {}
): Promise<string | null> {
  const env: NodeJS.ProcessEnv = {};
  for (const key of Object.keys(process.env)) if (key.toUpperCase() !== 'PATH') env[key] = process.env[key];
  Object.assign(env, extra);
  env.PATH = path;
  return new Promise(done => {
    execFile(file, args, { cwd, env, timeout: 2000, maxBuffer: GIT_OUTPUT_BYTES, windowsHide: true }, (error, stdout) =>
      done(error ? null : stdout)
    );
  });
}

/** Whether each tar on PATH is GNU tar, which alone reads `host:file` as a remote archive and takes `--force-local`. */
const gnuTar = new Map<string, Promise<boolean>>();

/**
 * One archive listing, from the program found on PATH outside every granted root: a member name per line, or a long
 * listing whose lines open with each member's type. Null for stdin, a name read as an option, or an archive on
 * another host, which the scan never opens (`host:file` for tar, a `\\host\share` or `//host/` path).
 */
async function listArchive(
  cwd: string,
  program: string,
  archive: string,
  args: readonly string[],
  roots: readonly string[]
): Promise<string | null> {
  if (archive.startsWith('-') || /^[\\/]{2}/.test(archive)) return null;
  if (/^[^/\\]*:/.test(archive.replace(/^[A-Za-z]:[\\/]/, ''))) return null;
  const found = await scanProgram(program, roots);
  if (found === null) return null;
  const { path, file } = found;
  const absolute = resolve(cwd, archive);
  if (program === 'unzip') return runListing(file, [...args, '--', absolute], path);
  let gnu = gnuTar.get(file);
  if (gnu === undefined) {
    gnu = runListing(file, ['--version'], path).then(version => /GNU tar/.test(version ?? ''));
    gnuTar.set(file, gnu);
  }
  return runListing(file, [...args, ...((await gnu) ? ['--force-local'] : []), `--file=${absolute}`], path);
}

/** find tests that only select by name, path or type, with the value each takes; a last `-print` is dropped. */
const FIND_TESTS = /^-(name|iname|path|ipath|wholename|iwholename|type)$/;
/** Tests that only narrow what find prints, so without `-o`, `!` or a group dropping one prints more, never other. */
const FIND_NARROWS = /^-(empty|readable|writable|executable|nouser|nogroup|xdev|mount)$/;
const FIND_NARROWS_VALUED =
  /^-(mtime|mmin|atime|amin|ctime|cmin|used|size|newer|anewer|cnewer|newer[aBcmt]{2}|perm|user|group|uid|gid|links|inum|samefile|regex|iregex|fstype)$/;
const FIND_LISTED = 1000;

/**
 * What a POSIX `find` over `folders` (from `cwd`) prints with the same tests and `select` ANDed on, which the
 * system find lists so a large tree costs no walk here; null when a test is not one it reads, find fails, or it
 * lists too many. With `-print` last, the rest selects all it prints and more, as with `A -o B -print`.
 */
async function findSelected(
  cwd: string,
  folders: readonly string[],
  tests: readonly string[],
  roots: readonly string[],
  select: readonly string[]
): Promise<string[] | null> {
  const globals: string[] = [];
  const kept: string[] = [];
  const anded = !tests.some(test => ['!', '-not', '(', ')', '-o', '-or', ','].includes(test));
  for (let index = 0; index < tests.length; index++) {
    const test = tests[index] as string;
    const value = tests[index + 1];
    if (/^-(maxdepth|mindepth)$/.test(test) && value !== undefined && /^\d+$/.test(value)) {
      globals.push(test, value);
      index++;
    } else if (test === '-depth') {
      // Kept, as it turns `-prune` off.
      globals.push(test);
    } else if (FIND_TESTS.test(test) && value !== undefined) {
      kept.push(test, value);
      index++;
    } else if (anded && FIND_NARROWS.test(test)) continue;
    else if (anded && FIND_NARROWS_VALUED.test(test) && value !== undefined) index++;
    else if (['!', '-not', '(', ')', '-o', '-or', '-a', '-and', '-prune'].includes(test)) kept.push(test);
    else if (!((test === '-print' || test === '-print0') && index === tests.length - 1)) return null;
  }
  if (process.platform === 'win32') return null;
  const program = await scanProgram('find', roots);
  if (program === null) return null;
  const { path, file } = program;
  const starts = folders.map(folder =>
    folder.startsWith('-') || folder.startsWith('(') || folder === '!' ? `./${folder}` : folder
  );
  const expression = kept.length > 0 ? ['(', ...kept, ')'] : [];
  // In the C locale `[[:space:]]` is the bytes xargs splits at.
  const listed = await runListing(file, ['-P', ...starts, ...globals, ...expression, ...select, '-print0'], path, cwd, {
    LC_ALL: 'C',
  });
  const found = listed?.split('\0').filter(entry => entry !== '') ?? null;
  return found === null || found.length > FIND_LISTED ? null : found.map(entry => resolve(cwd, entry));
}

/** The folders `find` over `folders` prints with `tests` (see findSelected). */
export function findFolders(
  cwd: string,
  folders: readonly string[],
  tests: readonly string[],
  roots: readonly string[]
): Promise<string[] | null> {
  return findSelected(cwd, folders, tests, roots, ['-type', 'd']);
}

/**
 * The paths `find` over `folders` prints with `tests` (see findSelected), less `select`, that xargs would not pass
 * whole: those holding a blank, a quote or a backslash, or a part starting with `-`; with `globs`, also those holding a
 * character bash globs (globbedInShell).
 */
export function findOddPaths(
  cwd: string,
  folders: readonly string[],
  tests: readonly string[],
  roots: readonly string[],
  select: readonly string[] = [],
  globs = false
): Promise<string[] | null> {
  const globbed = globs ? ['*\\**', '*\\?*', '*\\[*'] : [];
  const odd = ['*[[:space:]]*', "*'*", '*"*', '*\\\\*', ...globbed, '*/-*'].flatMap((pattern, index) => [
    ...(index > 0 ? ['-o'] : []),
    '-path',
    pattern,
  ]);
  return findSelected(cwd, folders, tests, roots, [...select, '(', ...odd, ')']);
}

/**
 * Whether a path git prints without `-z` may reach xargs's program as other words: git quotes a byte outside
 * printable ASCII, xargs splits at blanks and quotes, and a part starting with `-` may read as an option.
 */
export const oddForXargs = (path: string): boolean => /[^\x21-\x7e]|['"\\]|(^|\/)-/.test(path);

/** Whether bash may glob a path it splits out of an unquoted substitution, which xargs passes as it is. */
export const globbedInShell = (path: string): boolean => /[*?[]/.test(path);

/** The links `find` over `folders` prints with `tests` (see findSelected). */
export function findLinks(
  cwd: string,
  folders: readonly string[],
  tests: readonly string[],
  roots: readonly string[]
): Promise<string[] | null> {
  return findSelected(cwd, folders, tests, roots, ['-type', 'l']);
}

/** The settings files (`.claude/settings*`) `find` over `folders` prints with `tests` (see findSelected). */
export async function findSettings(
  cwd: string,
  folders: readonly string[],
  tests: readonly string[],
  roots: readonly string[]
): Promise<string[] | null> {
  const named = await findSelected(cwd, folders, tests, roots, ['-iname', 'settings*']);
  return named?.filter(isSettingsPath) ?? null;
}

/** Whether `path` names a settings file directly in a `.claude` folder, in any case. */
export const isSettingsPath = (path: string): boolean => /(^|[\\/])\.claude[\\/]settings[^\\/]*$/i.test(path);

/**
 * The files an extraction into a folder holding `.claude` writes, from a listing of the archive: null when it
 * cannot be listed or a member is a link, is absolute, climbs with `..` or names a `.claude` folder.
 */
async function extractedMembers(
  program: string,
  args: readonly string[],
  cwd: string,
  roots: readonly string[]
): Promise<string[] | null> {
  if (wslLocation(cwd) !== null) return null;
  let names: string[];
  let types: string[];
  let directory: string;
  let strip = 0;
  if (program === 'unzip') {
    const archive = args.find(arg => !arg.startsWith('-') && arg !== optionValue(args, '-d', null));
    directory = optionValue(args, '-d', null) ?? '.';
    const listed = archive === undefined ? null : await listArchive(cwd, 'unzip', archive, ['-Z'], roots);
    if (listed === null) return null;
    const lines = listed.split('\n').filter(line => /^[-dlbcps][-rwxsStT]{9}\s/.test(line));
    const parsed = lines.map(line => /^\S{10}\s+\S+\s+\S+\s+\d+\s+\S+\s+\S+\s+\S+\s+\S+\s(.*)$/.exec(line)?.[1]);
    if (parsed.some(name => name === undefined)) return null;
    names = parsed as string[];
    types = lines.map(line => line[0] as string);
  } else {
    const read = tarExtraction(args);
    if (!read?.whole || read.archive === undefined || !Number.isInteger(read.strip) || read.strip < 0) return null;
    ({ directory, strip } = read);
    const [plain, long] = await Promise.all([
      listArchive(cwd, program, read.archive, ['-t'], roots),
      listArchive(cwd, program, read.archive, ['-tv'], roots),
    ]);
    if (plain === null || long === null) return null;
    names = plain.split('\n').filter(line => line !== '');
    types = long
      .split('\n')
      .filter(line => line !== '')
      .map(line => line[0] as string);
    if (types.length !== names.length) return null;
  }
  if (names.length > LISTED_MEMBERS) return null;
  const files: string[] = [];
  for (const [index, name] of names.entries()) {
    const parts = name.split('/').slice(strip);
    if (!['-', 'd'].includes(types[index] ?? '') || name.startsWith('/') || /^[A-Za-z]:/.test(name)) return null;
    if (name.split(/[\\/]/).some(part => part === '..' || part.toLowerCase() === '.claude')) return null;
    if (parts.length > 0 && parts.join('/') !== '') files.push(resolveOperand(cwd, directory, parts.join('/')));
  }
  return files;
}

function unzipTrees(args: readonly string[]): string[] {
  if (args.some(arg => /[lptcZz]/.test(shortCluster(arg).replace(/d.*$/, '')))) return [];
  // `-:` keeps `../` in member names.
  if (args.some(arg => shortCluster(arg).replace(/d.*$/, '').includes(':'))) return ['/'];
  const directory = optionValue(args, '-d', null);
  const words: string[] = [];
  let excluding = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '-x') excluding = true;
    else if (arg.startsWith('-')) {
      excluding = false;
      if (arg === '-d' || arg === '-P') index++;
    } else if (!excluding) words.push(arg);
  }
  const base = directory ?? '.';
  const members = words.slice(1);
  return members.length > 0 ? members.map(member => memberIn(base, member)) : [base];
}

function decompressed(program: string, args: readonly string[]): string[] {
  const shorts = args.map(shortCluster).join('');
  const decompress =
    own(DECOMPRESSORS, program)?.always ||
    shorts.includes('d') ||
    args.some(arg => arg === '--decompress' || arg === '--uncompress');
  const toStdout = /[ctl]/.test(shorts) || args.some(arg => arg === '--stdout' || arg === '--to-stdout');
  if (!decompress || toStdout) return [];
  const output = program.endsWith('zstd') ? optionValue(args, '-o', null) : undefined;
  if (output) return [output];
  return operands(args, program.endsWith('zstd') ? 'o' : '').flatMap(path => {
    const match = COMPRESSED_SUFFIX.find(([suffix]) => suffix.test(path));
    return match ? [path.replace(match[0], match[1])] : [];
  });
}

/** Every path a diff header names, at every `-p` strip level, since the level is not always on the command line. */
export function patchedPaths(diff: string): string[] {
  const paths = new Set<string>();
  const add = (raw: string): void => {
    const path = raw.replace(/^"(.*)"$/, '$1');
    if (!path || path === '/dev/null') return;
    const parts = path.split('/').filter(Boolean);
    for (let index = 0; index < parts.length; index++) paths.add(parts.slice(index).join('/'));
    if (isAbsolute(path)) paths.add(path);
  };
  for (const line of diff.split('\n')) {
    const git = /^diff --git ("[^"]*"|\S+) ("[^"]*"|\S+)/.exec(line);
    if (git) {
      add(git[1]);
      add(git[2]);
      continue;
    }
    const header = /^(?:\+\+\+|---|\*\*\*|Index:|rename to|copy to) +([^\t\n]+)/.exec(line);
    if (header) add(header[1].trim());
  }
  return [...paths];
}

/** The text a command reads on standard input from a `<` file, a heredoc or a here-string. */
async function stdinText(node: Node, cwd: string): Promise<string | null> {
  const parent = node.parent;
  if (parent?.type !== 'redirected_statement') return null;
  for (const child of parent.namedChildren) {
    if (!child) continue;
    if (child.type === 'heredoc_redirect') {
      return child.descendantsOfType('heredoc_body')[0]?.text ?? null;
    }
    if (child.type === 'herestring_redirect') return child.namedChildren.at(-1)?.text ?? null;
    if (child.type === 'file_redirect' && child.text.trimStart().startsWith('<')) {
      const target = child.childForFieldName('destination')?.text;
      if (target) return readSmall(resolveOperand(cwd, target.replace(/^(['"])(.*)\1$/, '$2')));
    }
  }
  return null;
}

async function readSmall(path: string): Promise<string | null> {
  if (path.includes('$') || path.includes('`')) return null;
  const info = await stat(path).catch(() => null);
  if (!info?.isFile() || info.size > MAX_PATCH_BYTES) return null;
  return readFile(path, 'utf8').catch(() => null);
}

async function patchWrites(args: readonly string[], node: Node, cwd: string): Promise<InPlaceWrites> {
  if (args.includes('--dry-run')) return { files: [], trees: [] };
  const directory = optionValue(args, '-d', '--directory') ?? '.';
  const [original, patchFile] = operands(args, PATCH_VALUED);
  const output = optionValue(args, '-o', '--output');
  // patch moves into `-d` before it reads its own arguments; a `<` redirect is the shell's.
  const files = [original, output].filter((path): path is string => !!path && path !== '-');
  const source = optionValue(args, '-i', '--input') ?? patchFile;
  const diff = source ? await readSmall(resolveOperand(cwd, directory, source)) : await stdinText(node, cwd);
  const named = diff ? patchedPaths(diff) : [];
  return {
    files: [...files, ...named].map(path => resolveOperand(cwd, directory, path)),
    trees: named.length === 0 && files.length === 0 ? [directory] : [],
  };
}

/** The folder holding `.git` at or above `directory`, else null. */
export async function findRepositoryRoot(directory: string): Promise<string | null> {
  for (let current = directory; ; current = dirname(current)) {
    if (await stat(join(current, '.git')).catch(() => null)) return current;
    if (dirname(current) === current) return null;
  }
}

/** Whether git takes `folder` for a git dir when it searches from it: HEAD beside objects and refs folders. */
export async function isGitDirectory(folder: string): Promise<boolean> {
  const [head, objects, refs] = await Promise.all(
    ['HEAD', 'objects', 'refs'].map(name => stat(join(folder, name)).catch(() => null))
  );
  return head?.isFile() === true && objects?.isDirectory() === true && refs?.isDirectory() === true;
}

/** The folder holding `.git` at or above `directory`, else `directory` itself. */
export async function repositoryRoot(directory: string): Promise<string> {
  return (await findRepositoryRoot(directory)) ?? directory;
}

const GIT_OUTPUT_BYTES = 4 * 1024 * 1024;
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

/**
 * A git query run in `directory` with hooks and fsmonitor off and no inherited GIT_* setting, so it reads the
 * repository the folder names. Every query is plumbing that reads no work-tree file, and attributes are read from
 * the empty tree with no lazy fetch, so no filter, textconv or fetch the repository configures runs. Its exit code
 * and output; null when it could not run, timed out or overran.
 */
async function gitRun(
  directory: string,
  args: readonly string[],
  environment?: GitEnvironment
): Promise<GitResult | null> {
  const launch = await gitLaunch(directory, args, environment);
  return launch && gitExec(launch);
}

/** The only variables a query may `set`: where git finds config, and the CONFIG_ENV_PREFIX names signingQuery gives `--config-env`. */
const QUERY_ENVIRONMENT =
  /^(HOME|XDG_CONFIG_HOME|GIT_CONFIG_(NOSYSTEM|GLOBAL|SYSTEM)|GIT_CEILING_DIRECTORIES|B4M_CONFIG_ENV_\d+)$/;
const CONFIG_ENV_PREFIX = 'B4M_CONFIG_ENV_';

/** Changes to a query's env: `set` variables, and whether it keeps the GIT_CONFIG_{NOSYSTEM,GLOBAL,SYSTEM} files of this process. */
interface GitEnvironment {
  set?: Readonly<Record<string, string>>;
  keepConfigFiles?: boolean;
}

type GitResult = { code: number; stdout: string; stderr?: string };

interface GitLaunch {
  file: string;
  args: string[];
  cwd?: string;
  env: NodeJS.ProcessEnv;
  timeout: number;
}

/** How gitRun runs `git args` in `directory`; null when there is no git to run. */
async function gitLaunch(
  directory: string,
  args: readonly string[],
  environment?: GitEnvironment
): Promise<GitLaunch | null> {
  const inherited = await gitCommandEnv(directory);
  const env: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(inherited ?? process.env).filter(
      ([name]) =>
        !name.toUpperCase().startsWith('GIT_') ||
        (environment?.keepConfigFiles === true && /^GIT_CONFIG_(NOSYSTEM|GLOBAL|SYSTEM)$/i.test(name))
    )
  );
  for (const name of Object.keys(environment?.set ?? {})) {
    if (!QUERY_ENVIRONMENT.test(name)) return null;
    for (const held of Object.keys(env)) if (held.toUpperCase() === name.toUpperCase()) delete env[held];
  }
  Object.assign(env, environment?.set);
  // GIT_ALLOW_PROTOCOL=none also stops a lazy fetch on git older than GIT_NO_LAZY_FETCH (2.39.4 and 2.45.1).
  // A trace2 variable outranks the trace2.*Target config a query's config file may set.
  const settings = {
    GIT_ATTR_SOURCE: EMPTY_TREE,
    GIT_NO_LAZY_FETCH: '1',
    GIT_ALLOW_PROTOCOL: 'none',
    GIT_TRACE2: '0',
    GIT_TRACE2_EVENT: '0',
    GIT_TRACE2_PERF: '0',
  };
  Object.assign(env, settings);
  // Through wsl.exe only the variables WSLENV names reach Linux git.
  if (inherited)
    env.WSLENV = withWslEnv(env, [...Object.keys(settings), ...Object.keys(environment?.set ?? {})]).WSLENV;
  const nullDevice = wslLocation(directory) || process.platform !== 'win32' ? '/dev/null' : 'NUL';
  const command = await gitCommand(
    directory,
    hostGitArgs(
      [
        '--no-optional-locks',
        '-c',
        `core.attributesFile=${nullDevice}`,
        '-c',
        'safe.bareRepository=explicit',
        '-C',
        gitArgumentPath(directory, directory),
        ...args,
      ],
      directory
    )
  );
  if (!command) return null;
  if (!inherited) {
    // Bare `git` would resolve through this process's PATH from the project folder.
    const found = await scanProgram('git', scanRoots.getStore()?.roots ?? []);
    if (found === null) return null;
    const { path, file } = found;
    for (const name of Object.keys(env)) if (name.toUpperCase() === 'PATH') delete env[name];
    env.PATH = path;
    command.file = file;
  }
  return { ...command, env, timeout: quickGitTimeout(inherited) };
}

function gitExec({ file, args, cwd, env, timeout }: GitLaunch): Promise<GitResult | null> {
  return new Promise(done => {
    execFile(
      file,
      args,
      { cwd, env, timeout, maxBuffer: GIT_OUTPUT_BYTES, windowsHide: true },
      (error, stdout, stderr) => {
        if (!error) done({ code: 0, stdout, stderr });
        else done(typeof error.code === 'number' && !error.killed ? { code: error.code, stdout, stderr } : null);
      }
    );
  });
}

/** Whether the branch checked out in `cwd` tracks an upstream, which a bare `git rebase` or `git merge` needs; null when git cannot tell. */
async function upstreamTracked(cwd: string): Promise<boolean | null> {
  const tracked = await gitRun(cwd, ['rev-parse', '--verify', '-q', '@{u}']);
  return tracked === null ? null : tracked.code === 0;
}

/** The output of a git query; null on an error, a timeout or an overrun. */
async function gitQuery(directory: string, args: readonly string[]): Promise<string | null> {
  const result = await gitRun(directory, args);
  return result?.code === 0 ? result.stdout : null;
}

/** `git --list-cmds` answers by PATH, granted roots and WSL distro, which pick the git and the programs it finds. */
const commandListings = new Map<string, Promise<GitResult | null>>();

/**
 * The names git lists for `categories` (`builtins,main`) from `directory`; an empty set when this git has no such
 * listing, and null when it could not tell.
 */
async function gitCommandListing(directory: string, categories: string): Promise<ReadonlySet<string> | null> {
  const result = await cachedGit(directory, categories, [`--list-cmds=${categories}`]);
  if (result === null) return null;
  // git exits 128 on a category it does not know.
  return new Set(result.code === 0 ? result.stdout.split(/\r?\n/).filter(Boolean) : []);
}

/** A git query answered once per PATH, granted roots and WSL distro, under `label`. */
function cachedGit(directory: string, label: string, args: readonly string[]): Promise<GitResult | null> {
  const roots = scanRoots.getStore()?.roots ?? [];
  const key = JSON.stringify([process.env.PATH ?? '', roots, wslLocation(directory)?.distro ?? '', label]);
  let listed = commandListings.get(key);
  if (listed === undefined) {
    listed = gitLaunch(directory, args).then(launch => launch && gitExec(launch));
    commandListings.set(key, listed);
    // Only a success, or git's exit 128 for a listing type it does not know, is kept; any other outcome is asked again.
    void listed.then(result => {
      const kept = result !== null && (result.code === 0 || (result.code === 128 && label === 'deprecated'));
      if (!kept && commandListings.get(key) === listed) commandListings.delete(key);
    });
  }
  return listed;
}

/** Whether the git the shell runs honors `safe.bareRepository` (2.38 and later); false when it could not tell. */
export async function gitRefusesImplicitBare(directory: string): Promise<boolean> {
  const version =
    wslLocation(directory) === null
      ? await shellGitVersion(directory)
      : await cachedGit(directory, 'version', ['--version']);
  const match = /(\d+)\.(\d+)/.exec(version?.code === 0 ? version.stdout : '');
  return match !== null && (Number(match[1]) > 2 || (Number(match[1]) === 2 && Number(match[2]) >= 38));
}

const shellGits = new Map<string, Promise<GitResult | null>>();

/**
 * `git --version` of the git the shell runs: the first on its PATH (see resolveUserPath). Null when a project folder
 * on that PATH holds a git, which the scan never starts, or none is found.
 */
async function shellGitVersion(directory: string): Promise<GitResult | null> {
  const userPath = await resolveUserPath();
  const file = await findOnPath('git', userPath);
  if (file === null || (await projectPathProgram(directory, 'git'))) return null;
  const roots = scanRoots.getStore()?.roots ?? [];
  const real = await realpath(file).catch(() => file);
  if ([file, real].some(place => roots.some(root => isWithin(root, place)))) return null;
  let listed = shellGits.get(file);
  if (listed === undefined) {
    const outside = await outsidePath(roots);
    listed = runListing(file, ['--version'], outside).then(stdout => (stdout === null ? null : { code: 0, stdout }));
    shellGits.set(file, listed);
    void listed.then(result => {
      if (result === null && shellGits.get(file) === listed) shellGits.delete(file);
    });
  }
  return listed;
}

/** Whether git lists `name` as a builtin, which runs in-process; false when the listing cannot be read. */
export async function gitListsBuiltin(directory: string, name: string): Promise<boolean> {
  return (await gitCommandListing(directory, 'builtins'))?.has(name) === true;
}

/**
 * How git takes `name` before any alias: `own` (a builtin or `git-<name>` program, which no alias overrides),
 * `deprecated` (a builtin an alias overrides), `none` (an alias, if anything); null when git could not tell.
 */
export async function gitCommandKind(directory: string, name: string): Promise<'own' | 'deprecated' | 'none' | null> {
  const own = await gitCommandListing(directory, 'builtins,main');
  if (own === null) return null;
  if (own.has(name)) {
    const deprecated = await gitCommandListing(directory, 'deprecated');
    if (deprecated === null) return null;
    return deprecated.has(name) ? 'deprecated' : 'own';
  }
  const others = await gitCommandListing(directory, 'others');
  if (others === null) return null;
  if (others.has(name)) return 'own';
  // git runs `git-<name>` from any PATH entry, including the ones gitLaunch leaves out as the project's.
  return (await projectPathProgram(directory, `git-${name}`)) ? null : 'none';
}

/** The absolute entries of a PATH within a granted root, by their lexical or real location; by PATH and roots. */
const rootedEntries = new Map<string, Promise<Set<string>>>();

/** The folders of the shell's PATH (see resolveUserPath) a project controls: relative or empty entries from `directory`, and entries in a granted root. */
export async function projectPathFolders(directory: string): Promise<string[]> {
  if (wslLocation(directory) !== null) return [];
  const windows = process.platform === 'win32';
  const separator = windows ? ';' : ':';
  const roots = scanRoots.getStore()?.roots ?? [];
  const entries = (await resolveUserPath()).split(separator).map(raw => raw.trim().replace(/^"(.*)"$/, '$1'));
  const key = JSON.stringify([entries, roots]);
  let rooted = rootedEntries.get(key);
  if (rooted === undefined) {
    rooted = (async () => {
      const realRoots = await Promise.all(roots.map(root => realpath(root).catch(() => root)));
      const granted = [...roots, ...realRoots];
      const inside = await Promise.all(
        entries
          .filter(entry => (windows ? WINDOWS_ROOTED.test(entry) : isAbsolute(entry)))
          .map(async entry => {
            const places = [entry, await realpath(entry).catch(() => entry)];
            return places.some(place => granted.some(root => isWithin(root, place))) ? entry : null;
          })
      );
      return new Set(inside.filter((entry): entry is string => entry !== null));
    })();
    rootedEntries.set(key, rooted);
  }
  const inRoots = await rooted;
  return entries
    .filter(entry => !(windows ? WINDOWS_ROOTED.test(entry) : isAbsolute(entry)) || inRoots.has(entry))
    .map(entry => ((windows ? WINDOWS_ROOTED.test(entry) : isAbsolute(entry)) ? entry : resolve(directory, entry)));
}

/** Whether `program` is in a PATH folder a project controls (see projectPathFolders), which the scan's git does not search. */
export async function projectPathProgram(directory: string, program: string): Promise<boolean> {
  const folders = await projectPathFolders(directory);
  return (
    folders.length > 0 && (await findOnPath(program, folders.join(process.platform === 'win32' ? ';' : ':'))) !== null
  );
}

/** The git dir and common dir git reads config from in `directory`, absolute; none outside a repository, null when git could not say. */
export async function gitDirectories(directory: string): Promise<string[] | null> {
  const lines = (output: string): string[] => [...new Set(output.split(/\r?\n/).filter(Boolean))];
  const absolute = await gitRun(directory, ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir']);
  if (absolute === null) return null;
  if (absolute.code === 0) return lines(absolute.stdout);
  const plain = await gitRun(directory, ['rev-parse', '--git-dir', '--git-common-dir']);
  if (plain === null) return null;
  // git exits 128 outside a repository.
  if (plain.code !== 0) return plain.code === 128 ? [] : null;
  return lines(plain.stdout).map(line => resolve(directory, line));
}

/** A setting git reads in a folder, and the config file it came from (a host path), null when not from a file. */
export interface GitConfigOrigin {
  key: string;
  value: string | null;
  file: string | null;
}

/**
 * Every setting git reads in `directory`, from every config file it reads (system, global, local, worktree and the
 * files they include), with the file each came from; the query's own command-line settings are left out. Null when
 * git could not say.
 */
export async function gitConfigOrigins(directory: string, gitDir?: string): Promise<GitConfigOrigin[] | null> {
  // A bare git dir is named outright: gitRun's own git does not discover one (`safe.bareRepository`).
  const named = gitDir === undefined ? [] : [`--git-dir=${gitArgumentPath(directory, gitDir)}`];
  const result = await gitRun(directory, [...named, 'config', '--show-scope', '--show-origin', '-z', '--list']);
  if (result?.code !== 0) return null;
  const location = wslLocation(directory);
  const fields = result.stdout.split('\0');
  const settings: GitConfigOrigin[] = [];
  // `-z` prints `scope\0origin\0key\nvalue\0` per entry, and the key alone for one set with no value.
  for (let at = 0; at + 2 < fields.length; at += 3) {
    const [scope, origin = '', entry = ''] = fields.slice(at, at + 3);
    if (scope === 'command') continue;
    const newline = entry.indexOf('\n');
    const key = newline === -1 ? entry : entry.slice(0, newline);
    const value = newline === -1 ? null : entry.slice(newline + 1);
    const path = origin.startsWith('file:') ? origin.slice('file:'.length) : null;
    const file =
      path === null ? null : location && path.startsWith('/') ? wslUncPath(location, path) : resolve(directory, path);
    settings.push({ key, value, file });
  }
  return settings;
}

/**
 * The folder git runs hooks from in `directory`, as a host path, from `settings` (gitConfigOrigins): the last
 * `core.hooksPath` from any config file (`~/` from the home folder, a relative one from the work tree root), else
 * `hooks` in the common git dir. Null outside a repository, when git could not say, or for a value it cannot place.
 */
export async function gitHooksFolder(
  directory: string,
  settings: readonly GitConfigOrigin[] | null
): Promise<string | null> {
  if (settings === null) return null;
  const location = wslLocation(directory);
  // Linux git answers with Linux paths.
  const host = (path: string): string => (location && path.startsWith('/') ? wslUncPath(location, path) : path);
  const configured = settings.filter(({ key }) => key.toLowerCase() === 'core.hookspath').at(-1)?.value;
  const directories = await gitDirectories(directory);
  const commonDir = directories?.at(-1);
  if (commonDir === undefined) return null;
  if (configured === undefined) return join(host(commonDir), 'hooks');
  if (!configured) return null;
  if (configured === '~' || configured.startsWith('~/')) {
    return location ? null : join(homedir(), configured.slice(1));
  }
  if (isAbsolute(configured) || (location && configured.startsWith('/'))) return host(configured);
  const top = await gitRun(directory, ['rev-parse', '--show-toplevel']);
  if (top === null) return null;
  // A bare repository has no work tree; its hooks run from the git dir.
  const from = top.code === 0 ? top.stdout.split(/\r?\n/)[0] : directories?.[0];
  return from ? join(host(from), configured) : null;
}

/** Whether `program` is in one of `entries`, folders a script put on PATH, as host paths. */
export async function pathHolds(entries: readonly string[], program: string): Promise<boolean> {
  return (
    entries.length > 0 && (await findOnPath(program, entries.join(process.platform === 'win32' ? ';' : ':'))) !== null
  );
}

/** The aliases git reads in a folder, by lowercased name, and whether help.autocorrect may run a command it guesses. */
export interface GitAliases {
  /** Null for an alias set with no value, which git refuses. */
  aliases: ReadonlyMap<string, string | null>;
  autocorrect: boolean;
  /** The files config includes name, as host paths; null when they cannot be placed (a WSL folder). */
  includes: readonly string[] | null;
}

/** help.autocorrect values under which git only names the command it guesses. */
const SHOWS_GUESS = /^(0|false|off|no|show|never)$/i;

/**
 * What git reads of aliases and includes in `directory`; with `user`, the global config and its init.templateDir one
 * (a relative one taken from `from`, where git runs) for a repository not yet made. Null when git could not tell.
 */
export async function gitAliases(directory: string, user = false, from = directory): Promise<GitAliases | null> {
  const keys = String.raw`^alias\.|^help\.autocorrect$|^include\.path$|^includeif\..*\.path$|^init\.templatedir$`;
  const lists = await Promise.all(
    (user
      ? [
          ['--system', '--includes'],
          ['--global', '--includes'],
        ]
      : [[]]
    ).map(scope => gitRun(directory, ['config', ...scope, '-z', '--show-origin', '--get-regexp', keys]))
  );
  let stdout = '';
  for (const listed of lists) {
    // git config exits 1, printing nothing, when no key matches.
    if (listed === null || (listed.code !== 0 && (listed.code !== 1 || listed.stdout !== ''))) return null;
    stdout += listed.stdout;
  }
  const aliases = new Map<string, string | null>();
  let autocorrect = false;
  let templateDir = null as string | null;
  const included: { origin: string; path: string }[] = [];
  let relativeInclude = false;
  let templateFile = '';
  const absorb = (text: string, fromTemplate = false): void => {
    // `-z --show-origin` prints `origin\0key\nvalue\0` per entry.
    const fields = text.split('\0');
    for (let at = 0; at + 1 < fields.length; at += 2) {
      const origin = fields[at] as string;
      const entry = fields[at + 1] as string;
      const newline = entry.indexOf('\n');
      const key = (newline === -1 ? entry : entry.slice(0, newline)).toLowerCase();
      const value = newline === -1 ? null : entry.slice(newline + 1);
      if (key === 'help.autocorrect') autocorrect = value === null || !SHOWS_GUESS.test(value.trim());
      else if (key === 'init.templatedir') templateDir = value || null;
      else if (key.startsWith('alias.')) aliases.set(key.slice('alias.'.length), value);
      else if (value) {
        if (fromTemplate && origin === `file:${templateFile}` && !isAbsolute(value) && !/^~(\/|$)/.test(value)) {
          relativeInclude = true;
        }
        included.push({ origin, path: value });
      }
    }
  };
  absorb(stdout);
  if (user && templateDir !== null) {
    // git copies the template's config into the repository it makes, where its aliases apply.
    const home = templateDir === '~' || templateDir.startsWith('~/');
    if (templateDir.startsWith('~') && !home) return null;
    const file = join(home ? join(homedir(), templateDir.slice(1)) : resolve(from, templateDir), 'config');
    templateFile = file;
    // git only warns about a config file it cannot read, so readability is checked here.
    const present = await access(file, constants.R_OK).then(
      () => true,
      (error: NodeJS.ErrnoException) => (error.code === 'ENOENT' || error.code === 'ENOTDIR' ? false : null)
    );
    if (present === null) return null;
    if (present) {
      const listed = await gitRun(directory, [
        'config',
        '--file',
        file,
        '--includes',
        '-z',
        '--show-origin',
        '--get-regexp',
        keys,
      ]);
      if (listed === null || (listed.code !== 0 && (listed.code !== 1 || listed.stdout !== ''))) return null;
      // git resolves a relative include from the new `.git`, which this read cannot place.
      relativeInclude = false;
      absorb(listed.stdout, true);
      if (relativeInclude) return null;
    }
  }
  return { aliases, autocorrect, includes: await includeTargets(directory, included) };
}

/**
 * Where includes read in `directory` point: a relative path is taken from the folder of the file that names it, which
 * git reports from the top of the work tree it moved to.
 */
async function includeTargets(
  directory: string,
  included: readonly { origin: string; path: string }[]
): Promise<string[] | null> {
  if (included.length === 0) return [];
  if (wslLocation(directory)) return null;
  const top = included.some(({ origin }) => !isAbsolute(origin.replace(/^file:/, '')))
    ? ((await gitToplevel(directory)) ?? directory)
    : directory;
  const targets: string[] = [];
  for (const { origin, path } of included) {
    if (!origin.startsWith('file:')) return null;
    const from = dirname(resolve(top, origin.slice('file:'.length)));
    targets.push(path === '~' || path.startsWith('~/') ? join(homedir(), path.slice(1)) : resolve(from, path));
  }
  return targets;
}

/** An alias value split into words as git splits it (split_cmdline); null for an unclosed quote or a trailing backslash. */
export function splitGitAlias(value: string): string[] | null {
  const words: string[] = [];
  let word = '';
  let quote = '';
  for (let at = 0; at < value.length; at++) {
    let char = value[at] as string;
    if (quote === '' && /[ \t\n\v\f\r]/.test(char)) {
      words.push(word);
      word = '';
      while (at + 1 < value.length && /[ \t\n\v\f\r]/.test(value[at + 1] as string)) at++;
    } else if (quote === '' && (char === "'" || char === '"')) {
      quote = char;
    } else if (char === quote) {
      quote = '';
    } else {
      if (char === '\\' && quote !== "'") {
        if (++at >= value.length) return null;
        char = value[at] as string;
      }
      word += char;
    }
  }
  if (quote !== '') return null;
  words.push(word);
  return words;
}

/**
 * The URLs git fetches from for `remote` in `directory`, or with `push` pushes to, its URL rewrites applied; `none`
 * when no remote has that name, null when git could not tell.
 */
export async function gitRemoteUrls(
  directory: string,
  remote: string,
  push: boolean
): Promise<string[] | 'none' | null> {
  const result = await gitRun(directory, ['remote', 'get-url', ...(push ? ['--push'] : []), '--all', remote]);
  if (result === null) return null;
  // git exits 2 for a name no remote has.
  if (result.code === 2) return 'none';
  return result.code === 0 ? result.stdout.split(/\r?\n/).filter(Boolean) : null;
}

export interface GitRemoteSettings {
  remotes: string[];
  /** Remotes with a `remote.<name>.vcs`, for which git runs a git-remote-<vcs> program. */
  helpers: string[];
  /** `url.<base>.insteadOf` and `pushInsteadOf`: a URL that starts with `prefix` starts with `base` instead. */
  rewrites: { base: string; prefix: string; push: boolean }[];
  /** No repository is there, so git reads `remotes` (those given a URL) from the user and system config alone. */
  outside: boolean;
  /** `remotes.<group>`: the remote names or addresses each group stands for, the group named in lower case. */
  groups: { name: string; members: string[] }[];
  /**
   * Every remote name or address git may contact when a call names none or names a group: group members,
   * `branch.<name>.remote` and `pushRemote`, and `remote.pushDefault`.
   */
  defaults: string[];
}

/** The remotes configured in `directory` and the settings that change how git reaches one; null when git could not tell. */
export async function gitRemoteSettings(directory: string): Promise<GitRemoteSettings | null> {
  const [names, settings] = await Promise.all([
    gitRun(directory, ['remote']),
    gitRun(directory, [
      'config',
      '-z',
      '--get-regexp',
      String.raw`^(remote\..*\.(vcs|url|pushurl)|url\..*\.(push)?insteadof|remotes\..*|branch\..*\.(push)?remote|remote\.pushdefault)$`,
    ]),
  ]);
  if (names === null || settings === null) return null;
  // git config exits 1, printing nothing, when no key matches.
  if (settings.code !== 0 && (settings.code !== 1 || settings.stdout !== '')) return null;
  const configured = new Set<string>();
  const helpers: string[] = [];
  const rewrites: GitRemoteSettings['rewrites'] = [];
  const groups: GitRemoteSettings['groups'] = [];
  const defaults: string[] = [];
  // `-z` prints `key\nvalue\0` per entry, and the key alone for one set with no value.
  for (const entry of settings.stdout.split('\0').filter(Boolean)) {
    const newline = entry.indexOf('\n');
    const key = newline === -1 ? entry : entry.slice(0, newline);
    const middle = key.slice(key.indexOf('.') + 1, key.lastIndexOf('.'));
    if (key === 'remote.pushdefault' || /^branch\..*\.(push)?remote$/.test(key) || key.startsWith('remotes.')) {
      if (newline === -1) return null;
      const members = entry
        .slice(newline + 1)
        .split(/\s+/)
        .filter(Boolean);
      if (key.startsWith('remotes.')) groups.push({ name: key.slice('remotes.'.length), members });
      defaults.push(...members);
    } else if (key.startsWith('remote.')) {
      if (key.endsWith('.vcs')) helpers.push(middle);
      else configured.add(middle);
    } else if (newline !== -1) {
      rewrites.push({ base: middle, prefix: entry.slice(newline + 1), push: key.endsWith('.pushinsteadof') });
    }
  }
  if (names.code === 0) {
    return {
      remotes: names.stdout.split(/\r?\n/).filter(Boolean),
      helpers,
      rewrites,
      outside: false,
      groups,
      defaults,
    };
  }
  const repository = await gitRun(directory, ['rev-parse', '--git-dir']);
  if (repository === null || repository.code === 0) return null;
  return { remotes: [...configured], helpers, rewrites, outside: true, groups, defaults };
}

/** The settings in the config file at `path`, its includes not followed; none when it is absent, null when unread. */
export async function gitConfigFile(path: string): Promise<{ key: string; value: string | null }[] | null> {
  const info = await stat(path).catch((error: NodeJS.ErrnoException) =>
    error.code === 'ENOENT' || error.code === 'ENOTDIR' ? undefined : null
  );
  if (info === undefined) return [];
  if (info === null || !info.isFile()) return null;
  const result = await gitRun(dirname(path), ['config', '--file', basename(path), '-z', '--list']);
  if (result?.code !== 0) return null;
  // `-z` prints `key\nvalue\0` per entry, and the key alone for one set with no value.
  return result.stdout
    .split('\0')
    .filter(Boolean)
    .map(entry => {
      const newline = entry.indexOf('\n');
      return newline === -1
        ? { key: entry, value: null }
        : { key: entry.slice(0, newline), value: entry.slice(newline + 1) };
    });
}

const SIGNING_BOOLEANS =
  '^(commit\\.gpgsign|tag\\.gpgsign|tag\\.forcesignannotated|merge\\.verifysignatures|log\\.showsignature)$';

/** How a git call that may sign or verify runs, as its words and the script describe it. */
export interface GitSigningCall {
  /** The `--git-dir` and `--work-tree` values, as written. */
  gitDir: string | null;
  workTree: string | null;
  /** The call's `-c` and `--config-env` words, in order. */
  settings: readonly string[];
  /** The script's own HOME, XDG_CONFIG_HOME and GIT_CONFIG_{NOSYSTEM,GLOBAL,SYSTEM}. */
  env: Readonly<Record<string, string>>;
}

/**
 * The signing and verifying settings git run in `directory` as `call` describes reads, as it resolves includes,
 * precedence and the call's own settings; null when git fails, times out or prints what is not read.
 */
export async function gitSigningConfig(directory: string, call: GitSigningCall): Promise<ConfigEntry[] | null> {
  const query = await signingQuery(directory, call);
  if (query === null) return null;
  const { globals, environment } = query;
  const [booleans, push] = await Promise.all([
    gitRun(directory, [...globals, 'config', '--get-regexp', '--type=bool', SIGNING_BOOLEANS], environment),
    gitRun(directory, [...globals, 'config', '--get-regexp', '^push\\.gpgsign$'], environment),
  ]);
  const flags = entries(booleans, /^(\S+) (true|false)$/);
  // push.gpgSign is also `if-asked`, so any value but a false spelling counts.
  const pushed = entries(push, /^(push\.gpgsign)(?: (.*))?$/);
  return flags === null || pushed === null ? null : [...flags, ...pushed];
}

/** The `format.pretty` and `pretty.<alias>` settings git run in `directory` as `call` describes reads; null as for gitSigningConfig. */
export async function gitPrettyConfig(directory: string, call: GitSigningCall): Promise<ConfigEntry[] | null> {
  const query = await signingQuery(directory, call);
  if (query === null) return null;
  const result = await gitRun(
    directory,
    [...query.globals, 'config', '-z', '--get-regexp', '^(format\\.pretty|pretty\\..+)$'],
    query.environment
  );
  if (isNoMatch(result)) return [];
  if (result?.code !== 0) return null;
  // `-z` prints `key\nvalue\0` per entry, and the key alone for one set with no value.
  return result.stdout
    .split('\0')
    .filter(Boolean)
    .map(entry => {
      const newline = entry.indexOf('\n');
      return newline === -1
        ? { key: entry, value: null }
        : { key: entry.slice(0, newline), value: entry.slice(newline + 1) };
    });
}

/** Whether the config git run in `directory` as `call` describes reads names an includeIf on a branch; null when git could not say. */
export async function gitOnBranchIncludes(directory: string, call: GitSigningCall): Promise<'none' | 'some' | null> {
  const query = await signingQuery(directory, call);
  if (query === null) return null;
  const result = await gitRun(
    directory,
    [...query.globals, 'config', '--name-only', '--get-regexp', '^includeif\\.onbranch:'],
    query.environment
  );
  if (isNoMatch(result)) return 'none';
  return result?.code === 0 ? 'some' : null;
}

/**
 * Where to ask what git reads in a repository made at `directory` (or the nearest folder above it that exists) by
 * `git init` or `git clone`: a folder outside every repository, and `call` for it, as long as no includeIf,
 * init.templateDir or template config file could give the new repository config of its own. Null when git cannot say.
 */
export async function gitFreshLocation(
  directory: string,
  call: GitSigningCall
): Promise<{ folder: string; call: GitSigningCall } | null> {
  if (sep !== '/' || process.platform === 'win32' || wslLocation(directory) !== null) return null;
  if (call.gitDir !== null || call.workTree !== null) return null;
  if (process.env.GIT_TEMPLATE_DIR !== undefined || process.env.GIT_EXEC_PATH !== undefined) return null;
  let near = resolve(directory);
  for (;;) {
    const info = await stat(near).catch(() => null);
    if (info?.isDirectory()) break;
    if (info !== null || dirname(near) === near) return null;
    near = dirname(near);
  }
  let folder = await realpath(near).catch(() => null);
  // A folder holding a .git is a repository whatever the ceiling, so go up to one that holds none.
  while (folder !== null) {
    const dotGit = await lstat(join(folder, '.git')).then(
      () => true,
      (error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? false : null)
    );
    if (dotGit === null) return null;
    if (!dotGit) break;
    folder = dirname(folder) === folder ? null : dirname(folder);
  }
  if (folder === null) return null;
  const fresh: GitSigningCall = {
    gitDir: null,
    workTree: null,
    settings: call.settings,
    env: { ...call.env, GIT_CEILING_DIRECTORIES: dirname(folder) },
  };
  const query = await signingQuery(folder, fresh);
  if (query === null) return null;
  const [named, exec] = await Promise.all([
    gitRun(
      folder,
      [...query.globals, 'config', '--name-only', '--get-regexp', '^(includeif\\..*|init\\.templatedir)$'],
      query.environment
    ),
    gitRun(folder, ['--exec-path']),
  ]);
  if (!isNoMatch(named) || exec?.code !== 0) return null;
  const executables = exec.stdout.trim();
  if (!isAbsolute(executables)) return null;
  // The default template folder sits beside the executables folder, under share/git-core/templates.
  const templates = resolve(executables, '..', '..', 'share', 'git-core', 'templates');
  const holds = await stat(templates).then(
    info =>
      info.isDirectory()
        ? lstat(join(templates, 'config')).then(
            () => true,
            (error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? false : null)
          )
        : null,
    () => null
  );
  return holds === false ? { folder, call: fresh } : null;
}

/** How a signing query runs in `directory`; null when it is not a folder that exists, where git would read no repository. */
async function signingQuery(
  directory: string,
  call: GitSigningCall
): Promise<{ globals: string[]; environment: GitEnvironment } | null> {
  const found = await stat(directory).then(
    info => info.isDirectory(),
    () => false
  );
  if (!found) return null;
  // git config succeeds outside a repository, so a --git-dir or --work-tree not made yet is checked here.
  for (const given of [call.gitDir, call.workTree]) {
    if (
      given !== null &&
      !(await stat(resolve(directory, given)).then(
        () => true,
        () => false
      ))
    )
      return null;
  }
  const placed = placeConfigEnv(call);
  if (placed === null) return null;
  const globals = [
    ...(call.gitDir !== null ? [`--git-dir=${call.gitDir}`] : []),
    ...(call.workTree !== null ? [`--work-tree=${call.workTree}`] : []),
    ...placed.settings,
  ];
  return { globals, environment: { set: placed.env, keepConfigFiles: true } };
}

/**
 * `call`'s settings and env with each variable a `--config-env` names moved to a CONFIG_ENV_PREFIX name, so the
 * script picks values but never which variables the query's git starts with. Null when a name or variable cannot be placed.
 */
function placeConfigEnv(call: GitSigningCall): { settings: string[]; env: Record<string, string> } | null {
  const env: Record<string, string> = {};
  const moved = new Set<string>();
  const settings: string[] = [];
  for (let at = 0; at < call.settings.length; at++) {
    const word = call.settings[at] as string;
    const separate = word === '--config-env';
    if (!separate && !word.startsWith('--config-env=')) {
      settings.push(word);
      continue;
    }
    const spec = separate ? call.settings[++at] : word.slice('--config-env='.length);
    // git takes the variable name from after the last `=`.
    const split = spec?.lastIndexOf('=') ?? -1;
    if (spec === undefined || split <= 0) return null;
    const name = spec.slice(split + 1);
    const value = Object.hasOwn(call.env, name) ? call.env[name] : undefined;
    if (!/^[A-Za-z_]\w*$/.test(name) || value === undefined) return null;
    const placed = `${CONFIG_ENV_PREFIX}${Object.keys(env).length}`;
    moved.add(name);
    env[placed] = value;
    settings.push('--config-env', `${spec.slice(0, split)}=${placed}`);
  }
  for (const [name, value] of Object.entries(call.env)) {
    if (moved.has(name)) continue;
    if (!QUERY_ENVIRONMENT.test(name) || name.startsWith(CONFIG_ENV_PREFIX)) return null;
    env[name] = value;
  }
  return { settings, env };
}

/** git exits 1, printing nothing, when no key matches; a warning on stderr means a file it could not read. */
const isNoMatch = (result: GitResult | null): boolean => result?.code === 1 && result.stdout === '' && !result.stderr;

function entries(result: GitResult | null, pattern: RegExp): ConfigEntry[] | null {
  if (isNoMatch(result)) return [];
  if (result?.code !== 0) return null;
  const read: ConfigEntry[] = [];
  for (const line of result.stdout.split(/\r?\n/).filter(Boolean)) {
    const match = pattern.exec(line);
    if (!match) return null;
    read.push({ key: match[1] as string, value: match[2] ?? null });
  }
  return read;
}

/** What `git rev-parse --show-toplevel` prints in `directory` (a Linux path in a WSL folder), or null when git fails. */
export async function gitToplevel(directory: string): Promise<string | null> {
  const printed = (await gitQuery(directory, ['rev-parse', '--show-toplevel']))?.replace(/\r?\n$/, '');
  return printed || null;
}

/** A git option grammar: short flags, short options with a value, long flags, long options with a value. */
interface GitGrammar {
  letters?: string;
  valued?: string;
  flags?: readonly string[];
  long?: readonly string[];
}

interface GitArgs {
  positionals: string[];
  /** Options given, by long name or letter, with their values; the last value of a repeated one. */
  given: Map<string, string | true>;
  /** Every value of a valued option, in order, by long name or letter. */
  values: [string, string][];
  /** Every flag, in order, by long name or letter, so `-ff` holds `f` twice. */
  flags: string[];
  /** Words after `--`. */
  paths: string[];
  /** An option outside the grammar, which the scan cannot read. */
  unknown: boolean;
}

/** Reads `args` as git's parse-options does, taking a long option's unique abbreviation for it. */
function gitArgs(args: readonly string[], grammar: GitGrammar): GitArgs {
  const read: GitArgs = { positionals: [], given: new Map(), values: [], flags: [], paths: [], unknown: false };
  const names = [...(grammar.flags ?? []), ...(grammar.long ?? [])];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index] as string;
    if (arg === '--') {
      read.paths = args.slice(index + 1);
      break;
    }
    if (arg.startsWith('--')) {
      const [given = '', value] = arg.slice(2).split(/=(.*)/s);
      const abbreviated = names.filter(name => name.startsWith(given));
      const name = names.includes(given) ? given : abbreviated.length === 1 ? abbreviated[0] : undefined;
      if (given === '' || name === undefined) {
        read.unknown = true;
        continue;
      }
      const taken = value ?? ((grammar.long ?? []).includes(name) ? (args[++index] ?? '') : true);
      read.given.set(name, taken);
      if (typeof taken === 'string') read.values.push([name, taken]);
      else read.flags.push(name);
    } else if (arg.length > 1 && arg.startsWith('-')) {
      for (let at = 1; at < arg.length; at++) {
        const letter = arg[at] as string;
        if ((grammar.valued ?? '').includes(letter)) {
          const taken = arg.slice(at + 1) || (args[++index] ?? '');
          read.given.set(letter, taken);
          read.values.push([letter, taken]);
          break;
        }
        if (!(grammar.letters ?? '').includes(letter)) read.unknown = true;
        read.given.set(letter, true);
        read.flags.push(letter);
      }
    } else {
      read.positionals.push(arg);
    }
  }
  return read;
}

const has = (read: GitArgs, ...names: string[]): boolean => names.some(name => read.given.has(name));

/** The step a merge, rebase, cherry-pick or revert in progress takes instead of starting one. */
type SequencerStep = 'continue' | 'skip' | 'abort' | 'quit';
const SEQUENCER_STEPS: readonly SequencerStep[] = ['continue', 'skip', 'abort', 'quit'];
const SEQUENCED = new Set(['merge', 'rebase', 'cherry-pick', 'revert']);

/** The options of the git subcommands that write the work tree from a commit; any other option leaves the command unread. */
const TREE_GRAMMARS: Readonly<Record<string, GitGrammar>> = {
  checkout: {
    letters: 'qfmtl',
    valued: 'bB',
    flags: [
      'quiet',
      'force',
      'merge',
      'detach',
      'track',
      'no-track',
      'guess',
      'no-guess',
      'progress',
      'no-progress',
      'ignore-other-worktrees',
      'overwrite-ignore',
      'no-overwrite-ignore',
    ],
    long: ['conflict'],
  },
  switch: {
    letters: 'qfmtd',
    valued: 'cC',
    flags: [
      'quiet',
      'force',
      'discard-changes',
      'merge',
      'detach',
      'track',
      'no-track',
      'guess',
      'no-guess',
      'progress',
      'no-progress',
      'ignore-other-worktrees',
    ],
    long: ['create', 'force-create', 'conflict'],
  },
  merge: {
    letters: 'qvn',
    valued: 'mFsX',
    flags: [
      'commit',
      'no-commit',
      'no-edit',
      'ff',
      'no-ff',
      'ff-only',
      'squash',
      'no-squash',
      'stat',
      'no-stat',
      'log',
      'no-log',
      'quiet',
      'verbose',
      'progress',
      'no-progress',
      'signoff',
      'no-signoff',
      'verify',
      'no-verify',
      'allow-unrelated-histories',
      'autostash',
      'no-autostash',
      'overwrite-ignore',
      'rerere-autoupdate',
      'no-rerere-autoupdate',
      'continue',
      'abort',
      'quit',
    ],
    long: ['message', 'file', 'strategy', 'strategy-option', 'cleanup', 'into-name'],
  },
  'cherry-pick': {
    letters: 'nxs',
    valued: 'mX',
    flags: [
      'no-commit',
      'signoff',
      'ff',
      'allow-empty',
      'allow-empty-message',
      'keep-redundant-commits',
      'rerere-autoupdate',
      'no-rerere-autoupdate',
      ...SEQUENCER_STEPS,
    ],
    long: ['mainline', 'strategy', 'strategy-option', 'cleanup', 'empty'],
  },
  revert: {
    letters: 'ns',
    valued: 'mX',
    flags: ['no-commit', 'signoff', 'reference', 'rerere-autoupdate', 'no-rerere-autoupdate', ...SEQUENCER_STEPS],
    long: ['mainline', 'strategy', 'strategy-option', 'cleanup'],
  },
  reset: {
    letters: 'qN',
    flags: ['quiet', 'soft', 'mixed', 'hard', 'merge', 'keep', 'intent-to-add', 'refresh', 'no-refresh'],
  },
  'read-tree': {
    letters: 'muinv',
    flags: ['reset', 'trivial', 'aggressive', 'empty', 'no-sparse-checkout', 'quiet'],
    long: ['exclude-per-directory'],
  },
  'checkout-index': {
    letters: 'afnquz',
    flags: ['all', 'force', 'no-create', 'quiet', 'index', 'temp'],
    long: ['stage'],
  },
  clone: {
    letters: 'qvlns',
    valued: 'bo',
    flags: [
      'quiet',
      'verbose',
      'progress',
      'no-progress',
      'local',
      'no-local',
      'no-hardlinks',
      'shared',
      'no-checkout',
      'bare',
      'mirror',
      'single-branch',
      'no-single-branch',
      'tags',
      'no-tags',
      'reject-shallow',
      'no-reject-shallow',
      'dissociate',
    ],
    long: ['branch', 'origin', 'depth', 'shallow-since', 'shallow-exclude', 'filter', 'reference'],
  },
  rebase: {
    letters: 'qvfn',
    valued: 'sX',
    flags: [
      'quiet',
      'verbose',
      'autostash',
      'no-autostash',
      'fork-point',
      'no-fork-point',
      'force-rebase',
      'no-ff',
      'stat',
      'no-stat',
      'verify',
      'no-verify',
      'signoff',
      'keep-empty',
      'no-keep-empty',
      'reapply-cherry-picks',
      'no-reapply-cherry-picks',
      'update-refs',
      'no-update-refs',
      'rebase-merges',
      'no-rebase-merges',
      ...SEQUENCER_STEPS,
    ],
    long: ['onto', 'strategy', 'strategy-option', 'empty', 'whitespace'],
  },
  stash: {
    letters: 'kuaqS',
    valued: 'm',
    flags: ['keep-index', 'no-keep-index', 'include-untracked', 'all', 'quiet', 'staged', 'index'],
    long: ['message'],
  },
  am: {
    letters: '3skcqu',
    valued: 'pC',
    flags: [
      'signoff',
      'keep',
      'keep-non-patch',
      'keep-cr',
      'no-keep-cr',
      'scissors',
      'no-scissors',
      'quiet',
      'utf8',
      'no-utf8',
      '3way',
      'no-3way',
      'committer-date-is-author-date',
      'ignore-date',
      'ignore-space-change',
      'ignore-whitespace',
      'reject',
    ],
    long: ['whitespace', 'exclude', 'include', 'patch-format', 'quoted-cr', 'empty'],
  },
  clean: { letters: 'dfxXnq', valued: 'e', flags: ['force', 'dry-run', 'quiet'], long: ['exclude'] },
  rm: { letters: 'nqrf', flags: ['dry-run', 'quiet', 'cached', 'ignore-unmatch', 'sparse', 'force'] },
  mv: { letters: 'vnfk', flags: ['verbose', 'dry-run', 'force', 'sparse'] },
};

/** A revision the scan hands to git as one: no option, expansion or space can hide in it. */
const REVISION = /^[\w./@{}^~:+-]+$/;

/** Work-tree contents staged into the index earlier in a script, which a later `git checkout-index` writes out. */
export interface GitScript {
  staged: string[];
  /** Something earlier set the index to what the scan cannot name (`git update-index`). */
  unknownIndex: boolean;
  /** Something earlier may have moved HEAD, a ref, an upstream or config, so a later target is not what git reads now. */
  refsMoved?: boolean;
}

/** git subcommands that leave HEAD, every ref and config as they are. */
const KEEPS_REFS = new Set([
  'add',
  'annotate',
  'apply',
  'archive',
  'blame',
  'cat-file',
  'check-attr',
  'check-ignore',
  'checkout-index',
  'cherry',
  'clean',
  'count-objects',
  'describe',
  'diff',
  'diff-files',
  'diff-index',
  'diff-tree',
  'format-patch',
  'fsck',
  'gc',
  'grep',
  'hash-object',
  'help',
  'log',
  'ls-files',
  'ls-remote',
  'ls-tree',
  'merge-base',
  'mv',
  'name-rev',
  'range-diff',
  'read-tree',
  'restore',
  'rev-list',
  'rev-parse',
  'rm',
  'shortlog',
  'show',
  'show-branch',
  'show-ref',
  'sparse-checkout',
  'status',
  'update-index',
  'var',
  'version',
  'whatchanged',
  'write-tree',
]);

const LISTS_REFS =
  /^(-[arvln\d]+|--(list|all|remotes|verbose|show-current|no-color|no-column|ignore-case)|--(color|column|sort|merged|no-merged|contains|no-contains|points-at|format)=.*)$/;

/** Whether a git call may move HEAD, a ref, an upstream or config; `restores` when it only rewrites paths. */
function movesRefs(sub: string, args: readonly string[], restores: boolean): boolean {
  if (KEEPS_REFS.has(sub)) return false;
  const [first] = args;
  switch (sub) {
    case 'checkout':
    case 'switch':
      return !restores;
    case 'branch':
    case 'tag':
      return !args.every(arg => LISTS_REFS.test(arg));
    case 'stash':
      return first !== 'list' && first !== 'show';
    case 'config':
      return !args.some(arg => /^(--get(-all|-regexp|-urlmatch|-color|colorbool)?|--list|-l|get|list)$/.test(arg));
    case 'remote':
      return !(first === undefined || ['-v', '--verbose', 'show', 'get-url'].includes(first));
    case 'reflog':
      return !(first === undefined || first === 'show');
    case 'worktree':
      return first !== 'list';
    case 'fetch':
      return !args.includes('--dry-run');
    default:
      return true;
  }
}

/** What a git call that writes the work tree writes: `.claude` files and symlinks; unread when the scan cannot tell. */
interface TreeWrite {
  files: string[];
  /** Folders removed whole, with whatever is in them. */
  trees?: string[];
  links: boolean;
  unread: boolean;
}

const UNREAD_TREE: TreeWrite = { files: [], links: false, unread: true };
const NO_TREE: TreeWrite = { files: [], links: false, unread: false };

/**
 * Whether a path git prints from the top of a work tree is under a `.claude` folder, in any case, or is another
 * project place Claude loads or runs next time (`.mcp.json`, `.bike4mind/commands`).
 */
const inSettings = (path: string): boolean =>
  path.toLowerCase().split('/').includes('.claude') || isProjectLoadedPath(path);

/** Whether git in `directory` checks text out with CRLF and compares it as LF (`core.autocrlf` true or input). */
async function convertsCrlf(directory: string): Promise<boolean> {
  const value = await gitQuery(directory, ['config', '--get', 'core.autocrlf']);
  return value !== null && ['true', 'yes', 'on', '1', 'input'].includes(value.trim().toLowerCase());
}

/** Index entries the scan compares with the work tree itself before it reads the change as unknown. */
const COMPARED_ENTRIES = 256;

/**
 * Whether the file at `path` holds what the index records for it, by git's own blob hash of its raw bytes, or, when
 * `crlf` (`core.autocrlf` is true or input), of them with CRLF read as LF, as git itself compares them.
 */
async function sameAsIndex(path: string, mode: string, id: string, crlf: boolean): Promise<boolean> {
  const info = await lstat(path).catch(() => null);
  let content: Buffer | null = null;
  if (mode === '120000' && info?.isSymbolicLink()) {
    content = await readlink(path, { encoding: 'buffer' }).catch(() => null);
  } else if (mode !== '120000' && info?.isFile() && info.size <= MAX_PATCH_BYTES) {
    content = await readFile(path).catch(() => null);
  }
  if (content === null) return false;
  const blobId = (bytes: Buffer): string =>
    createHash(id.length === 64 ? 'sha256' : 'sha1')
      .update(`blob ${bytes.length}\0`)
      .update(bytes)
      .digest('hex');
  if (blobId(content) === id) return true;
  if (!crlf || mode === '120000' || !content.includes('\r\n')) return false;
  return blobId(Buffer.from(content.toString('latin1').replace(/\r\n/g, '\n'), 'latin1')) === id;
}

/**
 * The `.claude` files and links of the index (under `within`) whose work-tree copy differs from it, compared here
 * so git hashes no work-tree file; null when git fails or there are too many to compare.
 */
async function locallyChanged(
  top: string,
  within: readonly string[],
  from: string
): Promise<{ mode: string; path: string }[] | null> {
  const listed = await gitQuery(from, ['ls-files', '-s', '-z', '--full-name', '--', ...within]);
  if (listed === null) return null;
  const crlf = await convertsCrlf(from);
  const location = wslLocation(from);
  const changed: { mode: string; path: string }[] = [];
  let compared = 0;
  for (const entry of listed.split('\0')) {
    if (entry === '') continue;
    const [, mode, id, path] = /^(\d+) ([0-9a-f]+) \d\t(.*)$/s.exec(entry) ?? [];
    if (mode === undefined || id === undefined || path === undefined) return null;
    if (mode !== '120000' && !inSettings(path)) continue;
    if (++compared > COMPARED_ENTRIES) return null;
    const file = location ? wslUncPath(location, `${top}/${path}`) : `${top}/${path}`;
    if (!(await sameAsIndex(file, mode, id, crlf))) changed.push({ mode, path });
  }
  return changed;
}

/**
 * What changes in the work tree at `top` when it is made to match each target (null for the index): the `.claude`
 * files and the symlinks among the paths where the target differs from the index, and, when the command
 * `overwrites` local changes or a target is the index, those where the work tree differs from the index.
 */
async function treeDiff(
  top: string,
  targets: readonly (string | null)[],
  within: readonly string[] = [],
  from = top,
  overwrites = false
): Promise<TreeWrite> {
  const files = new Set<string>();
  let links = false;
  const note = (mode: string, path: string): void => {
    const symlink = mode === '120000';
    if (!symlink && !inSettings(path)) return;
    links ||= symlink;
    files.add(`${top}/${path}`);
  };
  for (const target of targets) {
    if (target === null) continue;
    if (!REVISION.test(target) || target.startsWith('-')) return UNREAD_TREE;
    // Run from `from` so pathspecs in `within` read as the command wrote them; git prints paths from the top.
    const raw = await gitQuery(from, [
      'diff-index',
      '--cached',
      '-R',
      '--raw',
      '-z',
      '--no-renames',
      '--no-ext-diff',
      '--no-textconv',
      '--ignore-submodules=none',
      target,
      '--',
      ...within,
    ]);
    if (raw === null) return UNREAD_TREE;
    const fields = raw.split('\0');
    for (let at = 0; at + 1 < fields.length; at += 2) {
      const [, mode] = /^:\d+ (\d+) /.exec(fields[at] as string) ?? [];
      if (mode === undefined) return UNREAD_TREE;
      note(mode, fields[at + 1] as string);
    }
  }
  if (overwrites || targets.includes(null)) {
    const changed = await locallyChanged(top, within, from);
    if (changed === null) return UNREAD_TREE;
    for (const { mode, path } of changed) note(mode, path);
  }
  return { files: [...files], links, unread: false };
}

/**
 * The project places (and `.claude` files) that moving this work tree's HEAD to any of `targets` would write, read
 * offline from objects already fetched. A merge writes what the target changed since the merge base. A rebase also
 * writes what differs between each target and the index or work tree, what the local commits change (it replays
 * them) and untracked place files, so all of those count. Null when git cannot tell: a target that names no commit,
 * unrelated histories, no HEAD.
 */
export async function incomingPlaceChanges(
  cwd: string,
  targets: readonly string[],
  rebase: boolean
): Promise<string[] | null> {
  const top = await gitToplevel(cwd);
  if (top === null || targets.length === 0) return null;
  const compared: string[] = [];
  const places = new Set<string>();
  for (const target of targets) {
    if (!REVISION.test(target) || target.startsWith('-')) return null;
    if ((await gitQuery(top, ['rev-parse', '--verify', '-q', `${target}^{commit}`])) === null) return null;
    const base = (await gitQuery(top, ['merge-base', 'HEAD', target]))?.trim();
    if (!base) return null;
    if (rebase) {
      compared.push(target, base);
      continue;
    }
    // A merge writes only what the target changed since the merge base; git stops by itself, before it writes, on
    // a local change it would overwrite.
    const names = await gitQuery(top, [
      'diff-tree',
      '-r',
      '--name-only',
      '-z',
      '--no-renames',
      '--ignore-submodules=none',
      base,
      target,
    ]);
    if (names === null) return null;
    for (const path of names.split('\0')) if (path !== '' && inSettings(path)) places.add(path);
  }
  if (!rebase) return [...places].sort();
  const diff = await treeDiff(top, compared, [], top, true);
  if (diff.unread) return null;
  for (const file of diff.files) {
    const path = file.slice(top.length + 1);
    if (path !== '' && inSettings(path)) places.add(path);
  }
  const untracked = await gitQuery(top, ['ls-files', '-o', '--exclude-standard', '-z']);
  if (untracked === null) return null;
  for (const path of untracked.split('\0')) if (path !== '' && inSettings(path)) places.add(path);
  return [...places].sort();
}

/**
 * Whether a plain `git pull` in `cwd` rebases, from `branch.<name>.rebase` and `pull.rebase` as git reads them here;
 * null when they cannot be read, which a caller treats as a rebase.
 */
export async function pullRebases(cwd: string): Promise<boolean | null> {
  const branch = (await gitQuery(cwd, ['symbolic-ref', '-q', '--short', 'HEAD']))?.trim();
  if (!branch) return null;
  for (const key of [`branch.${branch}.rebase`, 'pull.rebase']) {
    const read = await gitRun(cwd, ['config', '--get', key]);
    if (read === null || read.code > 1) return null;
    if (read.code === 0) return !['false', 'no', 'off', '0', ''].includes(read.stdout.trim().toLowerCase());
  }
  return false;
}

/** Whether the branch checked out in `cwd` tracks an upstream; null when git cannot tell. */
export const branchTracksUpstream = upstreamTracked;

/**
 * What checking out `target` of the repository at `repository` into the new folder `destination` writes: the
 * `.claude` files and the symlinks of its whole tree, as a fresh checkout has nothing to compare against.
 */
async function treeListing(repository: string, target: string, destination: string): Promise<TreeWrite> {
  if (!REVISION.test(target) || target.startsWith('-')) return UNREAD_TREE;
  const list = ['ls-tree', '-r', '-z', '--full-tree', target];
  // The shell's git refuses to discover a bare repository, so a bare clone source is named by --git-dir.
  const raw =
    (await gitQuery(repository, list)) ??
    (await gitQuery(repository, [`--git-dir=${gitArgumentPath(repository, repository)}`, ...list]));
  if (raw === null) return UNREAD_TREE;
  const files: string[] = [];
  let links = false;
  for (const entry of raw.split('\0')) {
    if (entry === '') continue;
    const [, mode, path] = /^(\d+) \w+ [0-9a-f]+\t(.*)$/s.exec(entry) ?? [];
    if (mode === undefined || path === undefined) return UNREAD_TREE;
    const symlink = mode === '120000';
    if (!symlink && !inSettings(path)) continue;
    links ||= symlink;
    files.push(`${destination}/${path}`);
  }
  return { files, links, unread: false };
}

/** Work-tree places, folders included, the scan lstats for a listing before it counts as one it cannot follow. */
const WORK_TREE_LOOKS = 50_000;

/**
 * The links in the work tree at `top` at or on the way to each of `paths` (given from the top), by an lstat of each
 * folder and entry, so a tracked path a link has replaced is seen; null past WORK_TREE_LOOKS or when one cannot be
 * looked at, or once `stopped`.
 */
async function workTreeLinks(top: string, paths: readonly string[], stopped: () => boolean): Promise<string[] | null> {
  const places = new Set<string>();
  for (const path of paths) {
    const parts = path.split('/');
    for (let end = 1; end <= parts.length; end++) places.add(parts.slice(0, end).join('/'));
    if (places.size > WORK_TREE_LOOKS) return null;
  }
  const ordered = [...places];
  const links: string[] = [];
  for (let at = 0; at < ordered.length; at += 256) {
    if (stopped()) return null;
    const batch = ordered.slice(at, at + 256);
    const linked = await Promise.all(
      batch.map(place =>
        lstat(`${top}/${place}`).then(
          info => info.isSymbolicLink(),
          (error: NodeJS.ErrnoException) => (error.code === 'ENOENT' || error.code === 'ENOTDIR' ? false : null)
        )
      )
    );
    for (const [index, link] of linked.entries()) {
      if (link === null) return null;
      if (link) links.push(`${top}/${batch[index]}`);
    }
  }
  return links;
}

/** One `ls-files -s -z` entry: its mode, blob id and path from the top. */
function indexEntries(listed: string): { mode: string; id: string; path: string }[] | null {
  const entries: { mode: string; id: string; path: string }[] = [];
  for (const entry of listed.split('\0')) {
    if (entry === '') continue;
    const [, mode, id, path] = /^(\d+) ([0-9a-f]+) \d\t(.*)$/s.exec(entry) ?? [];
    if (mode === undefined || id === undefined || path === undefined) return null;
    entries.push({ mode, id, path });
  }
  return entries;
}

export interface IndexListed {
  /** The settings files among the listed paths, absolute, each with whether its work-tree copy differs. */
  settings: { path: string; changed: boolean }[];
  /** Links at or on the way to a listed path in the work tree. */
  links: string[];
  /** Whether a listed path is one xargs may not pass whole (oddForXargs). */
  odd: boolean;
  /** Whether a listed path is one bash may glob (globbedInShell). */
  globbed: boolean;
}

/**
 * What a listing of git's index under `pathspecs` from `from` (`git ls-files`, `git grep`) may print, read with no
 * git command that looks at the work tree; null when git fails, the index records a link there, or there is too
 * much to look at.
 */
export async function indexListed(
  from: string,
  pathspecs: readonly string[],
  stopped: () => boolean
): Promise<IndexListed | null> {
  const top = await gitToplevel(from);
  const listed =
    top === null ? null : await gitQuery(from, ['ls-files', '-s', '-z', '--full-name', '--', ...pathspecs]);
  const entries = listed === null ? null : indexEntries(listed);
  if (top === null || entries === null || entries.some(({ mode }) => mode === '120000')) return null;
  const crlf = await convertsCrlf(from);
  const settings: IndexListed['settings'] = [];
  for (const { mode, id, path } of entries) {
    if (!isSettingsPath(path)) continue;
    if (settings.length >= COMPARED_ENTRIES) return null;
    settings.push({ path: `${top}/${path}`, changed: !(await sameAsIndex(`${top}/${path}`, mode, id, crlf)) });
  }
  const paths = entries.map(({ path }) => path);
  const links = await workTreeLinks(top, paths, stopped);
  return links === null ? null : { settings, links, odd: paths.some(oddForXargs), globbed: paths.some(globbedInShell) };
}

/** git's looks_like_pathspec: an unescaped `*`, `?` or `[`, or long pathspec magic. */
function looksLikePathspec(word: string): boolean {
  for (let at = 0; at < word.length; at++) {
    if (word[at] === '\\') at++;
    else if ('*?['.includes(word[at] as string)) return true;
  }
  return word.startsWith(':(');
}

/** Revision syntax other than `^` that git diff may read in a word: `~N`, `@{...}`, `<rev>:<path>` and `..`. */
const REVISION_SYNTAX = /[~:]|@\{|\.\./;

/**
 * Whether git reads `word`, which is not a commit, as the first path of `git diff` run at the top `top`, as its
 * verify_filename does: a glob or long magic form, or a path that exists once a leading `:/`, `:!` or `:^` is taken
 * off. A word with a colon or a glob must also name no object, which git would read as a revision (`:/message`) or
 * refuse as ambiguous; one whose pattern holds other revision syntax counts only when it exists whole.
 */
async function readsAsPath(top: string, word: string): Promise<boolean> {
  // git reads a `^` anywhere but a leading `:^` as revision syntax, and the parent shorthands (`^!`, `^@`, `^-N`)
  // as revisions even when a file has the same name.
  if (word.startsWith('-') || word.replace(/^:\^/, '').includes('^')) return false;
  // As git's check_filename, joined as written: a normalized `HEAD:./` would be the file `HEAD:.`.
  const exists = (path: string): Promise<boolean> =>
    lstat(isAbsolute(path) ? path : `${top}/${path}`).then(
      () => true,
      () => false
    );
  const pathspec = looksLikePathspec(word);
  if (pathspec || word.startsWith(':')) {
    // Only exit 1 says there is no such object; a timeout or other failure says nothing.
    if ((await gitRun(top, ['rev-parse', '--verify', '--quiet', word]))?.code !== 1) return false;
    if (REVISION_SYNTAX.test(word.replace(/^:(\([^)]*\)|[/!^]*:?)/, ''))) return exists(word);
    if (pathspec) return true;
  }
  const [, special, rest = ''] = /^(:[/!^])?(.*)$/s.exec(word) ?? [];
  if (special !== undefined && rest === '') return true;
  return exists(special === undefined ? word : rest);
}

/**
 * Pathspec magic that git matches from the path alone, so the scan's git reads it as the command's does. Not
 * `attr:`, which it would match against attributes the scan's git reads from the empty tree.
 */
const PLAIN_MAGIC = new Set(['top', 'literal', 'glob', 'icase', 'exclude']);

/**
 * `pathspecs` with each exclude left out, which can only add to what they match (with none left, git matches
 * everything); null when one has magic outside PLAIN_MAGIC.
 */
function withoutExcludes(pathspecs: readonly string[]): string[] | null {
  const kept: string[] = [];
  for (const pathspec of pathspecs) {
    let magic: string[] = [];
    if (pathspec.startsWith(':(')) {
      const end = pathspec.indexOf(')');
      const list = end === -1 ? null : pathspec.slice(2, end);
      if (list === null || list.includes('\\')) return null;
      magic = list.split(',');
      if (!magic.every(word => PLAIN_MAGIC.has(word))) return null;
    } else if (pathspec.startsWith(':')) {
      const short = /^:([/!^]*)/.exec(pathspec)?.[1] ?? '';
      magic = [...short].map(letter => (letter === '/' ? 'top' : 'exclude'));
    }
    if (!magic.includes('exclude')) kept.push(pathspec);
  }
  return kept;
}

/**
 * What `git diff --name-only [--cached] <words>` run at the top `top` compares, read as git reads the words: each a
 * revision (`A..B` its two ends, `A...B` whole) until one that is not a commit names a path, which with every later
 * word is a pathspec. Null when git would refuse them.
 */
export async function diffTargets(
  top: string,
  words: readonly string[],
  cached: boolean,
  stopped: () => boolean
): Promise<{ targets: string[]; worktree: boolean; pathspecs: string[] } | null> {
  const targets: string[] = [];
  let ends = 0;
  let at = 0;
  for (; at < words.length; at++) {
    const word = words[at] as string;
    if (word.includes('..')) {
      const range = word.includes('...') ? [word] : word.split('..').map(end => end || 'HEAD');
      if (word.split('...').length > 2 || range.length > 2) return null;
      targets.push(...range);
      ends += 2;
      if (ends > 2) return null;
      continue;
    }
    if (stopped()) return null;
    const commit =
      REVISION.test(word) &&
      !word.startsWith('-') &&
      (await gitQuery(top, ['rev-parse', '--verify', '--quiet', `${word}^{commit}`])) !== null;
    if (commit) {
      targets.push(word);
      ends++;
      if (ends > 2) return null;
      continue;
    }
    if (!(await readsAsPath(top, word))) return null;
    break;
  }
  return {
    targets: targets.length > 0 ? targets : cached ? ['HEAD'] : [],
    worktree: !cached && ends < 2,
    pathspecs: words.slice(at),
  };
}

/**
 * What `git diff --name-only` run at the top `top` may print under the pathspecs `written` (read withoutExcludes)
 * when it compares each of `targets` and, when `worktree`, the work tree: the settings files among those paths,
 * and the links at or on the way to them. Read with diff-index against the index and hashed here, so git runs no
 * filter on the work tree; null when git fails or there is too much to look at.
 */
export async function diffListed(
  top: string,
  targets: readonly string[],
  worktree: boolean,
  written: readonly string[],
  stopped: () => boolean
): Promise<{ settings: string[]; links: string[]; odd: boolean; globbed: boolean } | null> {
  const pathspecs = withoutExcludes(written);
  if (pathspecs === null) return null;
  const listed = await gitQuery(top, ['ls-files', '-s', '-z', '--full-name', '--', ...pathspecs]);
  const entries = listed === null ? null : indexEntries(listed);
  if (entries === null) return null;
  const printed = new Set<string>();
  const links = new Set<string>();
  const ends: string[] = [];
  for (const target of targets) {
    if (!target.includes('...')) {
      ends.push(target);
      continue;
    }
    // `A...B` compares B with the merge base of A and B.
    const [from = '', to = ''] = target.split('...').map(end => end || 'HEAD');
    if (![from, to].every(end => REVISION.test(end) && !end.startsWith('-'))) return null;
    const base = (await gitQuery(top, ['merge-base', from, to]))?.trim();
    if (base === undefined || !/^[0-9a-f]{40,64}$/.test(base)) return null;
    ends.push(base, to);
  }
  for (const target of ends) {
    if (!REVISION.test(target) || target.startsWith('-')) return null;
    const raw = await gitQuery(top, [
      'diff-index',
      '--cached',
      '--raw',
      '-z',
      '--no-renames',
      '--no-ext-diff',
      '--no-textconv',
      '--ignore-submodules=none',
      target,
      '--',
      ...pathspecs,
    ]);
    if (raw === null) return null;
    const fields = raw.split('\0');
    for (let at = 0; at + 1 < fields.length; at += 2) {
      const [, from, to] = /^:(\d+) (\d+) /.exec(fields[at] as string) ?? [];
      if (from === undefined || to === undefined) return null;
      const path = fields[at + 1] as string;
      printed.add(path);
      if (from === '120000' || to === '120000') links.add(`${top}/${path}`);
      if (printed.size > WORK_TREE_LOOKS) return null;
    }
  }
  if (worktree) {
    const changed = await locallyChanged(top, pathspecs, top);
    if (changed === null) return null;
    for (const { mode, path } of changed) {
      printed.add(path);
      if (mode === '120000') links.add(`${top}/${path}`);
    }
  }
  const found = await workTreeLinks(top, [...entries.map(({ path }) => path), ...printed], stopped);
  if (found === null) return null;
  for (const link of found) links.add(link);
  return {
    settings: [...printed].filter(isSettingsPath).map(path => `${top}/${path}`),
    links: [...links],
    // The work tree may differ from the index at any entry, which only settings and links are compared for.
    odd: [...printed, ...(worktree ? entries.map(({ path }) => path) : [])].some(oddForXargs),
    globbed: [...printed, ...(worktree ? entries.map(({ path }) => path) : [])].some(globbedInShell),
  };
}

const WORKTREE_ADD: GitGrammar = {
  letters: 'fdq',
  valued: 'bB',
  flags: [
    'force',
    'detach',
    'checkout',
    'no-checkout',
    'lock',
    'orphan',
    'quiet',
    'track',
    'no-track',
    'guess-remote',
    'no-guess-remote',
    'relative-paths',
    'no-relative-paths',
  ],
  long: ['reason'],
};

/** A clone source the scan can list: a folder on this machine, not a URL or `host:path`. */
async function localRepository(cwd: string, source: string): Promise<string | null> {
  if (/^[\w+.-]+:\/\//.test(source) || /^[^/\\]*:/.test(source.replace(/^[A-Za-z]:[\\/]/, ''))) return null;
  const path = resolveOperand(cwd, source);
  return (await stat(path).catch(() => null))?.isDirectory() ? path : null;
}

/**
 * The folder operand, as written, that a clone from another computer checks out into; null for a local source,
 * a clone that checks nothing out, or options the scan does not read.
 */
async function remoteCloneFolder(args: readonly string[], cwd: string): Promise<string | null> {
  const read = gitArgs(args, own(TREE_GRAMMARS, 'clone') ?? {});
  const [source, folder] = read.positionals;
  if (read.unknown || source === undefined || has(read, 'n', 'no-checkout', 'bare', 'mirror')) return null;
  if ((await localRepository(cwd, source)) !== null) return null;
  return folder ?? basename(source.replace(/[\\/:]+$/, '').replace(/^.*:/, '')).replace(/\.git$/, '');
}

/** Each listed path under a `.claude` folder, from the top of the work tree; null when git fails. */
async function settingsListed(top: string, args: readonly string[]): Promise<string[] | null> {
  const listed = await gitQuery(top, [...args, '-z', '--', ':(icase).claude', ':(icase)*/.claude/*']);
  return listed === null ? null : listed.split('\0').filter(path => path !== '' && inSettings(path));
}

/** What `git clean` would remove, from its own dry run with the same choice of files. */
async function cleanWrites(read: GitArgs, cwd: string): Promise<TreeWrite> {
  const options = ['d', 'x', 'X'].filter(letter => read.given.has(letter)).map(letter => `-${letter}`);
  // Each `-e` adds a pattern, which under `-X` is one more to remove.
  const excludes = read.values.filter(([name]) => name === 'e' || name === 'exclude').map(([, value]) => value);
  // The dry run gets each word as written here, which a quote or backslash left inside it would change.
  if ([...excludes, ...read.positionals, ...read.paths].some(word => /['"\\]/.test(word))) return UNREAD_TREE;
  // A second `-f` removes nested repositories too, which the dry run lists only when given it as well.
  const forces = read.flags.filter(flag => flag === 'f' || flag === 'force').length;
  const listed = await gitQuery(cwd, [
    'clean',
    '-n',
    ...(forces > 1 ? ['-f', '-f'] : []),
    ...options,
    ...excludes.map(pattern => `--exclude=${pattern}`),
    '--',
    ...read.positionals,
    ...read.paths,
  ]);
  if (listed === null) return UNREAD_TREE;
  const files: string[] = [];
  const trees: string[] = [];
  for (const line of listed.split('\n')) {
    const removed = /^Would remove (.+)$/.exec(line)?.[1];
    // Git C-quotes names with non-ASCII bytes, quotes, backslashes or controls, including the trailing `/`.
    // Without decoding that format neither the path nor whether it is a whole folder is known.
    if (removed?.startsWith('"')) return UNREAD_TREE;
    if (removed?.endsWith('/')) trees.push(resolveOperand(cwd, removed.slice(0, -1)));
    else if (removed) files.push(resolveOperand(cwd, removed));
    else if (line.trim() !== '' && !line.startsWith('Would skip')) return UNREAD_TREE;
  }
  return { files, trees, links: false, unread: false };
}

/** Whether one of `targets` names no commit in the repository at `cwd` now; false when git cannot tell. */
async function namesNoCommit(cwd: string, targets: readonly string[]): Promise<boolean> {
  for (const target of targets) {
    // A `:/text` search would read the suffix below as part of its text.
    if (!REVISION.test(target) || target.startsWith('-') || target.includes(':')) return false;
    const found = await gitRun(cwd, ['rev-parse', '--verify', '-q', `${target}^{commit}`]);
    if (found === null || found.code > 1) return false;
    if (found.code === 1) return true;
  }
  return false;
}

function sequencerStep(read: GitArgs): SequencerStep | 'several' | null {
  const steps = SEQUENCER_STEPS.filter(step => read.given.has(step));
  if (steps.length > 1) return 'several';
  return steps[0] ?? null;
}

const OBJECT_NAME = /^[0-9a-f]{4,64}$/;
// Rebase todo lines that apply a commit, and lines that apply nothing. Any other (exec, label, reset, merge,
// update-ref) runs a command or moves to a tree the scan does not read.
const REBASE_PICK = /^(?:pick|p|reword|r|edit|e|squash|s|fixup|f)(?:\s+-[cC])?\s+([0-9a-f]{4,64})(?:\s|$)/;
const REBASE_STILL = /^(?:drop|d|break|b|noop)(?:\s|$)/;
const SEQUENCER_PICK = /^(pick|p|revert|r)\s+([0-9a-f]{4,64})(?:\s|$)/;

/**
 * What a step of the merge, rebase, cherry-pick or revert in progress writes, read from the state git keeps for it:
 * the tree it returns to on --abort, or the commits still to apply on --continue and --skip. Without such a state git
 * stops with the tree untouched.
 */
async function sequencerWrites(
  sub: string,
  step: SequencerStep,
  cwd: string,
  against: (targets: readonly (string | null)[], overwrites?: boolean) => Promise<TreeWrite>
): Promise<TreeWrite> {
  if (step === 'quit') return NO_TREE;
  if (wslLocation(cwd) !== null) return UNREAD_TREE;
  const gitDir = (await gitQuery(cwd, ['rev-parse', '--absolute-git-dir']))?.replace(/\r?\n$/, '');
  if (!gitDir || !isAbsolute(gitDir)) return UNREAD_TREE;
  const present = (name: string): Promise<boolean | null> =>
    lstat(join(gitDir, name)).then(
      () => true,
      (error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? false : null)
    );
  const objectIn = async (name: string): Promise<string | null> => {
    const text = (await readSmall(join(gitDir, name)))?.trim() ?? '';
    return OBJECT_NAME.test(text) ? text : null;
  };
  /** The commits the todo list `name` still applies; null when a line does something else. */
  const todo = async (
    name: string,
    line: RegExp,
    target: (match: RegExpExecArray) => string
  ): Promise<string[] | null> => {
    const text = await readSmall(join(gitDir, name));
    if (text === null) return null;
    const targets: string[] = [];
    for (const raw of text.split(/\r?\n/)) {
      const entry = raw.trim();
      if (entry === '' || entry.startsWith('#') || (sub === 'rebase' && REBASE_STILL.test(entry))) continue;
      const match = line.exec(entry);
      if (match === null) return null;
      targets.push(target(match));
    }
    return targets;
  };
  // A skipped step first puts back the commit that stopped, as reset --merge would.
  const resume = async (targets: string[] | null): Promise<TreeWrite> => {
    if (targets === null) return UNREAD_TREE;
    return step === 'skip' ? against([...targets, 'HEAD'], true) : against(targets);
  };
  switch (sub) {
    case 'merge': {
      // The merge in progress leaves HEAD where it was, and --continue only commits the index; an autostash is
      // applied on top of either.
      const autostash = await present('MERGE_AUTOSTASH');
      if (autostash !== false) return UNREAD_TREE;
      return step === 'abort' ? against(['HEAD'], true) : step === 'continue' ? NO_TREE : UNREAD_TREE;
    }
    case 'cherry-pick':
    case 'revert': {
      const sequence = await present('sequencer/todo');
      if (sequence === null) return UNREAD_TREE;
      if (step === 'abort') {
        if (!sequence) return against(['HEAD'], true);
        const head = await objectIn('sequencer/head');
        return head === null ? UNREAD_TREE : against([head], true);
      }
      if (!sequence) return step === 'skip' ? against(['HEAD'], true) : NO_TREE;
      // Saved options that sign, pick a merge program or apply a parent other than the first are not read here.
      const opts = await readSmall(join(gitDir, 'sequencer/opts'));
      if (
        opts === null
          ? (await present('sequencer/opts')) !== false
          : /^\s*(gpg-sign|strategy|mainline)\s*=/im.test(opts)
      ) {
        return UNREAD_TREE;
      }
      return resume(
        await todo('sequencer/todo', SEQUENCER_PICK, match =>
          match[1]?.startsWith('r') ? `${match[2]}^` : (match[2] as string)
        )
      );
    }
    case 'rebase': {
      const [merging, applying, autostash] = await Promise.all([
        present('rebase-merge'),
        present('rebase-apply'),
        present('rebase-merge/autostash'),
      ]);
      // The apply backend replays patches, and an autostash is applied on top: neither is read here.
      if (merging === null || applying !== false || autostash !== false) return UNREAD_TREE;
      if (!merging) return NO_TREE;
      if (step === 'abort') {
        const head = await objectIn('rebase-merge/orig-head');
        return head === null ? UNREAD_TREE : against([head], true);
      }
      // A signing or merge-strategy option saved for the rest of the rebase is not read here.
      const saved = await Promise.all([present('rebase-merge/gpg_sign_opt'), present('rebase-merge/strategy')]);
      if (saved.some(found => found !== false)) return UNREAD_TREE;
      return resume(await todo('rebase-merge/git-rebase-todo', REBASE_PICK, match => match[1] as string));
    }
    default:
      return UNREAD_TREE;
  }
}

/**
 * What a git subcommand that rewrites the work tree from a commit writes, found by asking git what differs from
 * that commit; null for one that does not. A target git cannot resolve, an option outside TREE_GRAMMARS, or a
 * global option or GIT_* variable that can move the repository leaves it unread.
 */
async function gitTreeWrites(
  sub: string,
  args: readonly string[],
  cwd: string,
  script: GitScript,
  moved: boolean
): Promise<TreeWrite | null> {
  const grammar = own(TREE_GRAMMARS, sub);
  const read = gitArgs(args, grammar ?? {});
  const top = async (): Promise<string | null> => {
    const found = await gitToplevel(cwd);
    if (found === null) return null;
    // `core.worktree` can put the work tree elsewhere, which this folder is then not inside.
    const here = (await realpath(cwd).catch(() => null)) ?? '';
    const root = /^[A-Za-z]:\//.test(found) ? resolve(found) : found;
    return wslLocation(cwd) !== null || here === root || here.startsWith(root.endsWith(sep) ? root : root + sep)
      ? found
      : null;
  };
  const against = async (targets: readonly (string | null)[], overwrites = false): Promise<TreeWrite> => {
    if (moved || read.unknown) return UNREAD_TREE;
    const root = await top();
    return root === null ? UNREAD_TREE : treeDiff(root, targets, [], root, overwrites);
  };
  // git resolves every target before it writes, so one naming no commit now stops it with the tree untouched.
  const againstNamed = async (named: readonly string[], targets = named): Promise<TreeWrite> =>
    !moved && !read.unknown && (await namesNoCommit(cwd, named)) ? NO_TREE : against(targets);
  const previous = (target: string): string => (target === '-' ? '@{-1}' : target);
  const step = SEQUENCED.has(sub) ? sequencerStep(read) : null;
  if (step !== null) {
    if (step === 'several' || moved || read.unknown || read.positionals.length + read.paths.length > 0) {
      return UNREAD_TREE;
    }
    return sequencerWrites(sub, step, cwd, against);
  }
  switch (sub) {
    case 'checkout':
    case 'switch': {
      if (read.positionals.length === 0 && !has(read, 'b', 'B', 'c', 'C', 'create', 'force-create')) return NO_TREE;
      return against(
        [previous(read.positionals[0] ?? 'HEAD')],
        has(read, 'f', 'force', 'm', 'merge', 'discard-changes')
      );
    }
    case 'merge': {
      if (read.positionals.length === 0 && !(moved || read.unknown)) {
        const tracked = await upstreamTracked(cwd);
        if (tracked !== true) return tracked === null ? UNREAD_TREE : NO_TREE;
      }
      return againstNamed(read.positionals.length > 0 ? read.positionals : ['@{u}']);
    }
    case 'cherry-pick':
    case 'revert': {
      if (read.positionals.length === 0 || read.positionals.some(target => target.includes('..'))) return UNREAD_TREE;
      // A revert undoes a commit, so the tree it moves toward is the commit's parent.
      const parent = String(read.given.get('m') ?? read.given.get('mainline') ?? '');
      return againstNamed(
        read.positionals,
        sub === 'revert' ? read.positionals.map(target => `${target}^${parent}`) : read.positionals
      );
    }
    case 'reset': {
      const target = read.positionals[0] ?? 'HEAD';
      if (!has(read, 'hard', 'merge', 'keep')) {
        script.staged.push(target);
        return NO_TREE;
      }
      return read.positionals.length > 1 || read.paths.length > 0 ? UNREAD_TREE : against([target], true);
    }
    case 'read-tree': {
      if (has(read, 'u')) return against(has(read, 'empty') ? [EMPTY_TREE] : read.positionals, true);
      if (has(read, 'empty')) script.unknownIndex = true;
      script.staged.push(...read.positionals);
      return NO_TREE;
    }
    case 'checkout-index':
      if (has(read, 'temp')) return NO_TREE;
      return script.unknownIndex ? UNREAD_TREE : against([null, ...script.staged], true);
    case 'update-index':
      script.unknownIndex = true;
      return NO_TREE;
    case 'rebase': {
      const [upstream, branch] = read.positionals;
      const onto = read.given.get('onto');
      if (upstream === undefined && typeof onto !== 'string' && !(moved || read.unknown)) {
        const tracked = await upstreamTracked(cwd);
        if (tracked !== true) return tracked === null ? UNREAD_TREE : NO_TREE;
      }
      const base = typeof onto === 'string' ? onto : (upstream ?? '@{u}');
      return againstNamed(branch === undefined ? [base] : [base, branch]);
    }
    case 'stash': {
      const [action = 'push', ...rest] = read.positionals;
      if (['list', 'show', 'create', 'drop', 'clear', 'store'].includes(action)) return NO_TREE;
      if (action === 'apply' || action === 'pop') {
        const given = rest[0] ?? '0';
        // git reads a bare number as that stash entry.
        const ref = /^\d+$/.test(given) ? `stash@{${given}}` : given;
        if (!REVISION.test(ref)) return UNREAD_TREE;
        if (!moved && !read.unknown && (await namesNoCommit(cwd, [ref]))) return NO_TREE;
        // A stash holding untracked files writes them too, which the diff below does not list.
        const untracked = await gitRun(cwd, ['rev-parse', '--verify', '-q', `${ref}^3`]);
        if (untracked === null || untracked.code === 0) return UNREAD_TREE;
        return against([ref]);
      }
      if (action !== 'push' && action !== 'save') return UNREAD_TREE;
      const reverted = await against(['HEAD'], true);
      if (reverted.unread || !has(read, 'u', 'a', 'include-untracked', 'all')) return reverted;
      const root = await top();
      const untracked =
        root === null
          ? null
          : await settingsListed(root, ['ls-files', '-o', ...(has(read, 'a', 'all') ? [] : ['--exclude-standard'])]);
      if (untracked === null) return UNREAD_TREE;
      return { ...reverted, files: [...reverted.files, ...untracked.map(path => `${root}/${path}`)] };
    }
    case 'am': {
      if (moved || read.unknown || read.positionals.length === 0) return UNREAD_TREE;
      const root = await repositoryRoot(cwd);
      const mails = await Promise.all(read.positionals.map(path => readSmall(resolveOperand(cwd, path))));
      if (mails.some(mail => mail === null)) return UNREAD_TREE;
      const named = mails.flatMap(mail => patchedPaths(mail ?? ''));
      return { files: named.map(path => resolveOperand(root, path)), links: true, unread: false };
    }
    case 'clean':
      return moved || read.unknown ? UNREAD_TREE : cleanWrites(read, cwd);
    case 'rm': {
      if (has(read, 'cached', 'n', 'dry-run')) return NO_TREE;
      const specs = [...read.positionals, ...read.paths];
      if (specs.length === 0) return NO_TREE;
      // Bash expands braces and `~` before git reads a pathspec; icase widens what one matches.
      const icase = /^(1|true|yes|on)$/i.test(process.env.GIT_ICASE_PATHSPECS ?? '');
      if (moved || read.unknown || icase || specs.some(spec => /[{}]|^~/.test(spec))) return UNREAD_TREE;
      const root = await top();
      const listed =
        root === null ? null : await gitQuery(cwd, ['ls-files', '-s', '-z', '--full-name', '--', ...specs]);
      if (listed === null) return UNREAD_TREE;
      const removed: TreeWrite = { files: [], trees: [], links: false, unread: false };
      for (const entry of listed.split('\0')) {
        const [, mode, path = ''] = /^(\d+) \S+ \d\t([^]*)$/.exec(entry) ?? [];
        // A submodule goes with its whole work tree.
        if (mode === '160000') removed.trees?.push(`${root}/${path}`);
        else if (mode !== undefined && inSettings(path)) removed.files.push(`${root}/${path}`);
      }
      return removed;
    }
    case 'mv': {
      const named = [...read.positionals, ...read.paths];
      if (has(read, 'n', 'dry-run') || named.length < 2) return NO_TREE;
      if (moved || read.unknown || named.some(word => /[{}]|^~/.test(word))) return UNREAD_TREE;
      const sources = named.slice(0, -1);
      const destination = named.at(-1) as string;
      const target = resolveOperand(cwd, treeOf(destination));
      const into = !hasGlob(destination) && (await stat(target).catch(() => null))?.isDirectory() === true;
      // A folder moves whole, untracked files and all; a glob bash expands may name any source under its folder.
      const trees = sources.map(source => resolveOperand(cwd, treeOf(source)));
      for (const source of sources) {
        trees.push(into && !hasGlob(source) ? join(target, basename(source)) : target);
      }
      return { files: [], trees, links: false, unread: false };
    }
    case 'worktree': {
      // `move` carries the tree's relative links to a new place, like mv.
      if (args[0] === 'move') return UNREAD_TREE;
      if (args[0] !== 'add') return null;
      const add = gitArgs(args.slice(1), WORKTREE_ADD);
      const [path, target] = add.positionals;
      if (moved || add.unknown || path === undefined || add.paths.length > 0) return UNREAD_TREE;
      if (has(add, 'no-checkout', 'orphan')) return NO_TREE;
      // Without a branch or detach option, git may select a branch named after the folder.
      if (target === undefined && !has(add, 'b', 'B', 'd', 'detach')) return UNREAD_TREE;
      return treeListing(cwd, target ?? 'HEAD', resolveOperand(cwd, path));
    }
    case 'init':
      // A template dir, from `--template` (any prefix of it) or `-c init.templateDir`, puts hooks in the repository.
      return moved || args.some(arg => /^--t/.test(arg)) ? UNREAD_TREE : NO_TREE;
    case 'clone': {
      const [source, folder] = read.positionals;
      if (moved || read.unknown || source === undefined) return UNREAD_TREE;
      if (has(read, 'n', 'no-checkout', 'bare', 'mirror')) return NO_TREE;
      const repository = await localRepository(cwd, source);
      if (repository === null) return UNREAD_TREE;
      const name = folder ?? basename(repository.replace(/[\\/]+$/, '')).replace(/\.git$/, '');
      const branch = read.given.get('b') ?? read.given.get('branch');
      return treeListing(repository, typeof branch === 'string' ? branch : 'HEAD', resolveOperand(cwd, name));
    }
    case 'sparse-checkout': {
      if (['list', 'check-rules'].includes(args[0] ?? '')) return NO_TREE;
      const root = moved ? null : await top();
      const tracked = root === null ? null : await settingsListed(root, ['ls-files']);
      if (tracked === null) return UNREAD_TREE;
      return { files: tracked.map(path => `${root}/${path}`), links: false, unread: false };
    }
    case 'submodule': {
      const action = args.find(arg => !arg.startsWith('-'));
      if (action === 'status' || action === 'summary') return NO_TREE;
      if (action !== undefined && !['update', 'init', 'sync', 'deinit', 'absorbgitdirs'].includes(action)) {
        return UNREAD_TREE;
      }
      const staged = moved ? null : await gitQuery(cwd, ['ls-files', '-s', '-z']);
      if (staged === null) return UNREAD_TREE;
      return staged.split('\0').some(entry => entry.startsWith('160000 ')) ? UNREAD_TREE : NO_TREE;
    }
    case 'bisect':
      return ['log', 'view', 'visualize', 'terms', 'help'].includes(args[0] ?? '') ? NO_TREE : UNREAD_TREE;
    default:
      return null;
  }
}

/** `git apply` names paths from the top of the repository, so each is recorded there and from `cwd`. */
async function gitApplyWrites(args: readonly string[], node: Node, cwd: string): Promise<InPlaceWrites> {
  const reportOnly = args.some(arg => ['--check', '--stat', '--numstat', '--summary'].includes(arg));
  // `--cached` writes only the index, which a later checkout copies out, so its paths count as written too.
  if (reportOnly && !args.includes('--apply')) return { files: [], trees: [] };
  const prefix = optionValue(args, null, '--directory') ?? '';
  const root = await repositoryRoot(resolveOperand(cwd));
  const patches = operands(args, '');
  const diffs =
    patches.length > 0
      ? await Promise.all(patches.map(path => readSmall(resolveOperand(cwd, path))))
      : [await stdinText(node, cwd)];
  if (diffs.some(diff => diff === null)) {
    // An unread diff still changes only what `--include` names, matched against the whole path from the top.
    const included = args.flatMap((arg, index) => {
      if (args[index - 1] === '--include') return [arg];
      // The value keeps its quotes in `--include='a.ts'`.
      return arg.startsWith('--include=') ? [arg.slice('--include='.length).replace(/^(['"])(.*)\1$/, '$2')] : [];
    });
    if (included.length === 0 || !included.every(path => /^[\w./@+-]+$/.test(path)))
      return { files: [], trees: [root] };
    return { files: included.map(path => resolveOperand(root, path)), trees: [root], restored: true };
  }
  const named = diffs.flatMap(diff => patchedPaths(diff ?? ''));
  return {
    files: named.flatMap(path => [resolveOperand(root, prefix, path), resolveOperand(cwd, prefix, path)]),
    trees: named.length === 0 ? [root] : [],
  };
}

/**
 * Pathspecs `git checkout` or `git restore` rewrites, and the commit it takes them from (null for the index).
 */
function gitRestored(sub: string, args: readonly string[]): { paths: string[]; source: string | null } {
  const separator = args.indexOf('--');
  const valued = sub === 'restore' ? 's' : 'bB';
  const words = operands(
    args.filter((arg, index) => !['--source', '--orphan'].includes(args[index - 1] ?? '')),
    valued
  );
  const named = separator !== -1 ? args.slice(separator + 1) : words;
  if (sub === 'restore') {
    const source =
      optionValue(args, '-s', '--source') ?? (args.some(arg => /^(--staged|-[A-Za-z]*S)$/.test(arg)) ? 'HEAD' : null);
    return { paths: named, source };
  }
  // `git checkout <commit> <path>`: the first word names the commit, not a path.
  if (separator === -1) return { paths: named.slice(1), source: named[0] ?? null };
  return { paths: named, source: words.find(word => args.indexOf(word) < separator) ?? null };
}

/** git's global options that leave the repository and work tree where the folder puts them. */
export const PLAIN_GIT_OPTIONS: ReadonlySet<string> = new Set([
  '--no-pager',
  '-P',
  '-p',
  '--paginate',
  '--no-optional-locks',
]);

/**
 * git's global options that take their value as the next word (`--attr-source HEAD`); the long ones except
 * `--shallow-file` also take `--name=value`. Shared with the shell scan so both read where the subcommand starts alike.
 */
export const GIT_VALUED_OPTIONS: ReadonlySet<string> = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--config-env',
  '--attr-source',
  '--super-prefix',
  '--shallow-file',
]);

/** git's global options that take no value; `--exec-path` and `--list-cmds` take one only as `--name=value`. */
const GIT_VALUELESS_OPTIONS: ReadonlySet<string> = new Set([
  ...PLAIN_GIT_OPTIONS,
  '--bare',
  '--no-replace-objects',
  '--no-lazy-fetch',
  '--no-advice',
  '--literal-pathspecs',
  '--glob-pathspecs',
  '--noglob-pathspecs',
  '--no-literal-pathspecs',
  '--icase-pathspecs',
  '--exec-path',
  '--html-path',
  '--man-path',
  '--info-path',
]);

/** Options after which git runs `version` or `help` and reads nothing else. */
const GIT_HELP_OPTIONS: ReadonlySet<string> = new Set(['--version', '-v', '--help', '-h']);

/** Whether `arg` is a global option git knows, in its separate or `--name=value` form. */
const knownGitOption = (arg: string): boolean => {
  const name = arg.split('=')[0] as string;
  return (
    GIT_VALUELESS_OPTIONS.has(arg) ||
    GIT_VALUED_OPTIONS.has(arg) ||
    (arg.startsWith('--') && (GIT_VALUED_OPTIONS.has(name) || ['--exec-path', '--list-cmds'].includes(name)))
  );
};

/**
 * `git [-C dir] [-c k=v] <sub> ...`: the subcommand, its arguments, the folder git runs in, and whether a global
 * option other than `-C` and the pager ones may point git at another repository or work tree. `unread` is set when
 * a global option is one the scan does not know, which leaves where the subcommand starts open.
 */
export function gitSubcommand(
  args: readonly string[],
  cwd: string
): { sub: string; rest: string[]; cwd: string; moved: boolean; unread?: true } | null {
  let directory = cwd;
  let moved = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index] as string;
    if (arg === '-C') directory = resolveOperand(directory, args[++index] ?? '.');
    else if (!arg.startsWith('-')) {
      // After a global option, a word that is no command name (`HEAD`, a path) means an option took it as a value.
      if (index > 0 && !/^[a-z][a-z0-9-]*$/.test(arg))
        return { sub: '', rest: [], cwd: directory, moved: true, unread: true };
      return { sub: arg, rest: args.slice(index + 1), cwd: directory, moved };
    } else if (GIT_HELP_OPTIONS.has(arg)) return null;
    else if (!knownGitOption(arg)) return { sub: '', rest: [], cwd: directory, moved: true, unread: true };
    else if (!PLAIN_GIT_OPTIONS.has(arg)) {
      moved = true;
      if (GIT_VALUED_OPTIONS.has(arg)) index++;
    }
  }
  return null;
}

/** What a scan carries from one git call to the next, and whether GIT_* variables may move the repository. */
export interface GitContext {
  script: GitScript;
  env: boolean;
  /** Granted folders, from which no program the scan runs is taken. */
  roots?: readonly string[];
}

/**
 * Files a command changes in place that a redirect or copy scan does not see: `sed -i` and its
 * perl, ruby and gawk kin, `patch` and `git apply`, archive extraction, decompression, and
 * `git checkout -- <path>` / `git restore`. `tokens` are unquoted, program first.
 */
export async function inPlaceWrites(
  tokens: readonly string[],
  node: Node,
  cwd: string,
  git: GitContext = { script: { staged: [], unknownIndex: false }, env: false }
): Promise<InPlaceWrites> {
  const { files, trees, links, unread, remote, refsMovedOnly, restored } = await writesOf(tokens, node, cwd, git);
  return {
    files: files.filter(path => !hasGlob(path)),
    trees: [...trees, ...files.filter(hasGlob).map(treeOf)],
    ...(links ? { links } : {}),
    ...(unread ? { unread } : {}),
    ...(refsMovedOnly ? { refsMovedOnly } : {}),
    ...(restored ? { restored } : {}),
    ...(remote !== undefined ? { remote } : {}),
  };
}

async function writesOf(
  tokens: readonly string[],
  node: Node,
  cwd: string,
  context: GitContext
): Promise<InPlaceWrites> {
  const [executable, ...args] = tokens;
  const program = basename(executable ?? '');
  const none: InPlaceWrites = { files: [], trees: [] };
  const extracted = (trees: string[] | null): InPlaceWrites =>
    trees === null ? { files: [], trees: [], unread: true } : { files: [], trees, links: true };
  if (program === 'patch') return { ...(await patchWrites(args, node, cwd)), links: true };
  if (program === 'tar' || program === 'bsdtar' || program === 'unzip') {
    const trees = program === 'unzip' ? unzipTrees(args) : tarTrees(args);
    const into = trees?.length === 1 ? (trees[0] as string) : null;
    // A clean listing is read member by member, so unpacking beside a session's settings is not a whole-tree write.
    if (into !== null && into !== '/' && (await lstat(resolveOperand(cwd, into, '.claude')).catch(() => null))) {
      const files = await extractedMembers(program, args, cwd, context.roots ?? []);
      if (files !== null) return { files, trees: [] };
    }
    return extracted(trees);
  }
  // 7-Zip takes its command as the first word that is not a switch, and its switches anywhere.
  const sevenZip = args.find(arg => !arg.startsWith('-'))?.toLowerCase();
  if (/^7zz?a?$/.test(program) && (sevenZip === 'x' || sevenZip === 'e')) {
    if (args.some(arg => /^-spf/i.test(arg))) return extracted(['/']);
    const output = args.find(arg => /^-o/i.test(arg))?.slice(2);
    return extracted([output || '.']);
  }
  if (program === 'cpio' && args.some(arg => shortCluster(arg).includes('i') || arg === '--extract')) {
    // cpio keeps an absolute member name unless told not to.
    if (!args.includes('--no-absolute-filenames')) return extracted(['/']);
    return extracted([optionValue(args, '-D', '--directory') ?? '.']);
  }
  if (own(DECOMPRESSORS, program)) return { files: decompressed(program, args), trees: [] };
  if (program === 'git') {
    const git = gitSubcommand(args, cwd);
    if (!git) return none;
    if (git.unread) return { files: [], trees: [], unread: true };
    const script = context.script;
    const moved = git.moved || context.env || script.refsMoved === true;
    // Check the same form without stale refs against an isolated script snapshot. An unread
    // option, operand, index or repository must not acquire the routine-Git exception.
    const baseline =
      script.refsMoved === true && !git.moved && !context.env
        ? await gitWrites(git, node, false, { ...script, staged: [...script.staged] })
        : null;
    const { writes, restores } = await gitWrites(git, node, moved, script);
    if (writes.unread && baseline && !baseline.writes.unread) {
      // Stale refs may add destinations, but must not erase a protected path already visible.
      writes.files = [...new Set([...writes.files, ...baseline.writes.files])];
      writes.trees = [...new Set([...writes.trees, ...baseline.writes.trees])];
      if (baseline.writes.links) writes.links = true;
      if (baseline.writes.remote !== undefined) writes.remote = baseline.writes.remote;
      writes.refsMovedOnly = true;
    }
    script.refsMoved ||= movesRefs(git.sub, git.rest, restores);
    const fromGit = restores && git.sub !== 'apply';
    const placed = !git.moved && !context.env && (fromGit || writes.restored) && (await inOwnWorkTree(git.cwd));
    if (placed) writes.restored = true;
    else delete writes.restored;
    return writes;
  }
  return { files: inPlaceEdit(program, args), trees: [] };
}

/** Whether git's work tree at `directory` is the folder holding its `.git`, not one `core.worktree` names. */
async function inOwnWorkTree(directory: string): Promise<boolean> {
  const [top, root] = await Promise.all([gitToplevel(directory), findRepositoryRoot(directory)]);
  if (top === null || root === null) return false;
  const [physicalTop, physicalRoot] = await Promise.all([top, root].map(path => realpath(path).catch(() => null)));
  return physicalTop !== null && physicalTop === physicalRoot;
}

/**
 * A quote, escape, expansion, glob or brace in a program word, which leaves what runs to bash. Shared with the
 * shell scan, so both treat the same subcommand spellings as unread.
 */
export const SPELLED_PROGRAM = /['"\\$`*?[{}]/;

/** git subcommands that remove, move or overwrite the work-tree paths their words name. */
const REMOVES_PATHS = new Set(['clean', 'rm', 'mv']);

/** What one git call writes, and whether it only rewrote paths (`git checkout -- <path>`), leaving HEAD where it was. */
async function gitWrites(
  git: { sub: string; rest: string[]; cwd: string },
  node: Node,
  moved: boolean,
  script: GitScript
): Promise<{ writes: InPlaceWrites; restores: boolean }> {
  const relocate = (path: string): string => resolveOperand(git.cwd, path);
  // A subcommand bash rewrites (`cle''an`, `cl$x`) may be any of them, and an expansion in a word of `git clean`,
  // `rm` or `mv` may name any path to remove, move or overwrite.
  if (SPELLED_PROGRAM.test(git.sub) || (REMOVES_PATHS.has(git.sub) && git.rest.some(arg => /[$`]/.test(arg)))) {
    return { writes: { files: [], trees: [], unread: true }, restores: false };
  }
  if (git.sub === 'apply') {
    return { writes: { ...(await gitApplyWrites(git.rest, node, git.cwd)), links: true }, restores: true };
  }
  if (git.sub === 'clone' && !moved) {
    const folder = await remoteCloneFolder(git.rest, git.cwd);
    if (folder !== null) return { writes: { files: [], trees: [], remote: folder }, restores: false };
  }
  let restored = git.sub === 'checkout' || git.sub === 'restore' ? gitRestored(git.sub, git.rest) : null;
  if (git.sub === 'checkout' && restored?.source && !git.rest.includes('--') && !moved) {
    // As git does: a first word that names no commit but an existing file is a path to restore from the index.
    const commit = await gitRun(git.cwd, ['rev-parse', '--verify', '-q', `${restored.source}^{commit}`]);
    const file = await lstat(resolveOperand(git.cwd, restored.source)).catch(() => null);
    if (commit !== null && commit.code !== 0 && file !== null && REVISION.test(restored.source)) {
      restored = { paths: [restored.source, ...restored.paths], source: null };
    }
  }
  if (restored && restored.paths.length > 0) {
    const { source, paths } = restored;
    if (git.sub === 'restore' && source !== null) script.staged.push(source);
    // From the index, a path takes whatever an earlier reset or read-tree staged there.
    const targets = source === null ? [null, ...script.staged] : [source];
    const root = moved || (source === null && script.unknownIndex) ? null : await gitToplevel(git.cwd);
    const diff = root === null ? UNREAD_TREE : await treeDiff(root, targets, paths, git.cwd, true);
    const writes = { files: diff.files, trees: paths.map(treeOf).map(relocate), links: true, unread: diff.unread };
    return { writes, restores: true };
  }
  const tree = await gitTreeWrites(git.sub, git.rest, git.cwd, script, moved);
  if (tree === null) return { writes: { files: [], trees: [] }, restores: false };
  const writes: InPlaceWrites = {
    files: tree.files,
    trees: tree.trees ?? [],
    ...(tree.links ? { links: true } : {}),
    ...(tree.unread ? { unread: true } : {}),
  };
  return { writes, restores: false };
}
