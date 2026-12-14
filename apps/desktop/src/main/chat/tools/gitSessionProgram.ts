import { basename } from 'node:path';
import { listedSetting } from './gitTable';
import { configRunsProgram } from './shellScan';

/**
 * What a call's own words make git run: program-running config given on git's command line, in its environment or by a
 * `git config` part beside another git part. shellApproval asks for it outside the full sandbox
 * (`session-code-outside`); the config files a session wrote are checked when git runs in sessionScripts.ts
 * (`sessionScriptRun`'s `configWrites`).
 */

/** gh commands that run git in the local repository (or clone into a folder under the working one), so its hooks run. */
const GH_LOCAL_GIT: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['pr', new Set(['checkout', 'create', 'merge'])],
  ['repo', new Set(['sync', 'clone'])],
  ['gist', new Set(['clone'])],
]);

/** gh commands that run git locally only with one of these options, by group and command. */
const GH_LOCAL_GIT_WITH: ReadonlyArray<{ group: string; command: string; option: RegExp }> = [
  { group: 'repo', command: 'fork', option: /^--clone(=(true|1))?$/ },
  // Deletes the local branch, checking out the default one.
  { group: 'pr', command: 'close', option: /^(-d|--delete-branch(=(true|1))?)$/ },
  { group: 'issue', command: 'develop', option: /^(-c|--checkout(=(true|1))?)$/ },
  { group: 'repo', command: 'create', option: /^(-s|--source|--source=.*|-c|--clone(=(true|1))?|--push(=(true|1))?)$/ },
];

/**
 * Whether gh with `args` runs git locally. An option value may sit before the subcommand (`gh pr -R o/r checkout 1`),
 * so any later word counts, which can only add a match.
 */
export function ghRunsLocalGit(args: readonly string[]): boolean {
  const [group, ...rest] = args.filter(arg => !arg.startsWith('-'));
  const commands = GH_LOCAL_GIT.get(group ?? '');
  if (commands && rest.some(word => commands.has(word))) return true;
  return GH_LOCAL_GIT_WITH.some(
    form => form.group === group && rest.includes(form.command) && args.some(arg => form.option.test(arg))
  );
}

/** Environment variables that name a program git runs, or config or templates it reads, on a gh part's own prefix. */
const GIT_PROGRAM_VARIABLE =
  /^(GIT_SSH_COMMAND|GIT_SSH|GIT_CONFIG_COUNT|GIT_CONFIG_KEY_\d+|GIT_CONFIG_VALUE_\d+|GIT_CONFIG_PARAMETERS|GIT_CONFIG_GLOBAL|GIT_CONFIG_SYSTEM|GIT_EXTERNAL_DIFF|GIT_PAGER|GIT_EDITOR|GIT_SEQUENCE_EDITOR|GIT_ASKPASS|GIT_PROXY_COMMAND|GIT_EXEC_PATH|GIT_TEMPLATE_DIR)\+?=/;

/** The program variable a gh part's own `VAR=` prefix hands the git it runs, else null. */
function ghPrefixVariable(text: string): string | null {
  for (const word of text.trim().split(/\s+/)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(word)) return null;
    const variable = GIT_PROGRAM_VARIABLE.exec(word)?.[1];
    if (variable) return variable;
  }
  return null;
}

