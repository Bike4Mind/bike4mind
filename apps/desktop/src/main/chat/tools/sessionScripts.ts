import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, open, readdir, readFile, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, posix, relative, resolve } from 'node:path';
import type { Node } from 'web-tree-sitter';
import { parseWslPath, wslLocation } from '../../wsl/wslPath';
import { directoryOptionValues } from './bashArity';
import { parseBash } from './bashParser';
import { listedSetting } from './gitTable';
import { hostPhysicalTarget, isWithin, operandTargets, resolveOperand } from './paths';
import {
  expandHome,
  findActions,
  isWrapper,
  pastWrapper,
  programName,
  scriptVariables,
  packageCommand,
  shellHome,
  splitString,
  unquote,
  wordValue,
  words,
  wrapperEffects,
} from './shellScan';
import { ghRunsLocalGit } from './gitSessionProgram';
import { configRunsProgram } from './shellScan';
import {
  findRepositoryRoot,
  gitConfigOrigins,
  gitDirectories,
  gitHooksFolder,
  gitRefusesImplicitBare,
  isGitDirectory,
  repositoryRoot,
  type GitConfigOrigin,
} from './shellWrites';
import type { ToolContext } from './types';

const MAX_FILES_PER_SESSION = 200;
const MAX_SESSIONS = 50;
const MAX_PENDING = 100;

interface SessionWrites {
  /** Physical path -> a number that changes on every write. */
  files: Map<string, number>;
  /** Folders whose contents a command may have rewritten (an archive extracted, `git checkout -- dir`), the same way. */
  trees: Map<string, number>;
  /** The `trees` that hold nothing new beyond `files` (`InPlaceWrites.restored`); see `ownRecord`. */
  restored: Set<string>;
  /** Those of `restored` that only a script's contents restored, which never drop the note of another hooks write. */
  restoredByContents: Set<string>;
  /** Repositories whose `.git` or `.husky` folder was written, so git there can run new hooks. */
  hooks: Map<string, number>;
  /**
   * Each file's newest write that counts as this session's own: every write except git's own, made by a call of git
   * parts that set no program (shellTools.ts). A later plain write neither clears nor outranks it. Never forgotten for
   * a file named as git names its config (`GIT_CONFIG_FILE`), unless `FORGOTTEN_CONFIG` is among the keys.
   */
  counted: Map<string, number>;
  /**
   * Some writes were forgotten, so any script run asks. A check that lists or searches the maps above must then treat
   * what it does not find as unknown, never as not written.
   */
  overflowed: boolean;
  /** The folders the forgotten files were in, so a check can rule a folder out. Null when they are not all known. */
  forgottenIn: Set<string> | null;
}

/** A path in a `.git` folder, which git restores nothing into. */
const GIT_DIR_PATH = /[\\/]\.git([\\/]|$)/;

/** A file named as git names a system, global or repository config file. */
const GIT_CONFIG_FILE = /(^|[\\/])(\.?gitconfig|\.?git[\\/]config)$/;
/** In `counted` when writes to config files may have been forgotten too. No path is empty. */
const FORGOTTEN_CONFIG = '';

/** A session's writes as kept on disk. */
export interface StoredSessionWrites {
  files: [string, number][];
  trees: [string, number][];
  hooks: [string, number][];
  /** Absent in a record kept before it existed. */
  counted?: [string, number][];
  /** A record kept before `counted`: files whose latest write was git's own. */
  plainConfig?: [string, number][];
  overflowed: boolean;
  /** Absent in a record kept before it existed, whose trees all count as the session's own. */
  restored?: string[];
  restoredByContents?: string[];
  /** Absent when the folders of the forgotten files are not all known, as in a record kept before it existed. */
  forgottenIn?: string[];
}

/** Where each session's writes are kept, so a resumed session still asks. See SessionStore. */
export interface SessionWritesStore {
  loadSessionWrites(sessionId: string): Promise<unknown>;
  saveSessionWrites(sessionId: string, writes: StoredSessionWrites): Promise<void>;
  deleteSessionWrites(sessionId: string): Promise<void>;
}

/**
 * Files each session wrote, through the write tools or a shell command. Auto mode asks before a
 * command runs one of them (see shellTools' shellApproval), so a script is never written and run
 * unseen. Forgotten when the session is deleted (ChatService), kept across archive and, once a
 * store is set, across restarts.
 */
const bySession = new Map<string, SessionWrites>();
const evicted = new Set<string>();
/** Shell prompts that would run git over written hooks, by prompt key, cleared once one runs. */
const pendingHooks = new Map<string, { sessionId: string; hooks: [string, number][] }>();
// From the clock, so a generation kept on disk by an earlier run never recurs and revives an "always".
let writes = Date.now();
let store: SessionWritesStore | null = null;
/** Each session's disk reads and writes, in order. */
const queues = new Map<string, Promise<unknown>>();
const loading = new Map<string, Promise<SessionWrites | null>>();

export function keepSessionWritesIn(target: SessionWritesStore | null): void {
  store = target;
}

function enqueue<T>(sessionId: string, work: () => Promise<T>): Promise<T> {
  const result = (queues.get(sessionId) ?? Promise.resolve()).then(work);
  const tail = result.catch(() => undefined);
  queues.set(sessionId, tail);
  void tail.then(() => {
    if (queues.get(sessionId) === tail) queues.delete(sessionId);
  });
  return result;
}

function entries(value: unknown): [string, number][] | null {
  if (!Array.isArray(value)) return null;
  const valid = value.every(entry => Array.isArray(entry) && typeof entry[0] === 'string' && Number.isFinite(entry[1]));
  return valid ? (value as [string, number][]) : null;
}

/** The record of a session whose writes are all unknown. */
function forgottenRecord(): SessionWrites {
  return {
    files: new Map(),
    trees: new Map(),
    restored: new Set(),
    restoredByContents: new Set(),
    hooks: new Map(),
    counted: new Map([[FORGOTTEN_CONFIG, 0]]),
    overflowed: true,
    forgottenIn: null,
  };
}

/** A stored record that does not read back cleanly counts as overflowed, so every script run asks. */
function fromStored(value: unknown): SessionWrites | null {
  if (value === null || value === undefined) return null;
  const stored = (typeof value === 'object' ? value : {}) as Partial<Record<keyof StoredSessionWrites, unknown>>;
  const files = entries(stored.files);
  const trees = entries(stored.trees ?? []);
  const hooks = entries(stored.hooks);
  const readable = files !== null && trees !== null && hooks !== null;
  const folders = stored.overflowed === false ? [] : stored.forgottenIn;
  const foldersKnown = readable && Array.isArray(folders) && folders.every(folder => typeof folder === 'string');
  const folderSet = (value: unknown): Set<string> =>
    new Set(Array.isArray(value) ? value.filter((tree): tree is string => typeof tree === 'string') : []);
  const record: SessionWrites = {
    files: new Map(files ?? []),
    trees: new Map(trees ?? []),
    restored: folderSet(stored.restored),
    restoredByContents: folderSet(stored.restoredByContents),
    hooks: new Map(hooks ?? []),
    counted: new Map(entries(stored.counted ?? []) ?? []),
    overflowed: stored.overflowed === true || !readable,
    forgottenIn: foldersKnown ? new Set(folders as string[]) : null,
  };
  if (!files || !trees || !entries(stored.counted ?? [])) record.counted.set(FORGOTTEN_CONFIG, 0);
  if (stored.counted === undefined) {
    const plain = new Map(entries(stored.plainConfig ?? []) ?? []);
    for (const [file, generation] of record.files)
      if (plain.get(file) !== generation) record.counted.set(file, generation);
  }
  for (const map of [record.files, record.trees, record.hooks])
    for (const value of map.values()) writes = Math.max(writes, value);
  return record;
}

function remember(sessionId: string, record: SessionWrites): SessionWrites {
  bySession.delete(sessionId);
  bySession.set(sessionId, record);
  if (bySession.size > MAX_SESSIONS) {
    const oldest = bySession.keys().next().value as string;
    bySession.delete(oldest);
    // With a store the record is read back on next use; without one it is gone.
    if (!store) evicted.add(oldest);
  }
  return record;
}

/** The session's record, read from the store when it is not in memory. Undefined when it wrote nothing. */
async function sessionRecord(sessionId: string): Promise<SessionWrites | undefined> {
  const cached = bySession.get(sessionId);
  if (cached || !store) return cached;
  const from = store;
  let pending = loading.get(sessionId);
  if (!pending) {
    pending = enqueue(sessionId, async () => {
      try {
        return fromStored(await from.loadSessionWrites(sessionId));
      } catch {
        return forgottenRecord();
      }
    }).finally(() => loading.delete(sessionId));
    loading.set(sessionId, pending);
  }
  const loaded = await pending;
  return bySession.get(sessionId) ?? (loaded ? remember(sessionId, loaded) : undefined);
}

function save(sessionId: string, record: SessionWrites): Promise<void> {
  const to = store;
  if (!to) return Promise.resolve();
  return enqueue(sessionId, () =>
    to.saveSessionWrites(sessionId, {
      files: [...record.files],
      trees: [...record.trees],
      hooks: [...record.hooks],
      counted: [...record.counted],
      overflowed: record.overflowed,
      ...(record.restored.size > 0 ? { restored: [...record.restored] } : {}),
      ...(record.restoredByContents.size > 0 ? { restoredByContents: [...record.restoredByContents] } : {}),
      ...(record.overflowed && record.forgottenIn ? { forgottenIn: [...record.forgottenIn] } : {}),
    })
  ).catch(() => undefined);
}

async function recordWrite(
  context: ToolContext,
  target: string,
  kind: 'files' | 'trees',
  {
    plain = false,
    restored = false,
    fromContents = false,
  }: { plain?: boolean; restored?: boolean; fromContents?: boolean } = {}
): Promise<void> {
  const id = context.sessionId;
  if (!id) return;
  const physical = await hostPhysicalTarget(target).catch(() => resolve(target));
  const record = remember(
    id,
    (await sessionRecord(id)) ??
      (evicted.has(id)
        ? forgottenRecord()
        : {
            files: new Map(),
            trees: new Map(),
            restored: new Set(),
            restoredByContents: new Set(),
            hooks: new Map(),
            counted: new Map(),
            overflowed: false,
            forgottenIn: new Set(),
          })
  );
  const generation = ++writes;
  const paths = record[kind];
  if (kind === 'trees') {
    if (!restored || GIT_DIR_PATH.test(physical)) record.restored.delete(physical);
    else if (!paths.has(physical)) {
      record.restored.add(physical);
      if (fromContents) record.restoredByContents.add(physical);
    }
    if (!fromContents || !record.restored.has(physical)) record.restoredByContents.delete(physical);
  }
  // `ownRecord` tells a note this restore makes from one of another write by its number.
  const ownNote = record.hooks.get(physical) === paths.get(physical);
  paths.delete(physical);
  paths.set(physical, generation);
  if (kind === 'files' && !plain) {
    record.counted.delete(physical);
    record.counted.set(physical, generation);
  }
  if (paths.size > MAX_FILES_PER_SESSION) {
    const oldest = paths.keys().next().value as string;
    paths.delete(oldest);
    if (kind === 'trees') {
      record.restored.delete(oldest);
      record.restoredByContents.delete(oldest);
      record.counted.set(FORGOTTEN_CONFIG, 0);
      record.forgottenIn = null;
    } else {
      if (!GIT_CONFIG_FILE.test(oldest)) record.counted.delete(oldest);
      record.forgottenIn?.add(dirname(oldest));
      if ((record.forgottenIn?.size ?? 0) > MAX_FILES_PER_SESSION) record.forgottenIn = null;
    }
    record.overflowed = true;
  }
  const repository = /^(.*?)[\\/]\.(git|husky)([\\/]|$)/.exec(physical)?.[1];
  // `git config` from a subfolder is recorded as `<subfolder>/.git/config`; git means the enclosing repository.
  if (repository !== undefined) record.hooks.set((await repositoryRoot(repository)) || '/', generation);
  // The user's own git config applies in every repository.
  if (/[\\/](\.gitconfig|\.config[\\/]git[\\/]config)$/.test(physical)) record.hooks.set('/', generation);
  // An archive extracted over a repository can bring its own `.git/hooks`.
  if (kind === 'trees' && (await stat(join(physical, '.git')).catch(() => null)))
    record.hooks.set(physical, ownNote ? generation : ++writes);
  await save(id, record);
}

