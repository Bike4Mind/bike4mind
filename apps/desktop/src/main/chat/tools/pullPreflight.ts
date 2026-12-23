import { accessSync, constants, lstatSync, realpathSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { branchTracksUpstream, incomingPlaceChanges, pullRebases } from './shellWrites';

/**
 * A call made of plain git parts that bring in commits (`pull`, `fetch`, `merge`, `rebase`), read well enough to
 * check, before it starts, whether the incoming change writes a project place the sandbox profiles deny (shell
 * tools: protectedPlaces.ts). A call that is not of this shape gets no check and runs as it always did.
 */
export interface PullCall {
  /** Each `git fetch` the call runs, or the fetch a `git pull` does, as a command to run first. */
  fetches: string[];
  /** The commits the update parts move to; `@{u}` is the upstream of the checked-out branch. */
  targets: string[];
  /** The folder the update runs in. */
  directory: string;
  /** How each update part brings the commits in: a merge, a rebase, or as the repository's config says (a plain pull). */
  modes: ('merge' | 'rebase' | 'config')[];
  /** Something about the update could not be read, so what it writes is not known. */
  unreadable: boolean;
}

export type PreflightVerdict = { start: true } | { start: false; message: string; asksOnRetry: boolean };

const SHELL_SPECIAL = /[|<>`$(){}\n\\"'*?~!#]/;
/** Characters the shell may read differently from this parser: anything but tab, space and printable ASCII, and globs. */
const DOUBTFUL = /[^\t\x20-\x7e]|[[\]]/;
const REMOTE_OPTIONS = new Set(['-q', '--quiet', '-v', '--verbose', '--prune', '-p', '--tags', '--no-tags']);
const UPDATE_OPTIONS = new Set([
  '--rebase',
  '-r',
  '--no-rebase',
  '--ff',
  '--ff-only',
  '--no-ff',
  '--no-edit',
  '--autostash',
  '--no-autostash',
  '--squash',
  '--no-commit',
  '--commit',
  '--stat',
  '--no-stat',
  '--rebase-merges',
  ...REMOTE_OPTIONS,
]);
const REBASE_OPTION = /^--rebase=(true|false|merges)$/;
/** A step of a merge or rebase already under way, which the approval reads from git's own state. */
const IN_PROGRESS = new Set(['--continue', '--abort', '--skip', '--quit']);
const UPSTREAM = '@{u}';

const quoted = (path: string): string => `'${path.replace(/'/g, `'\\''`)}'`;

/** A folder, and whether the way to it went through a symlink (after which `..` is not a plain join). */
interface Place {
  directory: string;
  viaLink: boolean;
}

/**
 * Walks `word` from `from` one component at a time, as a shell's `cd` or git's `-C` would. Null when where it lands
 * could differ from a plain join: a component that is not an existing folder (the move would fail, or a `..` would
 * be normalized past it), or a `..` after a symlink (the shell goes by the link, git by its target).
 */
function walk(from: Place, word: string): Place | null {
  let { directory, viaLink } = from;
  if (word.startsWith('/')) {
    directory = '/';
    viaLink = false;
  }
  for (const part of word.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (viaLink) return null;
      directory = dirname(directory);
      continue;
    }
    const next = join(directory, part);
    try {
      if (lstatSync(next).isSymbolicLink()) {
        if (!statSync(next).isDirectory()) return null;
        viaLink = true;
      } else if (!lstatSync(next).isDirectory()) {
        return null;
      }
      // A folder that cannot be entered would fail the move and any check fetch run in it.
      accessSync(next, constants.X_OK);
    } catch {
      return null;
    }
    directory = next;
  }
  return { directory, viaLink };
}

interface GitPart {
  directory: string;
  viaLink: boolean;
  sub: string;
  /** Where the subcommand sits in `words`. */
  at: number;
  args: string[];
  words: string[];
  /** A `-C` folder that could not be placed for certain. */
  doubtful: boolean;
}

function gitPart(segment: string, from: Place): GitPart | null {
  const words = segment.trim().split(/\s+/);
  if (words[0] !== 'git') return null;
  let place = from;
  let doubtful = false;
  let at = 1;
  while (words[at] === '-C') {
    const folder = words[at + 1];
    if (folder === undefined) return null;
    const landed = walk(place, folder);
    if (landed === null) doubtful = true;
    else place = landed;
    at += 2;
  }
  const sub = words[at];
  if (sub === undefined) return null;
  return { ...place, sub, at, args: words.slice(at + 1), words, doubtful };
}

