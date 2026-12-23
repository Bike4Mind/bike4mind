import { accessSync, constants, lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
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
/** Characters the shell may read differently from this parser: not tab, space, printable ASCII or a letter or digit of any script (an accented branch name), and globs. */
const DOUBTFUL = /[^\t\x20-\x7e\p{L}\p{M}\p{N}]|[[\]]/u;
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

/** A shell word that is the same text to this parser and to the shell: printable ASCII, no specials, no option. */
const LITERAL_WORD = /^[\x21-\x7e]+$/;
const WORD_SPECIAL = /[|<>`$(){}\\"'*?~!#[\]&;]/;

/** Whether the shell would start in `directory` itself rather than in the physical folder behind a link. */
function isPhysical(directory: string): boolean {
  try {
    return realpathSync(directory) === directory;
  } catch {
    return false;
  }
}

/**
 * Where a `cd` or `git -C` word lands, when that is certain: printable ASCII, not an option, no `..`, and every
 * component an existing real (not symlinked) folder that can be entered, from a start folder that is its own
 * realpath. Otherwise null, and the call is not one of the plain shapes the check reads.
 */
function literalFolder(from: string, word: string, startIsPhysical: boolean): string | null {
  if (!startIsPhysical) return null;
  if (!LITERAL_WORD.test(word) || WORD_SPECIAL.test(word) || /^[-+]/.test(word)) return null;
  let directory = word.startsWith('/') ? '/' : from;
  for (const part of word.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') return null;
    const next = join(directory, part);
    try {
      if (!lstatSync(next).isDirectory()) return null;
      // A folder that cannot be entered would fail the move and any check fetch run in it.
      accessSync(next, constants.X_OK);
    } catch {
      return null;
    }
    directory = next;
  }
  return directory;
}

interface GitPart {
  directory: string;
  sub: string;
  /** Where the subcommand sits in `words`. */
  at: number;
  args: string[];
  words: string[];
  /** A `-C` folder that could not be placed for certain. */
  doubtful: boolean;
}

/** The words of a segment as the shell splits them: on space and tab only, not on any other Unicode whitespace. */
const wordsOf = (segment: string): string[] => segment.split(/[ \t]+/).filter(word => word !== '');

/** Git subcommands before an update that cannot change what it brings in or where it runs. */
const READ_ONLY_GIT = new Set(['fetch', 'status', 'log', 'diff', 'show', 'rev-parse']);
const isReadOnlyGit = (sub: string, args: readonly string[]): boolean =>
  READ_ONLY_GIT.has(sub) || (sub === 'branch' && args.length === 1 && args[0] === '--show-current');

function gitPart(segment: string, from: string, startIsPhysical: boolean): GitPart | null {
  const words = wordsOf(segment);
  if (words[0] !== 'git') return null;
  let directory = from;
  let doubtful = false;
  let at = 1;
  while (words[at] === '-C') {
    const folder = words[at + 1];
    if (folder === undefined) return null;
    const landed = literalFolder(directory, folder, startIsPhysical);
    if (landed === null) doubtful = true;
    else directory = landed;
    at += 2;
  }
  const sub = words[at];
  if (sub === undefined) return null;
  return { directory, sub, at, args: words.slice(at + 1), words, doubtful };
}

/**
 * Reads `command` as a chain of plain parts joined by `&&` or `;`, or null when it holds anything else. Only three
 * shapes are certain enough to check: plain git parts, git parts with `-C <literal folder>`, and exactly one
 * `cd <literal folder>` as the first part, joined by `&&`, before them. A chain of plain parts that is anything else
 * and runs an update comes back `unreadable`, which asks. A part that disqualifies the call does so wherever it sits.
 */
export function readPullCall(
  command: string,
  cwd: string,
  /** Whether the environment the command will get sets CDPATH, which can send a relative `cd` elsewhere. */
  cdpath: boolean = Boolean(process.env.CDPATH)
): PullCall | null {
  if (SHELL_SPECIAL.test(command)) return null;
  if (command.replace(/&&/g, '').includes('&')) return null;
  const pieces = command.split(/(&&|;)/);
  const call: PullCall = { fetches: [], targets: [], directory: cwd, modes: [], unreadable: false };
  const startIsPhysical = isPhysical(cwd);
  let directory = cwd;
  let lastUpdate = -1;
  let lastUpdateEnd = 0;
  let firstForeign = -1;
  let firstUnsafe = -1;
  let disqualified = false;
  let found = false;
  let offset = 0;
  for (let index = 0; index * 2 < pieces.length; index += 1) {
    const segment = pieces[index * 2] as string;
    const joiner = pieces[index * 2 + 1];
    offset += segment.length + (joiner?.length ?? 0);
    const words = wordsOf(segment);
    if (words[0] === 'cd' || words[0] === 'pushd' || words[0] === 'popd') {
      const landed =
        index === 0 &&
        words[0] === 'cd' &&
        words.length === 2 &&
        joiner === '&&' &&
        !(cdpath && !/^(\/|\.\/)/.test(words[1] as string))
          ? literalFolder(directory, words[1] as string, startIsPhysical)
          : null;
      if (landed === null) disqualified = true;
      else directory = landed;
      continue;
    }
    if (changesShellState(segment)) {
      disqualified = true;
      continue;
    }
    const part = gitPart(segment, directory, startIsPhysical);
    if (part === null) {
      if (firstForeign === -1) firstForeign = index;
      continue;
    }
    const { sub, args } = part;
    if (part.doubtful && ['fetch', 'pull', 'merge', 'rebase'].includes(sub)) disqualified = true;
    const updating = sub === 'pull' || sub === 'merge' || sub === 'rebase';
    if (!updating && !isReadOnlyGit(sub, args) && firstUnsafe === -1) firstUnsafe = index;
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
    lastUpdateEnd = offset;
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
  // A step before the update that is not git leaves the call unread, as it always was: it runs under the profile.
  if (firstForeign > -1 && firstForeign < lastUpdate) return null;
  // A git step before the update that can change its branch, upstream, remote or mode would change what the check
  // read; and any character the shell may read differently from this parser, up to the end of the last update,
  // leaves where the call runs uncertain. What follows the last update cannot change how it was read.
  if (firstUnsafe > -1 && firstUnsafe < lastUpdate) disqualified = true;
  if (DOUBTFUL.test(command.slice(0, lastUpdateEnd))) disqualified = true;
  if (disqualified) {
    call.unreadable = true;
    // No check fetch is run in a folder that may be the wrong one.
    call.fetches = [];
  }
  if (call.targets.includes('')) call.unreadable = true;
  return call;
}

/** Builtins and assignments that change the shell's folder or variables, which later git parts are read against. */
function changesShellState(segment: string): boolean {
  const first = wordsOf(segment)[0] ?? '';
  return (
    /^[A-Za-z_][A-Za-z0-9_]*=/.test(first) ||
    ['eval', 'source', '.', 'export', 'unset', 'set', 'exec', 'builtin', 'command'].includes(first)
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