const unquoted = (word: string): string => word.replace(/^(['"])(.*)\1$/, '$2');

/** A scanned part's words as written: its `text` drops options such as `-c` (ShellCommand.words). */
type Part = { text: string; words?: string; readOnly?: true };
const written = (part: Part): string => part.words ?? part.text;

/** The program a part runs and the words after it, past `VAR=` assignments and `env`, `command` and `exec`. */
function partProgram(text: string): { program: string; args: string[] } | null {
  const words = text.trim().split(/\s+/).filter(Boolean);
  let at = 0;
  while (at < words.length && (/^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(words[at]) || /^(env|command|exec)$/.test(words[at])))
    at++;
  const raw = words[at];
  return raw ? { program: basename(unquoted(raw)), args: words.slice(at + 1).map(unquoted) } : null;
}

/** Whether a part runs git in a local repository: git itself, or a gh command that does (`ghRunsLocalGit`). */
export function runsLocalGit(text: string): boolean {
  const part = partProgram(text);
  return part !== null && (part.program === 'git' || (part.program === 'gh' && ghRunsLocalGit(part.args)));
}

/** The program-running key a git part's leading `-c` or `--config-env` options set, else null. */
function commandLineProgram(args: readonly string[]): string | null {
  for (let at = 0; at < args.length && args[at].startsWith('-'); at++) {
    const arg = args[at];
    let setting: string | undefined;
    let fromEnvironment = false;
    if (arg === '-c' || arg === '--config-env') {
      setting = args[++at];
      fromEnvironment = arg === '--config-env';
    } else if (arg.startsWith('--config-env=')) {
      setting = arg.slice('--config-env='.length);
      fromEnvironment = true;
    } else if (arg.startsWith('-c')) {
      setting = arg.slice(2);
    } else if (/^(-C|--git-dir|--work-tree|--namespace|--exec-path|--super-prefix)$/.test(arg)) {
      at++;
    }
    if (setting === undefined) continue;
    const equals = setting.indexOf('=');
    const key = equals === -1 ? setting : setting.slice(0, equals);
    const value = equals === -1 || fromEnvironment ? undefined : setting.slice(equals + 1);
    if (!configRunsProgram(key, value)) continue;
    // A value gitTable lists runs nothing; one bash fills in may be anything.
    const literal = value !== undefined && !/['"$`\\]/.test(value);
    if (!(literal && listedSetting(key, value))) return key;
  }
  return null;
}

/** What the scan found the call hands git: a `git config` key that runs a program, and program variables git uses. */
export type GitScanSettings = { gitProgram?: string; gitProgramEnvironment?: true };

/**
 * The program-running setting the call's own words give git, by name; null when they give none. A program variable
 * counts where the scan judged git uses it (ShellScan.gitProgramEnvironment), so `GIT_PAGER=cat` or an editor on
 * `git status` does not.
 */
export function gitOwnProgram(parts: readonly Part[], scan: GitScanSettings): string | null {
  const gitParts = parts.filter(part => runsLocalGit(written(part)));
  if (gitParts.length === 0) return null;
  if (scan.gitProgramEnvironment) return 'a git program variable';
  for (const part of gitParts) {
    const parsed = partProgram(written(part));
    if (parsed?.program === 'gh') {
      const variable = ghPrefixVariable(written(part));
      if (variable) return variable;
    }
    if (parsed?.program !== 'git') continue;
    const key = commandLineProgram(parsed.args);
    if (key) return key;
    const words = parsed.args.filter(arg => !arg.startsWith('-'));
    if (
      words[0] === 'remote' &&
      /^(add|set-url)$/.test(words[1] ?? '') &&
      words.some(word => /^['"]?ext::/i.test(word))
    )
      return 'an ext:: remote';
  }
  // A `git config` part changes what a later git part in the same call runs.
  return scan.gitProgram !== undefined && gitParts.length > 1 ? scan.gitProgram : null;
}

/** Whether a `git config` part only reads or sets a key that runs no program, as a plain literal; any other part is not git config. */
function plainGitConfig(args: readonly string[]): boolean {
  if (args.some(arg => /^(-e|--edit|-f|--file|--blob|--system|--global)$/.test(arg) || arg.startsWith('--file=')))
    return false;
  const operands = args.filter(arg => !arg.startsWith('-'));
  if (/^(set|get|unset|get-all|get-regexp|list)$/.test(operands[0] ?? '')) operands.shift();
  const key = operands[0];
  // A key with no value given may be read as one that runs a program (`remote.*.vcs`).
  return key === undefined || (!/['"$`\\]/.test(key) && !configRunsProgram(key, undefined));
}

/**
 * Whether the config writes a call makes are git's own: every part that may write is local git (`runsLocalGit`), the
 * call's words give git no program (`gitOwnProgram`), and any `git config` part touches only a key that runs none.
 * Such a write (`git config user.email`, `git remote add`, tracking a branch) leaves the program settings already in
 * the file as they were, so sessionScripts.ts does not count them as this session's.
 */
export function gitWritesArePlain(parts: readonly Part[], scan: GitScanSettings): boolean {
  if (scan.gitProgram !== undefined || gitOwnProgram(parts, scan) !== null) return false;
  return parts.every(part => {
    if (part.readOnly) return true;
    if (!runsLocalGit(written(part))) return false;
    const parsed = partProgram(written(part));
    const words = parsed?.args ?? [];
    const at = words.findIndex(word => !word.startsWith('-'));
    return parsed?.program !== 'git' || words[at] !== 'config' || plainGitConfig(words.slice(at + 1));
  });
}