/** `plain`: git itself wrote it, in a call that sets no program (see `SessionWrites.counted`). */
export function recordSessionWrite(
  context: ToolContext,
  target: string,
  options: { plain?: boolean } = {}
): Promise<void> {
  return recordWrite(context, target, 'files', { plain: options.plain === true });
}

/**
 * A folder whose contents a command may have rewritten, so any file under it counts as written. `restored`: it
 * holds nothing new beyond the files recorded, as after `git restore .` (see `ownRecord`). `fromContents`: the
 * contents of a script did it, not a typed command.
 */
export function recordSessionTreeWrite(
  context: ToolContext,
  target: string,
  options: { restored?: boolean; fromContents?: boolean } = {}
): Promise<void> {
  return recordWrite(context, target, 'trees', options);
}

/** The last folder of `diskGitDirs`, which every worktree of a repository shares, as a physical path. */
async function commonGitDir(repository: string): Promise<string | null> {
  const common = (await diskGitDirs(repository)).at(-1);
  return common === undefined ? null : hostPhysicalTarget(common).catch(() => common);
}

/** Whether two files hold the same bytes; false when either cannot be read. */
async function sameText(a: string, b: string): Promise<boolean> {
  const [one, other] = await Promise.all([a, b].map(path => stat(path).catch(() => null)));
  if (!one?.isFile() || !other?.isFile() || one.size !== other.size) return false;
  const [text, second] = await Promise.all([a, b].map(path => readFile(path).catch(() => null)));
  return !!text && !!second && text.equals(second);
}

/**
 * `record` without the folders git restored, for `SessionScriptRun.bodies`: like a branch switch or `reset --hard`,
 * which record nothing, a restore brings back committed text rather than code of this session. A file the session wrote
 * itself stays in `files`, committed or not; one it wrote in another worktree of the repository, from where a commit may
 * have brought it, is added at the same place under the restored folder.
 */
async function ownRecord(record: SessionWrites): Promise<SessionWrites> {
  const restored = [...record.restored];
  const files = new Map(record.files);
  const trees = new Map([...record.trees].filter(([tree]) => !record.restored.has(tree)));
  const forgottenIn = record.forgottenIn && new Set(record.forgottenIn);
  const roots = [...new Set(await Promise.all(restored.map(repositoryRoot)))];
  const commons = new Map<string, Promise<string | null>>();
  const commonOf = (root: string): Promise<string | null> => {
    const common = commons.get(root) ?? commonGitDir(root);
    commons.set(root, common);
    return common;
  };
  /** Where a commit made around `path` may have put it in a restored folder. */
  const counterparts = async (path: string): Promise<string[]> => {
    const own = await repositoryRoot(dirname(path));
    const gone = !(await stat(dirname(path)).catch(() => null));
    const places: string[] = [];
    for (const root of roots) {
      if (gone) {
        // A worktree removed since no longer says where its root was, so every ending that is there now counts.
        const parts = path.split(/[\\/]/).filter(Boolean);
        for (let at = 1; at < parts.length; at++) {
          const place = join(root, ...parts.slice(at));
          if (await stat(place).catch(() => null)) places.push(place);
        }
      } else if (own !== root && isWithin(own, path)) {
        // From a separate clone, only a file that still holds the same text is the session's.
        const place = join(root, relative(own, path));
        if ((await commonOf(own)) === (await commonOf(root)) || (await sameText(path, place))) places.push(place);
      }
    }
    return places.filter(place => !GIT_DIR_PATH.test(place) && restored.some(tree => isWithin(tree, place)));
  };
  for (const [from, into] of [
    [record.files, files],
    [new Map(trees), trees],
  ] as const) {
    for (const [path, generation] of from) {
      for (const place of await counterparts(path)) if (!into.has(place)) into.set(place, generation);
    }
  }
  for (const folder of record.forgottenIn ?? []) {
    for (const place of await counterparts(join(folder, 'x'))) forgottenIn?.add(dirname(place));
  }
  // `recordWrite` keeps a hooks entry for a folder holding a repository; without the restore it stands only for a write
  // that is still recorded there.
  const wrote = [...files.keys(), ...trees.keys()];
  const hooks = new Map(
    [...record.hooks].filter(
      ([repository, note]) =>
        !record.restored.has(repository) ||
        (record.restoredByContents.has(repository) && record.trees.get(repository) !== note) ||
        record.overflowed ||
        [...trees.keys()].some(tree => isWithin(tree, repository)) ||
        wrote.some(path => isWithin(repository, path) && /[\\/]\.(git|husky)([\\/]|$)/.test(path))
    )
  );
  return { ...record, files, trees, hooks, forgottenIn, restored: new Set(), restoredByContents: new Set() };
}

/** Largest file `contentsHash` reads. */
const HASH_LIMIT = 16 * 1024 * 1024;

/** A hash of a file's bytes, or null for a path that is no regular file, is too big or cannot be read. */
async function contentsHash(path: string): Promise<string | null> {
  if (!isAbsolute(path)) return null;
  // Without O_NONBLOCK (absent on Windows) opening a named pipe waits until something writes to it.
  const handle = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0)).catch(() => null);
  if (!handle) return null;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > HASH_LIMIT) return null;
    return createHash('sha256')
      .update(await handle.readFile())
      .digest('hex');
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export async function forgetSessionWrites(sessionId: string): Promise<void> {
  bySession.delete(sessionId);
  evicted.delete(sessionId);
  for (const [key, pending] of pendingHooks) if (pending.sessionId === sessionId) pendingHooks.delete(key);
  const from = store;
  if (from) await enqueue(sessionId, () => from.deleteSessionWrites(sessionId)).catch(() => undefined);
}

/** Called when an approved shell command starts: the hooks it was asked about count as seen. */
export function shellCommandRan(context: ToolContext): void {
  const pending = context.approvedKey ? pendingHooks.get(context.approvedKey) : undefined;
  if (!pending) return;
  pendingHooks.delete(context.approvedKey as string);
  const record = bySession.get(pending.sessionId);
  if (!record) return;
  for (const [repository, generation] of pending.hooks) {
    if (record.hooks.get(repository) === generation) record.hooks.delete(repository);
  }
  void save(pending.sessionId, record);
}

export function expectShellRun(key: string, sessionId: string, hooks: [string, number][]): void {
  if (hooks.length === 0) return;
  pendingHooks.delete(key);
  pendingHooks.set(key, { sessionId, hooks });
  if (pendingHooks.size > MAX_PENDING) pendingHooks.delete(pendingHooks.keys().next().value as string);
}

/** Leading words that start another program: `npx tsx x.ts` runs `tsx x.ts`. */
const LAUNCHERS: readonly (readonly string[])[] = [
  ['uv', 'run'],
  ['poetry', 'run'],
];
const INTERPRETER =
  /^(sh|bash|zsh|dash|ksh|fish|source|\.|node|nodejs|bun|deno|tsx|ts-node|python[\d.]*|ruby|perl|php|lua|rscript|pwsh|powershell|osascript|make)$/;
const SHELLS = /^(sh|bash|zsh|dash|ksh)$/;
const CONFIGURED_RUNNERS = new Set(['vitest', 'jest', 'pytest', 'py.test']);
const TEST_RUNNERS = new Set(['npm', 'pnpm', 'yarn', 'vitest', 'jest', 'pytest', 'py.test']);
const JS_CONFIG = ['ts', 'mts', 'cts', 'js', 'mjs', 'cjs'];
const PACKAGE_FILES = ['package.json'];
const PYTEST_FILES = ['conftest.py', 'pytest.ini', 'pyproject.toml', 'setup.cfg'];
/** Programs that only read their operands, so a name bound to one leaves its operands as data. */
const READERS = new Set(['cat', 'ls', 'wc', 'grep', 'head', 'tail', 'less', 'file', 'stat']);

/** An operand a program an expansion names may run: a file with a script's extension, or any with an execute bit. */
const RUNNABLE_FILE = /\.(sh|bash|zsh|ksh|command|py|rb|pl|php|lua|js|mjs|cjs|ts|ps1)$/i;

/** Programs that run code their config file in the working directory defines. */
const PROJECT_FILES = new Map<string, readonly string[]>([
  ['npm', PACKAGE_FILES],
  ['pnpm', PACKAGE_FILES],
  ['yarn', PACKAGE_FILES],
  ['bun', PACKAGE_FILES],
  ['make', ['Makefile', 'makefile', 'GNUmakefile']],
  ['vitest', JS_CONFIG.map(extension => `vitest.config.${extension}`)],
  ['jest', [...JS_CONFIG, 'json'].map(extension => `jest.config.${extension}`)],
  ['pytest', PYTEST_FILES],
  ['py.test', PYTEST_FILES],
  ['uv', ['pyproject.toml']],
  ['poetry', ['pyproject.toml']],
  ['hatch', ['pyproject.toml']],
  ['cargo', ['build.rs']],
  ['just', ['justfile', 'Justfile', '.justfile']],
  ['task', ['Taskfile.yml', 'Taskfile.yaml']],
]);

/** yarn's `--cwd`, which bashArity does not drop. */
function cwdOptionValues(args: readonly string[]): string[] {
  const values: string[] = [];
  for (const [index, arg] of args.entries()) {
    if (arg === '--cwd' && args[index + 1] !== undefined) values.push(args[index + 1]);
    else if (arg.startsWith('--cwd=')) values.push(arg.slice('--cwd='.length));
  }
  return values;
}

/** Values of `options` among the options before the first operand, as `-m mod` or `-mmod`. */
function leadingOptionValues(args: readonly string[], options: readonly string[]): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length && args[index].startsWith('-'); index++) {
    const option = options.find(name => args[index].startsWith(name));
    if (!option) continue;
    const joined = args[index].slice(option.length);
    if (joined) values.push(joined);
    else if (args[index + 1] !== undefined) values.push(args[++index]);
  }
  return values;
}

/** Values of `options` anywhere in the arguments, as `--config x` or `--config=x`. */
function optionValues(args: readonly string[], options: readonly string[]): string[] {
  const values: string[] = [];
  for (const [index, arg] of args.entries()) {
    for (const option of options) {
      if (arg === option && args[index + 1] !== undefined) values.push(args[index + 1]);
      else if (arg.startsWith(`${option}=`)) values.push(arg.slice(option.length + 1));
    }
  }
  return values;
}

