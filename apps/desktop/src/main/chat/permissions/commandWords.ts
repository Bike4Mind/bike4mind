import { basename } from 'node:path';
import { withoutWrappers } from '../tools/shellScan';

/**
 * Word-level readings of one shell sub-command (`ShellCommand.words`), shared by the hard floor
 * (hardFloor.ts) and the judged effects (shellEffects.ts) so the two read a command the same way.
 */

/** A redirect operator on its own (`>`, `2>>`, `&>`), whose target is the next word. */
const REDIRECT_OPERATOR = /^(\d*|&)(>>?|<|>&|<&)$/;
/** A redirect with its target attached (`>out.txt`, `2>/dev/null`). */
const ATTACHED_REDIRECT = /^(\d*|&)(>>?|<|>&|<&)\S/;

export type CommandWords = {
  /** The program a runner launches and its arguments (`npx -y changeset publish` -> `changeset publish`). */
  words: string[];
  /** The words before wrappers such as `nice` or `env X=1` were stepped past. */
  wrapped: string[];
  /** The words as invoked, wrappers stepped past but runners not: `npx -y changeset publish`. */
  invoked: string[];
  /** `invoked` with the quotes left on (read once, for a reader that must tell `env` from `"env"`). */
  literal: string[];
};

/**
 * The command words as run: redirects and leading `VAR=value` assignments dropped, wrappers such as
 * `nice`, `timeout 60` and `env X=1` stepped past (the scan's own reading), quotes stripped. Text is
 * split on whitespace; pass words already split (shellText.ts shellWords) to keep a quoted word whole.
 */
export function commandWords(command: string | readonly string[]): CommandWords {
  const tokens = (typeof command === 'string' ? command.trim().split(/\s+/) : command).filter(word => word.length > 0);
  const kept: string[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    if (REDIRECT_OPERATOR.test(tokens[index])) index += 1;
    else if (!ATTACHED_REDIRECT.test(tokens[index])) kept.push(tokens[index]);
  }
  let start = 0;
  while (start < kept.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(kept[start])) start += 1;
  const wrapped = kept.slice(start).map(unquoted);
  const literal = withoutWrappers(kept.slice(start));
  const rest = literal.map(unquoted);
  if (rest.length > 0) rest[0] = basename(rest[0]);
  let words = rest;
  // A runner may launch another (`npx pnpm exec ...`); a few steps cover any real chain.
  for (let depth = 0; depth < 3; depth += 1) {
    const launched = launchedCommand(words);
    if (launched === null) break;
    words = launched;
  }
  return { words, wrapped, invoked: rest, literal };
}

export const PACKAGE_RUNNERS: ReadonlySet<string> = new Set(['npx', 'pnpx', 'bunx']);
export const RUNNER_MANAGERS: ReadonlySet<string> = new Set(['npm', 'pnpm', 'yarn', 'bun']);
const RUN_SUBCOMMANDS = new Set(['exec', 'dlx', 'x']);

/** Package-manager options that take the next word as their value. */
export const VALUED_PACKAGE_OPTIONS: ReadonlySet<string> = new Set([
  '--filter',
  '-F',
  '--workspace',
  '-w',
  '--cwd',
  '-C',
  '--dir',
  '--prefix',
]);
/** Package-runner options that take the next word as their value (`npx -p pkg tool`). */
export const VALUED_RUNNER_OPTIONS: ReadonlySet<string> = new Set([...VALUED_PACKAGE_OPTIONS, '-p', '--package']);

/**
 * Where a runner call's launched words start, and the manager subcommand that launched them
 * (`exec`, `dlx`, `x`; null for `npx`-style runners), or null when `words` is not a runner call.
 */
export function runnerCall(words: readonly string[]): { subcommand: string | null; start: number } | null {
  const [program] = words;
  let index = 1;
  let subcommand: string | null = null;
  if (RUNNER_MANAGERS.has(program)) {
    while (index < words.length && words[index].startsWith('-')) {
      index += VALUED_PACKAGE_OPTIONS.has(words[index]) ? 2 : 1;
    }
    if (!RUN_SUBCOMMANDS.has(words[index] ?? '')) return null;
    subcommand = words[index];
    index += 1;
  } else if (!PACKAGE_RUNNERS.has(program)) {
    return null;
  }
  while (index < words.length && words[index].startsWith('-')) {
    if (words[index] === '--') {
      index += 1;
      break;
    }
    index += VALUED_RUNNER_OPTIONS.has(words[index]) ? 2 : 1;
  }
  return { subcommand, start: index };
}

/**
 * The words of the tool a package runner launches, or null when `words` is not a runner call:
 * `npx -y changeset publish`, `npx -p pkg tool`, `pnpm --filter app exec ...`, `npm exec -- npm publish`.
 */
function launchedCommand(words: readonly string[]): string[] | null {
  const call = runnerCall(words);
  if (!call || call.start >= words.length) return null;
  return [basename(words[call.start]), ...words.slice(call.start + 1)];
}

export const unquoted = (word: string): string => word.replace(/^(['"])(.*)\1$/, '$2');

/** Arguments that are not options, minus the values of the `valued` options before them. */
export function operands(words: readonly string[], valued: ReadonlySet<string> = new Set()): string[] {
  const out: string[] = [];
  for (let index = 1; index < words.length; index += 1) {
    if (valued.has(words[index])) index += 1;
    else if (!words[index].startsWith('-')) out.push(words[index]);
  }
  return out;
}

const GIT_INFO_OPTIONS: ReadonlySet<string> = new Set(['-h', '--help', '-v', '--version']);

/** The index of git's subcommand in `words`, or -1 when `words` is not a git call that runs one. */
export function gitSubcommandIndex(words: readonly string[]): number {
  if (words[0] !== 'git') return -1;
  // Global options with a value of their own; the subcommand is the first other non-option word.
  const valued = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path']);
  for (let index = 1; index < words.length; index += 1) {
    // git prints help or its version for these and runs no subcommand.
    if (GIT_INFO_OPTIONS.has(words[index])) return -1;
    if (valued.has(words[index])) index += 1;
    else if (!words[index].startsWith('-')) return index;
  }
  return -1;
}

/** The `-X`/`--method` value of a `gh api` call, upper-cased. */
export function ghApiMethod(words: readonly string[]): string | null {
  for (let index = 1; index < words.length; index += 1) {
    const word = words[index];
    if (word === '-X' || word === '--method') return (words[index + 1] ?? '').toUpperCase();
    const joined = /^(?:-X|--method=)(.+)$/.exec(word);
    if (joined) return joined[1].toUpperCase();
  }
  return null;
}

/** `gh` options that take the next word as their value, so a value is not read as a subcommand. */
export const VALUED_GH_OPTIONS: ReadonlySet<string> = new Set(['-R', '--repo', '-b', '--body', '-t', '--title']);

/** Container CLIs that share docker's subcommands. */
export const CONTAINER_CLIS: ReadonlySet<string> = new Set(['docker', 'podman', 'nerdctl']);