/** Reads `command` as a chain of plain parts joined by `&&` or `;`, or null when it holds anything else. */
export function readPullCall(
  command: string,
  cwd: string,
  /** Whether the environment the command will get sets CDPATH, which can send a relative `cd` elsewhere. */
  cdpath: boolean = Boolean(process.env.CDPATH)
): PullCall | null {
  if (SHELL_SPECIAL.test(command)) return null;
  const joined = command.replace(/&&/g, ';');
  if (joined.includes('&')) return null;
  const call: PullCall = { fetches: [], targets: [], directory: cwd, modes: [], unreadable: false };
  // The shell starts in the physical folder, so a start reached through a link is not a plain join either.
  let cursor: Place = { directory: cwd, viaLink: physicalDiffers(cwd) };
  let index = -1;
  let lastUpdate = -1;
  let lastForeign = -1;
  let lastBlind = -1;
  let lastDoubt = -1;
  let otherSeen = false;
  let found = false;
  for (const segment of joined.split(';')) {
    index += 1;
    const moved = changeDirectory(segment, cursor, cdpath);
    if (moved === null) lastBlind = index;
    if (moved !== undefined) {
      if (moved !== null) cursor = moved;
      // A part before the move that can fail would, joined by `&&`, stop the move; the chain was split on both.
      if (moved !== null && otherSeen) lastDoubt = index;
      continue;
    }
    otherSeen = true;
    if (changesShellState(segment)) {
      lastBlind = index;
      continue;
    }
    const part = gitPart(segment, cursor);
    if (part === null) {
      lastForeign = index;
      continue;
    }
    const { sub, args } = part;
    if (part.doubtful && ['fetch', 'pull', 'merge', 'rebase'].includes(sub)) lastDoubt = index;
    if (sub === 'fetch') {
      const own = part.words.slice(part.at);
      call.fetches.push(
        part.directory === cwd ? part.words.join(' ') : ['git', '-C', quoted(part.directory), ...own].join(' ')
      );
      continue;
    }
    if (sub !== 'pull' && sub !== 'merge' && sub !== 'rebase') continue;
    if (args.some(arg => IN_PROGRESS.has(arg))) continue;
    lastUpdate = index;
    call.modes.push(updateMode(sub, args));
    if (found && part.directory !== call.directory) call.unreadable = true;
    if (!found) call.directory = part.directory;
    found = true;
    const positionals = args.filter(arg => !arg.startsWith('-'));
    if (args.some(arg => arg.startsWith('-') && !UPDATE_OPTIONS.has(arg) && !REBASE_OPTION.test(arg))) {
      call.unreadable = true;
    }
    if (sub === 'pull') {
      const [remote, ...refspecs] = positionals;
      if (remote !== undefined) {
        call.fetches.push(['git', '-C', quoted(part.directory), 'fetch', ...positionals].join(' '));
        call.targets.push(refspecs.length === 1 ? 'FETCH_HEAD' : refspecs.length === 0 ? UPSTREAM : '');
      } else {
        call.fetches.push(['git', '-C', quoted(part.directory), 'fetch'].join(' '));
        call.targets.push(UPSTREAM);
      }
    } else {
      call.targets.push(...(positionals.length > 0 ? positionals : [UPSTREAM]));
    }
  }
  if (!found) return null;
  // A step the walk cannot follow, a folder change after another step, or a doubtful character anywhere in a call
  // that updates makes where it runs uncertain, whichever side of the update it sits on: the call asks instead.
  // Plain steps that are not git before the update still leave the call unread, as before.
  const uncertain = lastBlind > -1 || lastDoubt > -1 || DOUBTFUL.test(command);
  if (uncertain) {
    call.unreadable = true;
    // No check fetch is run in a folder that may be the wrong one.
    call.fetches = [];
  } else if (lastForeign > -1 && lastForeign < lastUpdate) {
    return null;
  }
  if (call.targets.includes('')) call.unreadable = true;
  return call;
}

/**
 * A plain `cd <folder>` or `pushd <folder>` that is certain to land where a join says: the place it lands. Null when
 * it cannot be followed (no argument, an option, `-`, a folder the walk cannot place, or a relative word the
 * inherited CDPATH could send elsewhere); undefined when the segment is not a folder change.
 */
function changeDirectory(segment: string, cursor: Place, cdpath: boolean): Place | null | undefined {
  const words = segment.trim().split(/\s+/);
  if (words[0] !== 'cd' && words[0] !== 'pushd') return undefined;
  const [, folder, ...rest] = words;
  if (folder === undefined || rest.length > 0 || folder.startsWith('-') || folder.startsWith('+')) return null;
  if (cdpath && !/^(\/|\.\.?(\/|$))/.test(folder)) return null;
  return walk(cursor, folder);
}