/** The paths a word can name: itself, or the value of `--opt=value`, split on spaces. */
function pathsIn(word: string): string[] {
  return unquote(word)
    .split(/\s+/)
    .flatMap(piece => {
      const equals = piece.indexOf('=');
      if (equals !== -1) return [piece.slice(equals + 1)];
      return piece.startsWith('-') ? [] : [piece];
    })
    .map(piece => piece.replace(/^['"]+|['"]+$/g, ''))
    .filter(Boolean);
}

/** How much a glob among `pathsIn(word)` says: a piece of a longer word may hold text that is no part of the pattern. */
const patternOf = (word: string): 'whole' | 'part' => (/[\s$`]/.test(unquote(word)) ? 'part' : 'whole');

function launcherLength(tokens: readonly string[], start: number): number {
  const launch = packageCommand(tokens.slice(start));
  if (launch && !launch.unread) return launch.at;
  const match = LAUNCHERS.find(words =>
    words.every((word, index) =>
      index === 0 ? programName(unquote(tokens[start] ?? '')) === word : tokens[start + index] === word
    )
  );
  return match?.length ?? 0;
}

/** Where the program starts in `tokens` once leading wrappers and launchers (and their options) are skipped. */
function skipWrappers(tokens: readonly string[]): {
  start: number;
  wrapped: boolean;
  launched: boolean;
  launchers: number[];
} {
  let start = 0;
  let wrapped = false;
  let launched = false;
  const launchers: number[] = [];
  for (;;) {
    const launcher = launcherLength(tokens, start);
    if (launcher > 0) {
      launched = true;
      launchers.push(start);
      start += launcher;
      while (start < tokens.length && /^(-|\d|[A-Za-z_][A-Za-z0-9_]*=)/.test(tokens[start])) start++;
    } else if (tokens[start] === 'builtin') {
      wrapped = true;
      start++;
    } else if (start < tokens.length && isWrapper(tokens[start])) {
      wrapped = true;
      start = pastWrapper(tokens, start);
    } else {
      break;
    }
  }
  return { start, wrapped, launched, launchers };
}

/** A git config key that names a program git runs, set on the command line, with the value given. */
const GIT_PROGRAM_KEY = /(^|\s)(-c\s*|--config-env[=\s])(['"]?)core\.(fsmonitor|hookspath|sshcommand)(=(\S*))?/gi;

/** The `-c core.*` setting that makes git run a program, which auto mode asks about; a value gitTable lists runs none. */
export function gitRunsConfiguredProgram(commands: readonly { words: string }[]): string | null {
  for (const { words: text } of commands) {
    if (!/^\s*(\S+\s+)*?(\S*\/)?git\s/.test(text)) continue;
    for (const [, , option = '', quote = '', name = '', , given] of text.matchAll(GIT_PROGRAM_KEY)) {
      const value = quote && given?.endsWith(quote) ? given.slice(0, -1) : given;
      const literal = option.startsWith('-c') && value !== undefined && !/['"$`\\]/.test(value);
      if (!(literal && listedSetting(`core.${name}`, value))) return `core.${name}`;
    }
  }
  return null;
}

/** Variables naming a program git runs: an editor, pager, diff, proxy, ssh or askpass. */
const GIT_PROGRAMS = [
  'EDITOR',
  'VISUAL',
  'PAGER',
  'SSH_ASKPASS',
  'GIT_EDITOR',
  'GIT_SEQUENCE_EDITOR',
  'GIT_PAGER',
  'GIT_EXTERNAL_DIFF',
  'GIT_PROXY_COMMAND',
  'GIT_SSH',
  'GIT_SSH_COMMAND',
  'GIT_ASKPASS',
];

/** Variables naming a folder git reads config or hooks from, a program it runs, or where it finds programs by name. */
const GIT_READS = ['GIT_DIR', 'GIT_COMMON_DIR', 'XDG_CONFIG_HOME', 'PATH', 'HOME', ...GIT_PROGRAMS];

/**
 * The values each variable takes in the call, where every one is a literal: `S=./x.sh`, or `for S in a b *.sh`
 * (a glob matched against `written`, the session's files). Null for a variable set any other way. A prefix assignment
 * (`S=x cmd`) is not followed: bash expands the command's words before it applies. `globbed` names the variables a
 * glob gives values, which `written` only lists in full while the record forgot nothing.
 */
async function literalBindings(
  root: Node,
  written: Iterable<string>,
  folder: string
): Promise<{ bindings: Map<string, string[] | null>; globbed: ReadonlySet<string> }> {
  const globbed = new Set<string>();
  const bindings = new Map<string, string[] | null>();
  const merge = (name: string, values: string[] | null): void => {
    const held = bindings.get(name);
    bindings.set(name, held === null || values === null ? null : [...(held ?? []), ...values]);
  };
  const physicalFolder = await hostPhysicalTarget(folder).catch(() => folder);
  const files = [...written];
  const loops = new Set<number>();
  for (const loop of root.descendantsOfType('for_statement')) {
    if (!loop) continue;
    loops.add(loop.startIndex);
    const name = loop.childForFieldName('variable')?.text ?? '';
    const words = loop.childrenForFieldName('value').filter((word): word is Node => word !== null);
    let values: string[] | null = words.length > 0 ? [] : null;
    for (const word of words) {
      const value = unquote(word.text);
      if (values === null || /[$`]/.test(value)) {
        values = null;
        break;
      }
      const glob = word.type === 'word' && /[*?[]/.test(value);
      if (glob) {
        globbed.add(name);
        const pattern = globRegex(value, physicalFolder);
        values.push(...files.filter(file => pattern.test(file)));
      } else values.push(value);
    }
    merge(name, values);
  }
  for (const { name, value, appends, prefixOf, startIndex } of scriptVariables(root).set) {
    if (loops.has(startIndex) || prefixOf !== undefined) continue;
    merge(name, typeof value === 'string' && !appends && !/[$`]/.test(value) ? [value] : null);
  }
  return { bindings, globbed };
}

/**
 * Where among an interpreter's leading options it is given inline code (`perl -pi -e`, `python3 -c`, `node -e`), else
 * -1. Shells are read apart (their `-c` string is scanned as a script).
 */
function inlineCodeAt(name: string, args: readonly string[]): number {
  const flag = /^python[\d.]*$/.test(name)
    ? /^-[A-Za-z]*c$/
    : /^(node|nodejs|bun)$/.test(name)
      ? /^(-e|-p|-pe|--eval|--print)(=|$)/
      : name === 'perl'
        ? /^-[A-Za-z]*[eE]$/
        : /^(ruby|lua|osascript)$/.test(name)
          ? /^-[A-Za-z]*e$/
          : name === 'php'
            ? /^-r$/
            : /^(pwsh|powershell)$/.test(name)
              ? /^-(c|command)$/i
              : null;
  if (!flag) return -1;
  for (let at = 0; at < args.length && args[at].startsWith('-'); at++) if (flag.test(args[at])) return at;
  return -1;
}

/**
 * Where a shell is given its code inline (`-c`), else -1. Only the options before the script operand count: in
 * `bash x.sh -c k0` the `-c` is an argument of the script. A word with an expansion is skipped, not trusted as the
 * script operand.
 */
function shellInlineAt(args: readonly string[]): number {
  for (let at = 0; at < args.length; at++) {
    const arg = args[at] as string;
    // A word known only at run time may become an option or vanish, so a later `-c` can still be the inline code.
    if (/[$`]/.test(arg)) continue;
    if (!/^[-+]/.test(arg) || arg === '--') return -1;
    if (/^[-+][a-z]*c[a-z]*$/.test(arg)) return at;
    // These options take the next word as their value.
    if (/^[-+][A-Za-z]*[oO]$/.test(arg) || /^--(rcfile|init-file)$/.test(arg)) at++;
  }
  return -1;
}

/** A word as bash hands it to the program; the text without its quotes when an expansion makes that unknowable. */
const spelled = (word: string): string => (/[$`]/.test(word) ? unquote(word) : wordValue(word));

/** A glob with `{a,b}` alternatives as a pattern over physical paths under `folder`; `*` and `?` stay in one segment. */
function globRegex(glob: string, folder: string): RegExp {
  let depth = 0;
  const source = resolve(folder, glob)
    .split('')
    .map((char, at, chars) => {
      // `[!x]` negates a class; a `^` is otherwise a plain character.
      if (char === '!' && chars[at - 1] === '[') return '^';
      if (char === '^' && chars[at - 1] === '[') return '\\^';
      if (char === '{') return depth++ >= 0 ? '(?:' : '';
      if (char === '}' && depth > 0) return depth-- > 0 ? ')' : '';
      if (char === ',' && depth > 0) return '|';
      if (char === '*') return '[^/]*';
      if (char === '?') return '[^/]';
      if (char === '[' || char === ']') return char;
      return /[\\^$.|+(){}]/.test(char) ? `\\${char}` : char;
    })
    .join('');
  try {
    return new RegExp(`^${source}$`);
  } catch {
    return /^$/;
  }
}

/**
 * Whether `glob` may match a file or folder on disk from `folder`. A forgotten write bash could run by a pattern has to
 * be there, so a pattern that matches nothing (`rg "foo.*bar"`) names none. True for a pattern this cannot walk
 * exactly: an extended glob, `**`, a brace with a slash or a range, a negated or named class, or non-ASCII text, which
 * a disk may spell another way. Case and leading dots are ignored, as bash may too.
 */
async function globMayMatch(glob: string, folder: string): Promise<boolean> {
  if (/[@!+*?]\(|\*\*|\{[^}]*(\/|\.\.)|\\|\[[\]!^]|\[[:.=]|[^\x20-\x7e]/.test(glob)) return true;
  let places = [glob.startsWith('/') ? '/' : folder];
  for (const segment of glob.split('/').filter(Boolean)) {
    if (!/[*?[{]/.test(segment)) {
      places = places.map(place => join(place, segment));
      continue;
    }
    const pattern = new RegExp(globRegex(segment, '/').source, 'i');
    // An unclosed `[` is a plain character to bash.
    if (pattern.source === '^$') {
      if (/[*?{]/.test(segment)) return true;
      places = places.map(place => join(place, segment));
      continue;
    }
    const next: string[] = [];
    for (const place of places) {
      const names = await readdir(place).catch((error: NodeJS.ErrnoException) =>
        error.code === 'ENOENT' || error.code === 'ENOTDIR' ? [] : null
      );
      if (names === null) return true;
      next.push(...names.filter(name => pattern.test(`/${name}`)).map(name => join(place, name)));
    }
    if (next.length > MAX_EXPANSIONS) return true;
    places = next;
  }
  for (const place of places) if (await stat(place).catch(() => null)) return true;
  return false;
}

/** At most this many spellings of one word, as variables with several values multiply. Above what one glob can match. */
const MAX_EXPANSIONS = 256;

/** The variables `text` names as `$NAME` or `${NAME}`. */
const variablesIn = (text: string): string[] =>
  [...text.matchAll(/\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*)/g)].map(match => match[1] ?? match[2] ?? '');

/**
 * `text` with each `$NAME` or `${NAME}` replaced by the values `bindings` follows; none when any cannot be followed.
 * `cut` when there are more spellings than are listed.
 */
function expandBound(
  text: string,
  bindings: ReadonlyMap<string, string[] | null>
): { spellings: string[]; cut: boolean } {
  if (text.includes('`') || text.includes('$(')) return { spellings: [], cut: false };
  let cut = false;
  let spellings = [text];
  for (;;) {
    const reference = /\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*)/.exec(spellings[0] ?? '');
    if (!reference) break;
    const values = bindings.get(reference[1] ?? reference[2] ?? '');
    if (!values) return { spellings: [], cut: false };
    const expanded = spellings.flatMap(spelling => values.map(value => spelling.replace(reference[0], () => value)));
    cut ||= expanded.length > MAX_EXPANSIONS;
    spellings = expanded.slice(0, MAX_EXPANSIONS);
  }
  return { spellings: spellings.filter(spelling => !spelling.includes('$')), cut };
}

/** `$PWD` or `${PWD}` leading a path: the folder the command runs in. */
const PWD_PREFIX = /^(\$PWD|\$\{PWD\})(?=\/|$)/;

/** Variables through which any program finds its programs or reads its config, by folder. */
const REDIRECTING = ['PATH', 'HOME', 'XDG_CONFIG_HOME', 'GIT_DIR'];

/**
 * Each value the script gives a GIT_READS variable anywhere, as an export reaches every git after it; null for one
 * bash decides as it runs (`read NAME`). Names match in any case on Windows, as its environment does.
 */
function gitAssignments(root: Node): Map<string, (string | null)[]> {
  const assigned = new Map<string, (string | null)[]>();
  const windows = process.platform === 'win32';
  for (const { name, value } of scriptVariables(root).set) {
    const key = windows ? name.toUpperCase() : name;
    if (value !== undefined && GIT_READS.includes(key)) assigned.set(key, [...(assigned.get(key) ?? []), value]);
  }
  return assigned;
}

/** A file in a `bin` folder, which bash or git may run by name off PATH. */
const BIN_FOLDER = /[\\/]\.?bin[\\/]/i;

/** Where no file has an execute bit, a file named as a program git runs or with an extension Windows runs. */
const WINDOWS_PROGRAM = /[\\/](git(-[^\\/]*)?|ssh|less|vi|sh|gpg|man)(\.exe)?$|\.(exe|cmd|bat|com)$/i;

export interface SessionScriptRun {
  /** The written files the command runs, as given on the command line. */
  names: string[];
  /** Repositories whose hooks or config this session wrote and the command runs git in. */
  hooks: [string, number][];
  /** Those of `hooks` where the write landed in a hooks folder, so git there runs a hook this session wrote. */
  hookWrites: string[];
  /** Repositories where git reads a program-running setting from a config file this session wrote. */
  configWrites: string[];
  /** True when some of the session's writes were forgotten, so the files may not be its own. */
  untracked: boolean;
  /** Changes whenever one of those files is written again or holds other bytes, so a remembered answer lapses with it. */
  generation: string;
  /**
   * The session-written files the call runs as shell code, hooks git runs included, with the folders each runs from, so
   * their contents can be scanned as a typed command would be. `unlisted` is set when some session code the call runs
   * is not one of these: a file another program interprets, a folder, a value the scan cannot place, or a rewritten
   * hooks folder.
   */
  bodies: { files: SessionScriptBody[]; unlisted: boolean };
  /**
   * The call changes what the programs it starts inherit in a way the scan does not follow (`read`, a loop variable,
   * a builtin outside the harmless list), so git in a repository this session
   * wrote to (`hooks`) may read config or hooks from places the scan did not follow, such as a HOME set by `read`.
   */
  stateChanged: boolean;
}

/** A session-written file a call runs, and how: `shell` read by sh or bash whatever its first line, `direct` executed. */
export interface SessionScriptBody {
  path: string;
  name: string;
  directories: string[];
  runs: 'shell' | 'direct';
  /** A hook git runs, rather than a file the call names. */
  hook?: true;
}

/** How a call runs a file: `other` is an interpreter that is not sh or bash, `unknown` any role the scan cannot name. */
type RunRole = 'shell' | 'direct' | 'other' | 'unknown';

/**
 * The files this session wrote that `command` would execute: as the program, as an operand or
 * input of an interpreter or launcher, or as the config a package manager or test runner reads.
 * Null when none.
 */
export async function sessionScriptRun(
  command: string,
  startDirectory: string,
  sessionId: string | undefined,
  ownWrites: readonly string[] = [],
  /** Files to treat as written in this session without recording them, such as what a script's contents write. */
  assumedWrites: readonly string[] = []
): Promise<SessionScriptRun | null> {
  const found: FoundRuns = new Map();
  const hooks = new Map<string, number>();
  const hookWrites = new Set<string>();
  const configWrites = new Map<string, number>();
  const own = new Set(await Promise.all(ownWrites.map(path => physicalFrom(startDirectory, path))));
  const assumed = new Set(await Promise.all(assumedWrites.map(path => physicalFrom(startDirectory, path))));
  const record = sessionId
    ? ((await sessionRecord(sessionId)) ?? (evicted.has(sessionId) ? forgottenRecord() : null))
    : null;
  if (record === null) return null;
  const notes: ScanNotes = { gitTreeWrite: false, cdUncertain: false, assumed, record };
  await scanScripts(command, startDirectory, found, hooks, own, hookWrites, configWrites, notes);
  if (found.size === 0 && hooks.size === 0 && configWrites.size === 0) return null;
  const stateChanged = await callChangesShellState(command);
  const runs = [...found.values()].filter(run => !run.hook);
  // An answer holds only for the contents it was given for. A run with no file to read that the record cannot date
  // may run any file written since, so its answer lapses with the next write; with none left to date it by, the number
  // never recurs.
  const undated = (): number => Math.max(0, ...record.files.values(), ...record.trees.values()) || ++writes;
  const generations = await Promise.all(
    [...found]
      .filter(([, run]) => !run.hook)
      .map(async ([path, run]) => {
        const hash = run.directories.size > 0 ? await contentsHash(path) : null;
        if (run.generation !== '*') return `${run.generation}${hash === null ? '' : `:${hash}`}`;
        return hash === null ? `*${undated()}` : `*:${hash}`;
      })
  );
  let read = { found, hooks, configWrites, notes };
  if (record.restored.size > 0) {
    read = {
      found: new Map(),
      hooks: new Map(),
      configWrites: new Map(),
      notes: { gitTreeWrite: false, cdUncertain: false, assumed, record: await ownRecord(record) },
    };
    await scanScripts(command, startDirectory, read.found, read.hooks, own, new Set(), read.configWrites, read.notes);
  }
  return {
    names: [...new Set(runs.map(run => run.name))],
    hooks: [...hooks],
    hookWrites: [...hookWrites],
    configWrites: [...configWrites.keys()],
    untracked: runs.some(run => run.generation === '*'),
    generation: [...generations, ...hooks.values(), ...configWrites.values()].join(','),
    bodies: bodiesOf(read, own, stateChanged),
    stateChanged,
  };
}

/** `SessionScriptRun.bodies` from what a scan found. `own`: the files the call itself writes. */
function bodiesOf(
  read: { found: FoundRuns; hooks: Map<string, number>; configWrites: Map<string, number>; notes: ScanNotes },
  own: ReadonlySet<string>,
  stateChanged: boolean
): SessionScriptRun['bodies'] {
  const { found, hooks, configWrites, notes } = read;
  const files: SessionScriptBody[] = [];
  // Git rewriting the work tree matters only to a file found above, whose contents it may replace.
  let unlisted = configWrites.size > 0 || (notes.gitTreeWrite && found.size > 0) || notes.cdUncertain;
  // A file the call itself rewrites before running it would be read here as it was before the call.
  const rewritten = (path: string): boolean => [...own].some(written => isWithin(written, path));
  for (const [path, run] of found) {
    const role = run.roles.size === 1 ? [...run.roles][0] : undefined;
    if ((role === 'shell' || role === 'direct') && run.directories.size > 0 && !rewritten(path)) {
      files.push({
        path,
        name: run.name,
        directories: [...run.directories],
        runs: role,
        ...(run.hook ? { hook: true as const } : {}),
      });
    } else unlisted = true;
  }
  // git there may run hooks or config from places nothing listed, so none of it is read.
  return { files, unlisted: unlisted || (stateChanged && hooks.size > 0) };
}

type FoundRuns = Map<
  string,
  {
    name: string;
    generation: number | '*';
    /** Every way the call was seen to run the file. */
    roles: Set<RunRole>;
    /** The folders the call runs it from. */
    directories: Set<string>;
    /** A hook git runs, listed for its contents only: not one of `names` and outside `generation`. */
    hook?: true;
  }
>;

const inSameDistro = (a: string, b: string): boolean =>
  wslLocation(a)?.distro.toLowerCase() === wslLocation(b)?.distro.toLowerCase();

/** `target` with every symlink followed, except one in a WSL distro other than `base`'s, which would have to be started to look. */
async function physicalFrom(base: string, target: string): Promise<string> {
  if (wslLocation(target) && !inSameDistro(base, target)) return target;
  return hostPhysicalTarget(target).catch(() => target);
}

/** `path` as an operand of a command in `from`, relative to it; by Linux rules in a WSL folder. */
function operandFrom(from: string, path: string): string {
  const base = wslLocation(from);
  const target = base && inSameDistro(from, path) ? parseWslPath(path) : null;
  return base && target ? posix.relative(base.linuxPath, target.linuxPath) : relative(from, path);
}

/** What git reads from a folder: its repository, its config with origins, and the folders it may run hooks from. */
interface GitPlace {
  repository: string;
  settings: GitConfigOrigin[] | null;
  /** The resolved hooks folder (if any), the common dir's `hooks` read from disk, and `.husky`, as physical paths. */
  hooksFolders: string[];
  /** Whether git resolved the hooks folder. */
  resolved: boolean;
  /** The git dir and common dir, from git, else from the `.git` file and `commondir` on disk. */
  gitDirs: string[];
}

/** The git dir and common dir of `repository` read from disk (`.git` folder or `gitdir:` file, then `commondir`). */
async function diskGitDirs(repository: string): Promise<string[]> {
  const dotGit = join(repository, '.git');
  const info = await stat(dotGit).catch(() => null);
  if (!info) return [];
  let gitDir = dotGit;
  if (info.isFile()) {
    const pointer = /^gitdir:\s*(.+)$/m.exec(await readFile(dotGit, 'utf8').catch(() => ''))?.[1]?.trim();
    if (!pointer) return [];
    gitDir = resolve(repository, pointer);
  }
  const common = (await readFile(join(gitDir, 'commondir'), 'utf8').catch(() => null))?.trim();
  return [...new Set([gitDir, common ? resolve(gitDir, common) : gitDir])];
}

/**
 * A bare git dir git finds searching up from `physical` before any folder holding `.git`; null when there is none, or
 * when the shell's git refuses to find one by itself (commandLaunch.ts passes `safe.bareRepository=explicit`).
 */
async function bareGitDir(physical: string): Promise<string | null> {
  const enclosing = await findRepositoryRoot(physical);
  for (let current = physical; current !== enclosing; current = dirname(current)) {
    if (await isGitDirectory(current)) return (await gitRefusesImplicitBare(current)) ? null : current;
    if (dirname(current) === current) return null;
  }
  return null;
}

async function gitPlace(physical: string): Promise<GitPlace> {
  const bare = await bareGitDir(physical);
  if (bare !== null) {
    const settings = await gitConfigOrigins(physical, bare);
    // A `core.hooksPath` in a bare repository is not placed here; any write under its git dir counts instead.
    const placed = settings !== null && !settings.some(setting => setting.key === 'core.hookspath');
    return {
      repository: bare,
      settings,
      hooksFolders: [join(bare, 'hooks')],
      resolved: placed,
      gitDirs: [bare],
    };
  }
  const repository = await repositoryRoot(physical);
  const settings = await gitConfigOrigins(physical);
  const resolvedFolder = await gitHooksFolder(physical, settings);
  const gitDirs = (await gitDirectories(physical))?.filter(Boolean) ?? [];
  const onDisk = await diskGitDirs(repository);
  const dirs = [...new Set([...gitDirs, ...onDisk])];
  const common = onDisk.at(-1) ?? gitDirs.at(-1);
  const folders = [
    ...(resolvedFolder === null ? [] : [resolvedFolder]),
    ...(common === undefined ? [] : [join(common, 'hooks')]),
    join(repository, '.git', 'hooks'),
    join(repository, '.husky'),
  ];
  const physicalOf = (path: string): Promise<string> => hostPhysicalTarget(path).catch(() => path);
  return {
    repository,
    settings,
    hooksFolders: [...new Set(await Promise.all(folders.map(physicalOf)))],
    resolved: resolvedFolder !== null,
    gitDirs: [...new Set(await Promise.all(dirs.map(physicalOf)))],
  };
}

/**
 * The folders git may run hooks from in the repository that holds `path`, which need not exist: `core.hooksPath` where
 * it is set, the common dir's `hooks` and `.husky`, as physical paths. The whole repository when git could not name the
 * folder. `known` keeps the answer for each repository.
 */
export async function gitHooksFolders(path: string, known: Map<string, Promise<string[]>>): Promise<string[]> {
  const physical = await hostPhysicalTarget(path).catch(() => path);
  const repository = (await bareGitDir(physical)) ?? (await findRepositoryRoot(physical));
  if (repository === null) return [];
  let folders = known.get(repository);
  if (!folders) {
    folders = gitPlace(repository).then(({ hooksFolders, resolved }) =>
      resolved ? hooksFolders : [...hooksFolders, repository]
    );
    known.set(repository, folders);
  }
  return folders;
}

/**
 * Whether a script reads the arguments it was given: `$1`, `${2:-x}`, `$@`, `$*`, `${!name}` (which may name one), a
 * `for` with no list, `getopts`, `BASH_ARGV`, or any of them in a script that uses `eval`. Inside one of its own
 * functions these name what the script passed it, so they do not count. True when the script cannot be parsed.
 */
export async function readsArguments(script: string): Promise<boolean> {
  if (/BASH_ARGV|\$\{!|\bgetopts\b/.test(script)) return true;
  if (/\beval\b/.test(script) && /\$\{?(0*[1-9]|[@*])/.test(script)) return true;
  const tree = await parseBash(script);
  if (!tree) return true;
  const inFunction = (node: Node): boolean => {
    for (let at = node.parent; at; at = at.parent) if (at.type === 'function_definition') return true;
    return false;
  };
  try {
    const { rootNode } = tree;
    return (
      rootNode.hasError ||
      rootNode
        .descendantsOfType(['variable_name', 'special_variable_name'])
        .some(name => name !== null && /^(0*[1-9]\d*|[@*])$/.test(name.text) && !inFunction(name)) ||
      rootNode
        .descendantsOfType('for_statement')
        .some(loop => loop !== null && !loop.childForFieldName('value') && !inFunction(loop))
    );
  } finally {
    tree.delete();
  }
}

/**
 * Whether a script runs a program, or hands an interpreter or `source` a script, whose name is built at run time
 * (`bash "$(dirname "$0")/y.sh"`, `bash ./y*.sh`, `~/y.sh`), or that moves to the previous directory (`cd -`,
 * `~-`, `OLDPWD`), so the files it runs cannot be listed. Null when the script cannot be parsed.
 */
export async function runsComputedCode(script: string): Promise<boolean | null> {
  if (/OLDPWD|~-/.test(script)) return true;
  const tree = await parseBash(script);
  if (!tree) return null;
  // Glob, brace and tilde characters expand only outside quotes.
  const expands = (word: string): boolean =>
    /[$`]/.test(word) || /[*?[{~]/.test(word.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, ''));
  try {
    return tree.rootNode.descendantsOfType('command').some(command => {
      if (command === null) return false;
      const tokens = words(command);
      const { start } = skipWrappers(tokens.map(unquote));
      const [executable = '', ...args] = tokens.slice(start);
      if (expands(executable)) return true;
      if (programName(unquote(executable)) === 'cd' && args.some(arg => unquote(arg) === '-')) return true;
      return INTERPRETER.test(programName(unquote(executable))) && args.some(expands);
    });
  } finally {
    tree.delete();
  }
}

/** bash's builtins (3.2 and 5.x): any but `HARMLESS_BUILTINS` may change what a later shell or sourced script runs. */
const BASH_BUILTINS = new Set(
  (
    'alias bg bind break builtin caller cd command compgen complete compopt continue declare dirs disown echo enable ' +
    'eval exec exit export false fc fg getopts hash help history jobs kill let local logout mapfile popd printf ' +
    'pushd pwd read readarray readonly return set shift shopt source suspend test times trap true type typeset ' +
    'ulimit umask unalias unset wait [ : .'
  ).split(' ')
);

/** Builtins that change nothing a later program inherits; `cd` is followed by the scan itself, and `exit` only ends. */
const HARMLESS_BUILTINS = new Set(['cd', 'echo', 'printf', 'test', '[', 'true', 'false', ':', 'pwd', 'wait', 'exit']);

/** Builtins that set only a name they spell out, or none, so what they may change is read off the call's words. */
const NAMING_BUILTINS = new Set(['read', 'break', 'continue', 'return', 'shift']);

/** The `set -o` names a fresh shell does not inherit and that, in a sourced script, can only stop it or trace it. */
const LOCAL_SET_OPTIONS = new Set(['pipefail', 'errexit', 'nounset', 'xtrace']);

/**
 * Whether `set` is given only -e, -u and -x (on or off, clustered or not) and `-o`/`+o` with a name in
 * `LOCAL_SET_OPTIONS`: `set -euo pipefail`, `set +x`. A child shell inherits none of these, and in a sourced script they
 * only stop it early or print a trace (run in bash 3.2 and 5.3). Anything else (allexport, posix, noglob, `--`,
 * positional arguments, a bare `set`) may change what runs later.
 */
function setsOnlyLocalOptions(args: readonly string[]): boolean {
  if (args.length === 0) return false;
  for (let at = 0; at < args.length; at++) {
    const cluster = /^[-+]([eux]*)(o?)$/.exec(args[at]);
    if (!cluster || cluster[0].length < 2) return false;
    if (cluster[2] === 'o' && !LOCAL_SET_OPTIONS.has(args[++at] ?? '')) return false;
  }
  return true;
}

/**
 * The parse-tree node types a fresh call may hold. A type not listed (arithmetic in any form, `[[ ]]`, subscripts,
 * negation, loops over a variable, functions, `unset`, a parse error) keeps the call from being fresh, so a shape
 * the parser or bash handles in a way this file does not model asks instead of being read as plain.
 */
const FRESH_NODE_TYPES = new Set([
  'program',
  'comment',
  'list',
  'pipeline',
  'command',
  'command_name',
  'word',
  'number',
  'raw_string',
  'ansi_c_string',
  'string',
  'string_content',
  'concatenation',
  'simple_expansion',
  'expansion',
  'variable_name',
  'special_variable_name',
  'command_substitution',
  'process_substitution',
  'redirected_statement',
  'file_redirect',
  'file_descriptor',
  'herestring_redirect',
  'heredoc_redirect',
  'heredoc_start',
  'heredoc_body',
  'heredoc_content',
  'heredoc_end',
  'subshell',
  'compound_statement',
  'if_statement',
  'elif_clause',
  'else_clause',
  'while_statement',
  'do_group',
  'case_statement',
  'case_item',
  'extglob_pattern',
  'variable_assignment',
  'declaration_command',
  'test_command',
  'unary_expression',
  'binary_expression',
  'parenthesized_expression',
  'test_operator',
]);

/** The `${...}` tokens that only read a variable: no assignment (`:=`), offset (`:`), transform (`@`) or indirection (`!`). */
const READING_EXPANSION_TOKENS = new Set('${ } :- - :+ + :? ? # ## % %% / // /# /% , ,, ^ ^^'.split(' '));

/** A command or builtin name exactly as typed: no quote, backslash or expansion that could hide which one runs. */
const LITERAL_NAME = /^(?:[A-Za-z0-9_./+-]+|:)$/;

/** Shell keywords the parser can read as a command name (`time read HOME`); none is a plain command. */
const KEYWORD_NAMES = new Set(['time', 'coproc', 'select', 'function', '!', '[[', ']]', '{', '}']);

/** A `[`/`test` operand list that cannot name a variable for bash to evaluate (`-v a[HOME=1]`) or split into one. */
function plainTest(args: readonly string[]): boolean {
  return args.every(arg => !/[$`[]/.test(arg.replace(/\]$/, '')) && !/^-[vR]$/.test(unquote(arg)));
}

/** The builtin a command runs, past `command` and `builtin`; null when a name is not typed as a plain literal. */
function builtinRun(tokens: readonly string[]): { name: string; args: readonly string[] } | null {
  let at = 0;
  for (;;) {
    const word = tokens[at] ?? '';
    if (!LITERAL_NAME.test(word)) return null;
    if (word !== 'command' && word !== 'builtin') return { name: word, args: tokens.slice(at + 1) };
    at++;
    while ((tokens[at] ?? '').startsWith('-')) at++;
  }
}

/** Whether every node in a tree is of a type `FRESH_NODE_TYPES` lists, with only reading `${...}` and `[ ]` forms. */
function onlyFreshNodes(root: Node): boolean {
  // Iterative: a long `[ x -a x -a ... ]` nests deeper than the call stack allows.
  const pending: Node[] = [root];
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    if (!node.isNamed) continue;
    if (!FRESH_NODE_TYPES.has(node.type)) return false;
    const tokens = node.children.filter((child): child is Node => child !== null);
    if (
      node.type === 'expansion' &&
      tokens.some(child => !child.isNamed && !READING_EXPANSION_TOKENS.has(child.type))
    ) {
      return false;
    }
    // The parser reads `$((x=1))` in a here-document or `${x:-...}` as a command substitution of a subshell.
    if (node.type === 'command_substitution' && node.text.startsWith('$((')) return false;
    if (node.type === 'test_command') {
      if (node.child(0)?.type !== '[') return false;
      if (!plainTest(node.text.slice(1).trim().split(/\s+/))) return false;
    }
    pending.push(...tokens);
  }
  return true;
}

/** Whether a declaration only assigns or exports names it spells out, with no attribute (`-i`, `-n`) or computed word. */
function plainDeclaration(node: Node): boolean {
  return node.namedChildren.every(child => {
    if (!child) return true;
    if (child.type === 'variable_assignment') return child.child(0)?.type === 'variable_name';
    return child.type === 'variable_name' || (child.type === 'word' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(child.text));
  });
}

/**
 * Whether a call may change what a shell it starts, or a script it sources, inherits or runs. A call is fresh only
 * when every node in its tree is of a listed type (`FRESH_NODE_TYPES`), every command name is typed as a plain
 * literal, and every builtin it runs is on a short harmless list: an assignment, a function, a loop variable, any
 * other builtin (export, alias, shopt, hash, read, ...), a program named at run time, or a sourced file followed by
 * anything else, as the sourced file may change directory or PATH, all make it not fresh. A session script run in a
 * call that is not fresh is not read as a fresh shell would run it, so its contents are not listed for checking.
 * With `assignments: false`, assignments and declarations that only name what they set are allowed, as the git
 * scan follows those itself (`gitAssignments`).
 */
function changesShellState(root: Node, { assignments = true } = {}): boolean {
  // `{NAME}>file` (bash 4.1+) assigns NAME; the parser reads `{NAME}` as a plain word before the redirect.
  if (/(?<!\$)\{[^{}\s]*\}[<>&]/.test(root.text)) return true;
  if (!onlyFreshNodes(root)) return true;
  if (assignments && root.descendantsOfType(['variable_assignment', 'declaration_command']).length > 0) return true;
  const declarations = root.descendantsOfType('declaration_command').filter((node): node is Node => node !== null);
  if (!declarations.every(plainDeclaration)) return true;
  const commands = root.descendantsOfType('command').filter((command): command is Node => command !== null);
  return commands.some(command => {
    const run = builtinRun(words(command));
    if (run === null || KEYWORD_NAMES.has(run.name)) return true;
    const args = run.args.map(unquote);
    if (run.name === 'source' || run.name === '.') return commands.length > 1;
    if (run.name === 'printf') {
      // `printf -v NAME` assigns; a format built at run time or quoted into `-v` could too.
      const format = run.args[0] ?? '';
      return /^'.*'$/s.test(format) ? unquote(format).startsWith('-') : /^["'\\]*-|[$`]/.test(format);
    }
    if (run.name === 'set') return !setsOnlyLocalOptions(args);
    if (run.name === 'test') return !plainTest(run.args);
    if (run.name === 'wait') return run.args.some(arg => /^[-+$`]/.test(arg));
    return BASH_BUILTINS.has(run.name) && !HARMLESS_BUILTINS.has(run.name);
  });
}

/**
 * Whether a call that changes shell state may change what git reads. A loop, a `[[ ]]`, a negation or a `read` that
 * names no variable git or a shell looks at does not, so git's own config writes there stay plain ones. Any builtin
 * past `NAMING_BUILTINS`, a function, a name built at run time or a parse error may.
 */
function mayChangeGitReads(root: Node): boolean {
  if (root.hasError || root.descendantsOfType(['function_definition', 'ansi_c_string']).length > 0) return true;
  // `$HOME` and `${HOME}` only read; any other mention may set it, as may arithmetic or `${!x:=}` on a computed name.
  const text = root.text.replace(/\$(\w+|\{\w+\})/g, '$').replace(/["'\\]/g, '');
  if (/\b(GIT_\w*|BASH\w*|ENV|IFS)\b/i.test(text) || /\$\{!|\(\([^]*\$|\$\[/.test(text)) return true;
  // Bash evaluates these as arithmetic, which can assign a name a variable's value holds.
  if (/\[\[[^]*\s-(eq|ne|lt|le|gt|ge|v|R)\b|\$\{\w+(\[|@|:[^-+=?])/.test(text)) return true;
  if (GIT_READS.some(name => new RegExp(`\\b${name}\\b`, 'i').test(text))) return true;
  const declarations = root.descendantsOfType('declaration_command').filter((node): node is Node => node !== null);
  if (!declarations.every(plainDeclaration)) return true;
  const commands = root.descendantsOfType('command').filter((command): command is Node => command !== null);
  return commands.some(command => {
    const run = builtinRun(words(command));
    if (run === null || KEYWORD_NAMES.has(run.name)) return true;
    if (run.name === 'read') return run.args.some(arg => /[$`]/.test(arg));
    if (run.name === 'printf')
      return run.args.some(arg => unquote(arg).startsWith('-')) || /[$`]/.test(run.args[0] ?? '');
    if (run.name === 'set') return !setsOnlyLocalOptions(run.args.map(unquote));
    return BASH_BUILTINS.has(run.name) && !HARMLESS_BUILTINS.has(run.name) && !NAMING_BUILTINS.has(run.name);
  });
}

/** `changesShellState` for state the scan does not follow and git may read: assignments it reads are left out. */
async function callChangesShellState(command: string): Promise<boolean> {
  const tree = await parseBash(command);
  if (!tree) return true;
  try {
    return changesShellState(tree.rootNode, { assignments: false }) && mayChangeGitReads(tree.rootNode);
  } finally {
    tree.delete();
  }
}

/**
 * git subcommands that leave work-tree files as they are. Any other (`checkout <ref> -- <file>`, `stash pop`,
 * `reset --hard`, an alias) may rewrite a session script after its contents were read, and the scan does not
 * report those as writes.
 */
const GIT_KEEPS_WORK_TREE: ReadonlySet<string> = new Set(
  (
    'status log diff show rev-parse rev-list branch ls-files ls-tree ls-remote grep blame describe commit push ' +
    'fetch tag shortlog reflog remote cat-file for-each-ref show-ref name-rev merge-base count-objects help version'
  ).split(' ')
);

/** The subcommand git's `args` run, past its global options; null when there is none. */
function gitSubcommand(args: readonly string[]): string | null {
  let at = 0;
  while ((args[at] ?? '').startsWith('-')) {
    const option = args[at];
    if (/^(-C|-c|--git-dir|--work-tree|--namespace)$/.test(option)) at += 2;
    else if (/^(--(git-dir|work-tree|namespace)=.*|--no-pager|--no-optional-locks|-p|--paginate|-P)$/.test(option))
      at++;
    // Any other global option may take the next word as its value (`--attr-source <tree>`).
    else return null;
  }
  return args[at] ?? null;
}

/**
 * Whether a `cd` leaves the folder the rest of the call runs in certain: the first command of the string, joined to
 * the rest by `&&`, given one literal folder that exists. bash goes on past a failed `cd` joined by `;`, keeps a
 * subshell's `cd` to the subshell, and moves to `$OLDPWD` on `cd -`, none of which the scan's folder tracking models.
 */
async function directoryCertain(node: Node, program: string, args: readonly string[], cwd: string): Promise<boolean> {
  if (program !== 'cd' || args.length !== 1 || /^-|[$`~*?[{]/.test(args[0])) return false;
  let at: Node = node;
  for (let parent = at.parent; parent?.type === 'list'; parent = at.parent) {
    if (parent.child(0)?.id !== at.id || parent.child(1)?.type !== '&&') return false;
    at = parent;
  }
  if (at.parent?.type !== 'program' || at.parent.namedChild(0)?.id !== at.id || at.id === node.id) return false;
  const folder = resolveOperand(cwd, unquote(args[0]));
  // A folder bash cannot enter fails the `cd` as surely as a missing one.
  if ((await stat(folder).catch(() => null))?.isDirectory() !== true) return false;
  return access(folder, constants.X_OK).then(
    () => true,
    () => false
  );
}

/**
 * What one `sessionScriptRun` scan notes beyond the files it finds. `gitTreeWrite`: git in the call may rewrite
 * work-tree files, which the scan does not report as writes. `cdUncertain`: the call changes directory in a way the
 * scan cannot be sure of (`directoryCertain`). `assumed`: physical paths to treat as session-written.
 */
interface ScanNotes {
  gitTreeWrite: boolean;
  cdUncertain: boolean;
  assumed: ReadonlySet<string>;
  /** The session's writes the scan reads. */
  record: SessionWrites;
}

/** Adds what `command` runs to `found`, `hooks` and `hookWrites`; a nested `sh -c` string adds to the same maps. */
async function scanScripts(
  command: string,
  startDirectory: string,
  found: FoundRuns,
  hooks: Map<string, number>,
  ownWrites: ReadonlySet<string>,
  hookWrites: Set<string>,
  configWrites: Map<string, number>,
  notes: ScanNotes,
  /** Set when an enclosing call already changes what a shell it starts inherits (`changesShellState`). */
  inherited = false
): Promise<void> {
  const { record } = notes;
  const written = new Map<string, number>(record.files);
  for (const path of notes.assumed) written.set(path, Math.max(0, ...written.values()) + 1);
  const { trees, overflowed } = record;
  if (written.size === 0 && trees.size === 0 && !overflowed) return;
  const tree = await parseBash(command);
  // An unparsable command is already asked about by shellApproval.
  if (!tree) return;

  const { home } = await shellHome(startDirectory);
  let cwd = startDirectory;
  const gitAssigned = gitAssignments(tree.rootNode);
  const inherits = inherited || changesShellState(tree.rootNode);
  // Whether the command being visited starts its programs in a fresh shell state; see `visitCommand`.
  let commandFresh = !inherits;
  const { bindings, globbed } = await literalBindings(tree.rootNode, written.keys(), startDirectory);

  const newestWrite = (): number | '*' => {
    let newest: number | undefined;
    for (const generation of [...written.values(), ...trees.values()]) {
      if (generation > (newest ?? -Infinity)) newest = generation;
    }
    return newest ?? '*';
  };

  const treeGeneration = async (physical: string): Promise<number | undefined> => {
    let newest: number | undefined;
    for (const [tree, generation] of trees) {
      if (isWithin(tree, physical) && generation > (newest ?? -Infinity)) newest = generation;
    }
    return newest !== undefined && (await stat(physical).catch(() => null))?.isFile() ? newest : undefined;
  };

  /** A run reached through a folder or variable, whose contents are never read as one script. */
  const unplaced = () => ({ roles: new Set<RunRole>(['unknown']), directories: new Set<string>() });

  /** Adds a run of files the scan cannot list, any of which this session may have written. */
  const unknownRun = (name: string): void => {
    if (!found.has(name)) found.set(name, { name, generation: '*', ...unplaced() });
  };

  /** Adds a written file or rewritten folder a pattern matches, one of any number, so it is never read as one script. */
  const matchedRun = (path: string, name: string, generation: number): void => {
    const seen = found.get(path);
    if (!seen) found.set(path, { name, generation, ...unplaced() });
    else (seen.hook ? Object.assign(seen, { name, hook: undefined }) : seen).roles.add('unknown');
  };

  // Also resolved from the starting folder, since a `cd` inside a subshell is not undone here.
  /**
   * `skip`: files a candidate may not be, here the files this same call writes. `program`: the word is the program a
   * part runs or an interpreter's script, so a variable in it is followed to the literal values the call gives it.
   * `role`: how the call runs the file, for `SessionScriptRun.bodies`. `pattern`: what a glob in it can say about a
   * forgotten file. A `whole` word is looked up on disk, a `part` cut from a longer word may be any file, and one that
   * is only `read` names none. One that matches a listed write always counts.
   */
  const consider = async (
    raw: string,
    directory: string,
    exact = false,
    skip: ReadonlySet<string> = new Set(),
    program = false,
    role: RunRole = 'unknown',
    pattern: 'whole' | 'part' | 'read' = 'whole'
  ): Promise<void> => {
    const text = expandHome(unquote(raw), home).replace(PWD_PREFIX, '.');
    if (!text) return;
    // A glob whose folder part an expansion or a tilde fills in cannot be placed, so its last segment is matched
    // against the names of the files the session wrote.
    const last = unquote(raw).split('/').pop() ?? '';
    if (/[*?[{]/.test(last) && /[$`]|^~/.test(unquote(raw).slice(0, unquote(raw).length - last.length))) {
      const names = globRegex(last, '/');
      for (const [file, generation] of written) {
        if (!skip.has(file) && names.test(`/${basename(file)}`)) matchedRun(file, text, generation);
      }
      if (overflowed) unknownRun(text);
    }
    if (text.includes('$') || text.includes('`')) {
      if (program) {
        const { spellings, cut } = expandBound(text, bindings);
        for (const value of spellings) await consider(value, directory, exact, skip, false, role);
        if (cut || (overflowed && variablesIn(text).some(name => globbed.has(name)))) unknownRun(text);
      }
      return;
    }
    // A glob or brace word runs every file it can match; each match is a candidate, and so is any file the session
    // wrote under the folder it names, in case the pattern is wider than this reads.
    if (/[*?[{]/.test(text)) {
      for (const base of new Set(exact ? [directory] : [directory, startDirectory])) {
        const paths = globRegex(text, await physicalFrom(base, base));
        for (const [file, generation] of written) {
          if (!skip.has(file) && paths.test(file)) matchedRun(file, text, generation);
        }
        for (const [folder, generation] of trees) {
          if (paths.test(folder) || isWithin(folder, resolve(base, text.replace(/[*?[{].*$/, '')))) {
            matchedRun(folder, text, generation);
          }
        }
      }
      // `{}`, as `xargs -I{}` and `find -exec` take it, is no pattern. A folder change the scan cannot be sure of may
      // move the pattern to files it did not look at.
      if (overflowed && pattern !== 'read' && text !== '{}') {
        // Files this call itself writes may match by the time the pattern runs.
        let mayMatch = pattern === 'part' || notes.cdUncertain || process.platform === 'win32' || ownWrites.size > 0;
        for (const base of new Set(exact ? [directory] : [directory, startDirectory])) {
          mayMatch ||= await globMayMatch(text, base);
        }
        if (mayMatch) unknownRun(text);
      }
      // With no match bash passes the word as written, so it is also read as a literal name.
    }
    for (const base of new Set(exact ? [directory] : [directory, startDirectory])) {
      // A file found only from the starting folder may not be the one the run reads, so its contents are not used.
      const sightingRole = base === directory ? role : 'unknown';
      for (const target of operandTargets(base, text)) {
        const physical = await physicalFrom(base, target);
        if (skip.has(physical)) continue;
        const seen = found.get(physical);
        if (seen) {
          if (seen.hook) Object.assign(seen, { name: text, hook: undefined });
          seen.roles.add(sightingRole);
          seen.directories.add(directory);
          continue;
        }
        const own = written.get(physical);
        const inTree = await treeGeneration(physical);
        const generation = own === undefined ? inTree : Math.max(own, inTree ?? own);
        const alias = generation === undefined ? await linkedGeneration(physical) : undefined;
        const sighting = { roles: new Set([sightingRole]), directories: new Set([directory]) };
        if (generation !== undefined) found.set(physical, { name: text, generation, ...sighting });
        else if (alias !== undefined) found.set(physical, { name: text, generation: alias, ...sighting });
        else if (overflowed && (await stat(physical).catch(() => null))?.isFile()) {
          found.set(physical, { name: text, generation: '*', ...sighting });
        }
      }
    }
  };

  /** Whether the script gives a file the session wrote an execute bit; the bit is not there yet when it is approved. */
  const chmodsWrittenFile = async (): Promise<boolean> => {
    for (const command of tree.rootNode.descendantsOfType('command')) {
      if (command === null) continue;
      const tokens = words(command).map(unquote);
      const at = skipWrappers(tokens).start;
      if (programName(tokens[at] ?? '') !== 'chmod') continue;
      const operands = tokens.slice(at + 1).filter(arg => !/^(--|-[RfvcHLP]+$)/.test(arg) || arg.startsWith('--ref'));
      const [mode = '', ...files] = operands;
      const grants = /^[0-7]{1,4}$/.test(mode)
        ? [...mode].some(digit => Number(digit) % 2 === 1)
        : /[+=][rwXst]*x/.test(mode) || tokens.some(arg => arg.startsWith('--reference'));
      if (!grants) continue;
      for (const file of files) {
        const text = expandHome(file, home);
        if (text.includes('$') || text.includes('`')) return true;
        for (const base of new Set([cwd, startDirectory])) {
          for (const target of operandTargets(base, text)) {
            const physical = await physicalFrom(base, target);
            if (written.has(physical) || (await treeGeneration(physical)) !== undefined) return true;
          }
        }
      }
    }
    return false;
  };

  /** Files the session wrote that have another name, by device and inode, so a hard link to one is that file. */
  let linked: Promise<Map<string, number>> | undefined;
  const linkedGeneration = async (physical: string): Promise<number | undefined> => {
    const info = await stat(physical).catch(() => null);
    if (!info?.isFile() || info.nlink < 2) return undefined;
    linked ??= (async () => {
      const identities = new Map<string, number>();
      for (const [file, generation] of written) {
        const own = await stat(file).catch(() => null);
        if (own?.isFile() && own.nlink > 1) identities.set(`${own.dev}:${own.ino}`, generation);
      }
      return identities;
    })();
    return (await linked).get(`${info.dev}:${info.ino}`);
  };

  // Rewritten folders may hold any program.
  let programs: Promise<boolean> | undefined;
  const wroteProgram = (): Promise<boolean> => {
    programs ??= (async () => {
      if (overflowed || trees.size > 0 || [...written.keys()].some(file => BIN_FOLDER.test(file))) return true;
      if (process.platform === 'win32') return [...written.keys()].some(file => WINDOWS_PROGRAM.test(file));
      for (const file of written.keys()) {
        const info = await stat(file).catch(() => null);
        if (info?.isFile() && (info.mode & 0o111) !== 0) return true;
      }
      return chmodsWrittenFile();
    })();
    return programs;
  };

  /**
   * Adds a written file or rewritten folder at or under `value`, a folder git reads config, hooks or programs from,
   * given as bash passes it. A folder bash fills in may be any the session wrote to, or on PATH any holding a program.
   */
  const considerFolder = async (value: string, directory: string, onPath = false): Promise<void> => {
    // `PATH="$PWD/bin:$PATH"` names a folder under the one git runs in.
    const text = expandHome(value, home).replace(/^(\$PWD|\$\{PWD\}|\$\(\s*pwd\s*\)|`\s*pwd\s*`)(?=\/|$)/, '.');
    if (!text) return;
    if (text.includes('$') || text.includes('`')) {
      if (!found.has(text) && (!onPath || (await wroteProgram())))
        found.set(text, { name: text, generation: newestWrite(), ...unplaced() });
      return;
    }
    for (const base of new Set([directory, startDirectory])) {
      for (const target of operandTargets(base, text)) {
        const physical = await physicalFrom(base, target);
        for (const [file, generation] of written) {
          if (!isWithin(physical, file)) continue;
          const seen = found.get(file);
          // A hook listed for its contents only becomes a run of its own once the call reaches it another way.
          if (seen?.hook) Object.assign(seen, { name: text, hook: undefined }).roles.add('unknown');
          else if (!seen) found.set(file, { name: text, generation, ...unplaced() });
        }
        for (const [tree, generation] of trees) {
          if (!found.has(tree) && (isWithin(physical, tree) || isWithin(tree, physical))) {
            found.set(tree, { name: text, generation, ...unplaced() });
          }
        }
        if (overflowed && !found.has(physical) && (await stat(physical).catch(() => null))?.isDirectory()) {
          found.set(physical, { name: text, generation: '*', ...unplaced() });
        }
      }
    }
  };

  const inputRedirects = (node: Node): string[] => {
    const parent = node.parent;
    if (parent?.type !== 'redirected_statement') return [];
    return parent.namedChildren
      .filter(child => child?.type === 'file_redirect' && child.text.trimStart().startsWith('<'))
      .map(child => child?.childForFieldName('destination')?.text ?? '');
  };

  /** The newest write still recorded, for a check that counts writes the record may have forgotten. */
  const anyWrite = (): number => {
    const newest = newestWrite();
    return newest === '*' ? 0 : newest;
  };

  /** What git reads from a folder, resolved once per repository for this check. */
  const places = new Map<string, Promise<GitPlace>>();
  const placeOf = (physical: string): Promise<GitPlace> => {
    let place = places.get(physical);
    if (!place) places.set(physical, (place = gitPlace(physical)));
    return place;
  };

  /**
   * The newest session write that may be a hook git runs from `place`: a file at or under one of its hooks folders,
   * or a rewritten folder at, under or above one. When git could not resolve the folder, any write under the
   * repository's git dir; when the record forgot writes, any hooks folder that holds a hook. Null for none.
   */
  const hooksFolderWrite = async (place: GitPlace): Promise<[string, number] | null> => {
    const { repository, hooksFolders, resolved, gitDirs } = place;
    if (overflowed) {
      for (const folder of hooksFolders) {
        const names = await readdir(folder).catch(() => []);
        if (names.some(name => !name.endsWith('.sample'))) return [repository, anyWrite()];
      }
    }
    // Outside a repository there is no git dir to fall back on.
    const inGitDir = (path: string): boolean => gitDirs.some(dir => isWithin(dir, path));
    let newest = 0;
    for (const [path, generation] of written) {
      if (hooksFolders.some(folder => isWithin(folder, path)) || (!resolved && inGitDir(path))) {
        newest = Math.max(newest, generation);
      }
    }
    for (const [tree, generation] of trees) {
      const holds = hooksFolders.some(folder => isWithin(folder, tree) || isWithin(tree, folder));
      if (holds || (!resolved && inGitDir(tree))) newest = Math.max(newest, generation);
    }
    return newest > 0 ? [repository, newest] : null;
  };

  /**
   * Lists the hooks this session wrote in `place`'s hooks folders for `SessionScriptRun.bodies`: git runs each as a
   * program from the repository. A rewritten folder, a forgotten write that may be one of them or an unresolved hooks
   * folder lists as unplaced.
   */
  const listHooks = (place: GitPlace, generation: number): void => {
    const { repository, hooksFolders, resolved, gitDirs } = place;
    const inHooks = (path: string): boolean => hooksFolders.some(folder => isWithin(folder, path));
    const forgotHook =
      overflowed &&
      (!resolved ||
        record.forgottenIn === null ||
        [...record.forgottenIn].some(folder => hooksFolders.some(hooks => isWithin(hooks, folder))));
    const unlistable =
      forgotHook ||
      [...trees.keys()].some(tree => hooksFolders.some(folder => isWithin(folder, tree) || isWithin(tree, folder))) ||
      (!resolved &&
        [...written.keys(), ...trees.keys()].some(path => gitDirs.some(dir => isWithin(dir, path)) && !inHooks(path)));
    if (unlistable || !commandFresh) {
      found.set(`${repository}\x00hooks`, { name: repository, generation, hook: true, ...unplaced() });
    }
    for (const [path, fileGeneration] of written) {
      if (!inHooks(path)) continue;
      const seen = found.get(path);
      if (seen) {
        seen.roles.add('direct');
        seen.directories.add(repository);
      } else {
        found.set(path, {
          name: path,
          generation: fileGeneration,
          hook: true,
          roles: new Set(['direct']),
          directories: new Set([repository]),
        });
      }
    }
  };

  /** The session's write of config file `file` that counts as its own (not git's plain write), else 0. */
  const configWrite = async (file: string): Promise<number> => {
    const physical = await hostPhysicalTarget(file).catch(() => file);
    let newest = record.counted.get(physical) ?? 0;
    for (const [tree, treeGeneration] of trees) if (isWithin(tree, physical)) newest = Math.max(newest, treeGeneration);
    return newest;
  };

  /**
   * The newest session write of a config file a program-running setting git reads from `place` comes from. When git
   * cannot list its config, any counted write of the repository's own config files; when the record forgot writes,
   * any program setting from a file in the repository or its git dir, or from any other file but one whose writes are
   * never forgotten (`counted`).
   */
  const configFileWrite = async (place: GitPlace): Promise<[string, number] | null> => {
    const { repository, settings, gitDirs } = place;
    if (settings === null) {
      let newest = 0;
      for (const dir of gitDirs) {
        for (const file of ['config', 'config.worktree']) newest = Math.max(newest, await configWrite(join(dir, file)));
      }
      return newest > 0 || overflowed ? [repository, newest || anyWrite()] : null;
    }
    const files = new Set(
      settings.flatMap(({ key, value, file }) =>
        file !== null && configRunsProgram(key, value ?? undefined) ? [file] : []
      )
    );
    if (overflowed) {
      for (const file of files) {
        const inRepository = isWithin(repository, file) || gitDirs.some(dir => isWithin(dir, file));
        const physical = await hostPhysicalTarget(file).catch(() => file);
        const kept = GIT_CONFIG_FILE.test(physical) && !record.counted.has(FORGOTTEN_CONFIG);
        if (inRepository || !kept) return [repository, anyWrite()];
      }
    }
    let newest = 0;
    for (const file of files) newest = Math.max(newest, await configWrite(file));
    return newest > 0 ? [repository, newest] : null;
  };

  /**
   * Repositories git run from `directories` would run code in that this session may have supplied. A possible hook
   * write (`hooksFolderWrite`) also lands in `hookWrites`, and a written config file a program setting comes from
   * (`configFileWrite`) in `configWrites`. The wider floor, any write the session recorded under a `.git` or `.husky`
   * folder or over a repository (`recordWrite`), includes git's own writes to its config, so it only names the
   * repository.
   */
  const gitHooks = async (directories: string[]): Promise<void> => {
    const add = (target: Map<string, number>, [repository, generation]: [string, number]): void => {
      target.set(repository, Math.max(target.get(repository) ?? 0, generation));
    };
    for (const directory of directories) {
      const physical = await hostPhysicalTarget(directory).catch(() => directory);
      for (const [repository, generation] of record.hooks) {
        if (isWithin(repository, physical)) add(hooks, [repository, generation]);
      }
      const place = await placeOf(physical);
      const folderWrite = await hooksFolderWrite(place);
      if (folderWrite) {
        add(hooks, folderWrite);
        hookWrites.add(folderWrite[0]);
        listHooks(place, folderWrite[1]);
      }
      const fileWrite = await configFileWrite(place);
      if (fileWrite) add(configWrites, fileWrite);
    }
  };

  /** What git, `command` as bash passes it from git on, run from `directory`, reads that the session may have written. */
  const visitGit = async (command: readonly string[], directory: string): Promise<void> => {
    const args = command.slice(1);
    if (!GIT_KEEPS_WORK_TREE.has(gitSubcommand(args) ?? '')) notes.gitTreeWrite = true;
    const named = directoryOptionValues(['git', ...args]).map(value => resolveOperand(directory, value));
    const folders = [directory, ...named];
    await gitHooks(folders);
    for (const value of leadingOptionValues(args, ['-c'])) {
      for (const path of pathsIn(value))
        await consider(path, directory, false, undefined, false, 'unknown', patternOf(value));
    }
    // `rebase -x CMD` runs CMD after each commit it replays, and `bisect run CMD...` at each step.
    const runCommands = args.includes('rebase') ? optionValues(args, ['-x', '--exec']) : [];
    const bisect = args.indexOf('bisect');
    if (bisect !== -1 && args[bisect + 1] === 'run') runCommands.push(args.slice(bisect + 2).join(' '));
    for (const runCommand of runCommands) {
      await scanScripts(runCommand, directory, found, hooks, ownWrites, hookWrites, configWrites, notes, inherits);
    }
    const assigned = (variable: string): (string | null)[] => gitAssigned.get(variable) ?? [];
    // git reads config and hooks from its git dir, runs an editor, pager or askpass the environment names, and
    // finds the programs it runs by name (`man`, `ssh`, `git-<name>`) through PATH, where an empty entry is `.`.
    for (const folder of folders) {
      for (const gitDir of [
        ...optionValues(args, ['--git-dir']),
        ...assigned('GIT_DIR'),
        ...assigned('GIT_COMMON_DIR'),
      ]) {
        await considerFolder(gitDir ?? '$GIT_DIR', folder);
      }
      for (const config of assigned('XDG_CONFIG_HOME')) {
        await considerFolder(config === null ? '$XDG_CONFIG_HOME' : posix.join(config, 'git'), folder);
      }
      for (const program of GIT_PROGRAMS.flatMap(assigned)) {
        for (const path of pathsIn(program ?? ''))
          await consider(path, folder, false, undefined, false, 'unknown', patternOf(program ?? ''));
      }
      for (const value of assigned('PATH')) {
        const entries =
          value === null ? ['$PATH'] : value.split(':').filter(entry => !/^\$(PATH|\{PATH\})$/.test(entry));
        for (const entry of entries) await considerFolder(entry || '.', folder, true);
      }
    }
  };

  let wordsMayRun = false;
  const visitCommand = async (node: Node, piped: boolean): Promise<void> => {
    const tokens = words(node).map(spelled);
    const split = splitString(words(node));
    if (split)
      await scanScripts(split.command, cwd, found, hooks, ownWrites, hookWrites, configWrites, notes, inherits);
    const { start, wrapped, launched, launchers } = skipWrappers(tokens);
    // A wrapper that sets the environment (`env BASH_ENV=f`, `env -S`) changes the shell a program starts in.
    commandFresh = !inherits && !tokens.slice(0, start).some(word => word.includes('=') || programName(word) === 'env');
    // `env -C DIR` runs the command from DIR.
    const from = wrapperEffects(words(node)).folders.reduce(
      (folder, value) => resolveOperand(folder, wordValue(value)),
      cwd
    );
    // A launcher spelled as a path (`./npx`) may be a file this session wrote.
    for (const index of launchers) if (/[/\\]/.test(tokens[index])) await consider(tokens[index], from);
    const [executable, ...args] = tokens.slice(start);
    if (executable === undefined) return;
    const program = basename(executable);
    // Reached through `builtin`/`command` or a wrapper, a folder change is not followed at all.
    const changesFolder = (name: string | undefined): boolean => name === 'cd' || name === 'pushd' || name === 'popd';
    if (
      program === 'popd' ||
      (wrapped && changesFolder(program)) ||
      (program !== builtinRun(tokens.slice(start))?.name && changesFolder(builtinRun(tokens.slice(start))?.name))
    ) {
      notes.cdUncertain = true;
    }
    if (!wrapped && (program === 'cd' || program === 'pushd')) {
      const spelled = expandHome(unquote(args.find(arg => !arg.startsWith('-')) ?? ''), home).replace(PWD_PREFIX, '.');
      const [target, ...others] = spelled.includes('$') ? expandBound(spelled, bindings).spellings : [spelled];
      if (!(await directoryCertain(node, program, args, cwd))) notes.cdUncertain = true;
      // `cd -` goes to $OLDPWD; the folder is kept so the files the call runs are still found (and asked about).
      if (target && target !== '-' && others.length === 0) cwd = resolveOperand(cwd, target);
      return;
    }
    const name = programName(executable);
    // A program an expansion names (`$b x.sh`, `$(echo bash) x.sh`) may be an interpreter: one the call binds to a
    // literal is read as it is, and for the rest an operand that looks runnable counts.
    const unknownProgram = /[$`]/.test(executable);
    const { spellings: bound, cut } = unknownProgram
      ? expandBound(executable, bindings)
      : { spellings: [], cut: false };
    // A bound value may hold options (`bash -e`), so its program is its first word.
    const boundProgram = (value: string): string => programName(value.trim().split(/\s+/)[0] ?? '');
    const interpreted = INTERPRETER.test(name) || bound.some(value => INTERPRETER.test(boundProgram(value)));
    // Only a program that just reads its operands lets them be read as data; any other value is read as if written in place.
    const readsOnly = !cut && bound.length > 0 && bound.every(value => READERS.has(boundProgram(value)));
    if (name === 'git') await visitGit(words(node).map(wordValue).slice(start), from);
    if (name === 'gh' && ghRunsLocalGit(args)) await gitHooks([from]);
    if (name === 'find') {
      const expression = words(node).slice(start + 1);
      const firstTest = expression.findIndex(word => /^[-(!]/.test(word));
      const roots = firstTest === -1 ? expression : expression.slice(0, firstTest);
      for (const run of findActions(expression).runs) {
        const command = run.map(wordValue);
        const at = skipWrappers(command).start;
        const runName = programName(command[at] ?? '');
        if (runName === 'git') await visitGit(command.slice(at), from);
        // What it runs may name a file itself, and an interpreter or a `{}` program runs whatever find reaches.
        // find may run it from another folder (`-execdir`), so its script is not read as run from here.
        await scanScripts(run.join(' '), from, found, hooks, ownWrites, hookWrites, configWrites, notes, true);
        if (INTERPRETER.test(runName) || /[{$`]/.test(command[at] ?? '')) {
          for (const root of roots.length > 0 ? roots : ['.']) await considerFolder(unquote(root), from);
        }
      }
    }
    // `eval` runs its words as a script; one an expansion fills in can be any file's contents, and an alias can turn
    // any later word into an interpreter. Every word of such a call is then read as a file it may run.
    if (name === 'eval') {
      const raw = words(node).slice(start + 1);
      if (raw.some(word => /[$`]/.test(word))) wordsMayRun = true;
      else
        await scanScripts(
          raw.map(wordValue).join(' '),
          from,
          found,
          hooks,
          ownWrites,
          hookWrites,
          configWrites,
          notes,
          inherits
        );
    }
    if (name === 'alias' && args.some(arg => arg.includes('='))) wordsMayRun = true;
    // `hash -p FILE NAME` makes NAME run FILE.
    if (name === 'hash') {
      const given = args.indexOf('-p');
      if (given !== -1 && args[given + 1] !== undefined) await consider(args[given + 1] as string, from);
    }
    const programConsidered = executable.includes('/') || launched || /^["']?\$/.test(executable);
    const directRole = launched ? 'other' : commandFresh ? 'direct' : 'unknown';
    if (programConsidered) await consider(executable, from, false, new Set(), true, directRole);
    const module = /^python[\d.]*$/.test(name) ? leadingOptionValues(args, ['-m'])[0] : undefined;
    const runner = module ?? name;
    if (CONFIGURED_RUNNERS.has(runner) || args.some(arg => CONFIGURED_RUNNERS.has(arg))) {
      for (const value of optionValues(args, ['--config', '-c'])) await consider(value, cwd);
      for (const plugin of optionValues(args, ['-p'])) {
        for (const path of [plugin, `${plugin}.py`, `${plugin.replace(/\./g, '/')}.py`]) await consider(path, cwd);
      }
    }
    // A test runner's operands are test files, which edit-and-rerun loops change all the time.
    const runs = !TEST_RUNNERS.has(runner) && (wrapped || piped || interpreted);
    // A launcher's own tool (`npx prettier src.ts`) only reads its operands; an interpreter runs them.
    const operands = wrapped ? tokens : args;
    // A `-c` string is also scanned as a script below; the files this call writes, which it names as targets, are not runs.
    const inline = SHELLS.test(name) ? shellInlineAt(args) : -1;
    const inlineScript = inline === -1 ? undefined : args[inline + 1];
    // Given inline code, an interpreter reads its other operands as data; the code itself is checked as before.
    const code = inline !== -1 ? inline : inlineCodeAt(name, args);
    const body = code === -1 ? undefined : args[code].includes('=') ? args[code] : args[code + 1];
    if (runs) {
      // An expansion before `-c` may be the script operand (or a flag, with the script after it), which makes the
      // `-c` an argument of that script. Every such word is read as the script, and every operand as a path, as
      // when there is no inline code; the inline code is read on top.
      const expanded = inline > 0 ? args.slice(0, inline).filter(arg => /[$`]/.test(arg)) : [];
      // An interpreter's script is its first operand.
      const script = interpreted && code === -1 ? args.find(arg => !arg.startsWith('-')) : undefined;
      // bash reads its script as shell code whatever the file's first line says, and only when it is the first word
      // after the shell: an option before it can make the shell read other code. `source` and `.` run it in this
      // shell, and look a name with no slash up on PATH first.
      const shellRun =
        script !== undefined &&
        commandFresh &&
        (/^(sh|bash)$/.test(name) ? args[0] === script : /^(source|\.)$/.test(name) && script.includes('/'));
      const role = !/^(sh|bash|source|\.)$/.test(name) ? 'other' : shellRun ? 'shell' : 'unknown';
      for (const word of expanded) await consider(word, from, false, new Set(), true);
      if (script !== undefined) await consider(script, from, false, new Set(), true, role);
      // `timeout 60 rg x src/*.ts`: only when the wrapper's words up to the program are plain, so the reader is the program.
      const readsOperands =
        wrapped &&
        !launched &&
        !piped &&
        /^timeout (-\S+ )*[\d.]+[smhd]? (cat|ls|wc|grep|head|tail|stat|rg) /.test(operands.join(' ')) &&
        !operands.some(word => /^["']?--(pre|hostname-bin)\b/.test(word));
      // Behind a wrapper the program is not reliably the first word, so every word is a candidate.
      for (const word of code === -1 || expanded.length > 0 ? operands : body === undefined ? [] : [body]) {
        // Already considered above in the role it runs in, but for a word an expansion fills in (`$(ls x.sh | head -1)`),
        // whose pieces may still name a file.
        if (!/[$`]/.test(word) && (word === script || (programConsidered && word === executable))) continue;
        // `eval` in the string can run a file it just wrote, which the scan of the string does not find.
        const skip = word === inlineScript && !/\beval\b/.test(word) ? ownWrites : undefined;
        // Inline code that holds no string (`print(d[0] * 3)`) names no file.
        const stringless = word === body && /^(python[\d.]*|node|nodejs)$/.test(name) && !/["'`]/.test(unquote(word));
        const pattern = stringless || readsOperands ? 'read' : word === body ? 'part' : patternOf(word);
        for (const path of pathsIn(word)) {
          await consider(path, from, false, skip, false, 'unknown', pattern);
        }
      }
      for (const target of inputRedirects(node)) await consider(target, cwd);
    }
    // A name bound only to readers (`b=cat; $b x.sh`) reads its operands as data.
    if (unknownProgram && !interpreted && !readsOnly) {
      for (const word of args) {
        for (const path of pathsIn(word)) {
          const mode = (await stat(resolve(from, path)).catch(() => null))?.mode ?? 0;
          if (RUNNABLE_FILE.test(path) || (mode & 0o111) !== 0)
            await consider(path, from, false, undefined, false, 'unknown', patternOf(word));
        }
      }
    }
    if (runs || PROJECT_FILES.has(name)) {
      for (const child of node.namedChildren) {
        if (child?.type !== 'variable_assignment') continue;
        const value = child.childForFieldName('value')?.text ?? '';
        for (const path of pathsIn(value)) {
          await consider(path, from, false, undefined, false, 'unknown', patternOf(value));
        }
      }
    }
    if (inlineScript !== undefined)
      await scanScripts(inlineScript, cwd, found, hooks, ownWrites, hookWrites, configWrites, notes, inherits);
    const project = PROJECT_FILES.get(runner);
    if (project) {
      const named = [...directoryOptionValues(tokens.slice(start)), ...cwdOptionValues(args)];
      for (const directory of [cwd, ...named.map(value => resolveOperand(cwd, value))]) {
        for (const file of project)
          await consider(operandFrom(startDirectory, join(directory, file)), startDirectory, true);
      }
      // pytest also loads a conftest.py from any folder below the one it starts in.
      if (project === PYTEST_FILES) {
        if (overflowed) unknownRun('conftest.py');
        const below = await hostPhysicalTarget(cwd).catch(() => cwd);
        for (const file of written.keys()) {
          if (basename(file) === 'conftest.py' && isWithin(below, file)) {
            await consider(operandFrom(startDirectory, file), startDirectory, true);
          }
        }
      }
    }
    // `$(./x.sh)` and `<(cat x.sh)` run inside the command; a process substitution handed to an interpreter is its script.
    const interprets = wrapped || interpreted;
    for (const substitution of node.descendantsOfType(['command_substitution', 'process_substitution'])) {
      for (const child of substitution?.namedChildren ?? []) {
        if (child) await visit(child, piped || (interprets && substitution?.type === 'process_substitution'));
      }
    }
  };

  const visit = async (node: Node, piped: boolean): Promise<void> => {
    if (node.type === 'command') return visitCommand(node, piped);
    // A file fed down a pipe into an interpreter runs as much as one named on its command line.
    const feedsInterpreter =
      node.type === 'pipeline' &&
      node.namedChildren.some(child => {
        if (child?.type !== 'command') return false;
        const tokens = words(child).map(unquote);
        return splitString(tokens) !== null || INTERPRETER.test(programName(tokens[skipWrappers(tokens).start] ?? ''));
      });
    for (const child of node.namedChildren) if (child) await visit(child, piped || feedsInterpreter);
  };

  try {
    // A variable pointed into a folder or file this session wrote hands what it holds to every program after it.
    for (const variable of REDIRECTING) {
      for (const value of gitAssigned.get(variable) ?? []) {
        // Set by `read`, a loop or arithmetic: bash decides the value as it runs, so it may name any folder. Not read
        // through expandHome, which would turn `$HOME` into the real home.
        if (value === null) {
          if (variable !== 'PATH' || (await wroteProgram())) {
            found.set(`$${variable}`, { name: `$${variable}`, generation: newestWrite(), ...unplaced() });
          }
          continue;
        }
        const entries =
          variable !== 'PATH' || value === null
            ? [value ?? `$${variable}`]
            : value.split(':').filter(entry => !/^\$(PATH|\{PATH\})$/.test(entry));
        for (const entry of entries) await considerFolder(entry || '.', startDirectory, variable === 'PATH');
      }
    }
    // A trace prompt runs the commands in it for every traced line, so one an expansion fills in or that holds a
    // substitution is read as a script of its own.
    for (const { name, value } of scriptVariables(tree.rootNode).set) {
      if (name !== 'PS4' || (typeof value === 'string' && !/[$`]/.test(value))) continue;
      if (typeof value === 'string') {
        await scanScripts(value, startDirectory, found, hooks, ownWrites, hookWrites, configWrites, notes, true);
      }
      found.set('$PS4', { name: '$PS4', generation: newestWrite(), ...unplaced() });
    }
    await visit(tree.rootNode, false);
    if (wordsMayRun) {
      for (const word of tree.rootNode.descendantsOfType(['word', 'string', 'raw_string', 'concatenation'])) {
        for (const path of pathsIn(word?.text ?? ''))
          await consider(path, cwd, false, undefined, false, 'unknown', patternOf(word?.text ?? ''));
      }
    }
  } finally {
    tree.delete();
  }
}
