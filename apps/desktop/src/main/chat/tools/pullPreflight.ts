import { statSync } from 'node:fs';
import { resolve } from 'node:path';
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

interface GitPart {
  directory: string;
  sub: string;
  args: string[];
  words: string[];
}

function gitPart(segment: string, cwd: string): GitPart | null {
  const words = segment.trim().split(/\s+/);
  if (words[0] !== 'git') return null;
  let directory = cwd;
  let at = 1;
  while (words[at] === '-C') {
    const folder = words[at + 1];
    if (folder === undefined) return null;
    directory = resolve(directory, folder);
    at += 2;
  }
  const sub = words[at];
  return sub === undefined ? null : { directory, sub, args: words.slice(at + 1), words };
}

/** Reads `command` as a chain of plain parts joined by `&&` or `;`, or null when it holds anything else. */
export function readPullCall(command: string, cwd: string): PullCall | null {
  if (SHELL_SPECIAL.test(command)) return null;
  const joined = command.replace(/&&/g, ';');
  if (joined.includes('&')) return null;
  const call: PullCall = { fetches: [], targets: [], directory: cwd, modes: [], unreadable: false };
  let cursor = cwd;
  let index = -1;
  let lastUpdate = -1;
  let lastForeign = -1;
  let lastBlind = -1;
  let found = false;
  for (const segment of joined.split(';')) {
    index += 1;
    const moved = changeDirectory(segment, cursor);
    if (moved === null) lastBlind = index;
    if (moved !== undefined) {
      if (moved !== null) cursor = moved;
      continue;
    }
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
    if (sub === 'fetch') {
      const own = part.words.slice(part.words.indexOf('fetch'));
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
  // A plain `cd` or `pushd` of an existing folder is followed. A step that is not plain git before the update leaves
  // the call unread; one that moved the shell where it cannot be followed makes the call unreadable, so it asks.
  if (lastForeign > -1 && lastForeign < lastUpdate) return null;
  if (lastBlind > -1 && lastBlind < lastUpdate) call.unreadable = true;
  if (call.targets.includes('')) call.unreadable = true;
  return call;
}

/**
 * A plain `cd <folder>` or `pushd <folder>` of an existing folder: the folder it lands in. Null when it cannot be
 * followed (no argument, an option, `-`, a missing folder); undefined when the segment is not a folder change.
 */
function changeDirectory(segment: string, cursor: string): string | null | undefined {
  const words = segment.trim().split(/\s+/);
  if (words[0] !== 'cd' && words[0] !== 'pushd') return undefined;
  const [, folder, ...rest] = words;
  if (folder === undefined || rest.length > 0 || folder.startsWith('-') || folder.startsWith('+')) return null;
  const target = resolve(cursor, folder);
  try {
    return statSync(target).isDirectory() ? target : null;
  } catch {
    return null;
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