/** Whether the shell would start in a different folder than `directory` names (a link on the way, or no such folder). */
function physicalDiffers(directory: string): boolean {
  try {
    return realpathSync(directory) !== directory;
  } catch {
    return true;
  }
}

/** Builtins and assignments that change the shell's folder or variables, which later git parts are read against. */
function changesShellState(segment: string): boolean {
  const first = segment.trim().split(/\s+/)[0] ?? '';
  return (
    /^[A-Za-z_][A-Za-z0-9_]*=/.test(first) ||
    ['popd', 'eval', 'source', '.', 'export', 'unset', 'set', 'exec'].includes(first)
  );
}

function updateMode(sub: string, args: readonly string[]): 'merge' | 'rebase' | 'config' {
  if (sub === 'rebase') return 'rebase';
  if (sub === 'merge') return 'merge';
  if (args.some(arg => arg === '--rebase' || arg === '-r' || /^--rebase=(true|merges)$/.test(arg))) return 'rebase';
  if (args.some(arg => arg === '--no-rebase' || arg === '--rebase=false' || arg === '--ff-only')) return 'merge';
  return 'config';
}

function blocked(message: string, asksOnRetry: boolean): PreflightVerdict {
  return { start: false, message, asksOnRetry };
}

/**
 * Decides whether the update parts of a call may start, from what the call would bring in. `fetch` runs one git
 * command the way the call itself would run it (same sandbox profile, same network route) and returns its output.
 *
 * This only decides whether to START. The call that follows runs unchanged under the same profile, which stays
 * exactly as strict whatever was found here: a commit that arrives after this check still fails closed. Do not
 * loosen the profile on the strength of this result.
 */
export async function preflightPull(
  call: PullCall,
  fetch: (command: string) => Promise<string>
): Promise<PreflightVerdict> {
  for (const command of call.fetches) {
    const output = await fetch(command);
    if (!/\[exit 0\]/.test(output)) {
      return blocked(
        `Not run: the check fetch \`${command}\` failed, so nothing was changed. Fix the connection and run it again.\n\n${output}`,
        false
      );
    }
  }
  if (call.unreadable) {
    return blocked(
      'Not run: what this call would write could not be read, so nothing was changed. Ask the user whether to go ahead; ' +
        'the same call sent again asks for their approval first.',
      true
    );
  }
  const tracks = call.targets.includes(UPSTREAM) ? await branchTracksUpstream(call.directory) : true;
  if (tracks === null) {
    return blocked(
      'Not run: the branch could not be read, so nothing was changed. The same call sent again asks first.',
      true
    );
  }
  // Without an upstream a bare pull, merge or rebase stops on its own before it writes anything.
  const targets = call.targets.filter(target => target !== UPSTREAM || tracks);
  if (targets.length === 0) return { start: true };
  // A merge writes only what the target changed; a rebase, or a pull whose config cannot be read, also touches local
  // changes and commits, so it is compared whole.
  const configured = call.modes.includes('config') ? await pullRebases(call.directory) : false;
  const rebase = call.modes.includes('rebase') || configured !== false;
  const places = await incomingPlaceChanges(call.directory, targets, rebase);
  if (places === null) {
    return blocked(
      'Not run: what this call would write could not be read, so nothing was changed. Ask the user whether to go ahead; ' +
        'the same call sent again asks for their approval first.',
      true
    );
  }
  if (places.length === 0) return { start: true };
  const shown = places.slice(0, 10).join(', ');
  return blocked(
    `Not run: this call would write ${places.length} file(s) Desktop asks about before they change (${shown}), so ` +
      'nothing was changed. Ask the user whether to go ahead; the same call sent again asks for their approval first.',
    true
  );
}

const asksAgain = new WeakMap<AbortSignal, Set<string>>();
const callKey = (directory: string, command: string): string => `${directory}\0${command}`;

/** Remembers that this exact call must ask when it is sent again in this turn; it only ever adds a card. */
export function rememberMustAsk(signal: AbortSignal, directory: string, command: string): void {
  const kept = asksAgain.get(signal) ?? new Set<string>();
  kept.add(callKey(directory, command));
  asksAgain.set(signal, kept);
}

/** Whether `command` was stopped by the check earlier in the turn that `signal` belongs to. */
export function mustAskAgain(signal: AbortSignal, directory: string, command: string): boolean {
  return asksAgain.get(signal)?.has(callKey(directory, command)) === true;
}
