import { basename } from 'node:path';
import { listedSetting } from './gitTable';
import { configRunsProgram } from './shellScan';

/**
 * What a call's own words make git run: program-running config given on git's command line, in its environment or by a
 * `git config` part beside another git part. Outside the full sandbox that program runs with the network and the
 * user's logins, so shellApproval asks (`git-session-program`); the config files a session wrote are checked at run
 * time in sessionScripts.ts (`sessionScriptRun`'s `configWrites`).
 */

/** gh commands that run git in the local repository (or clone into a folder under the working one), so its hooks run. */
const GH_LOCAL_GIT: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['pr', new Set(['checkout', 'create', 'merge'])],
  ['repo', new Set(['sync', 'clone'])],
  ['gist', new Set(['clone'])],
]);

/**
 * Whether gh with `args` runs git locally; `repo fork` does only with `--clone`. An option value may sit before the
 * subcommand (`gh pr -R o/r checkout 1`), so any later word counts, which can only add a match.
 */
export function ghRunsLocalGit(args: readonly string[]): boolean {
  const [group, ...rest] = args.filter(arg => !arg.startsWith('-'));
  const commands = GH_LOCAL_GIT.get(group ?? '');
  if (commands && rest.some(word => commands.has(word))) return true;
  return group === 'repo' && rest.includes('fork') && args.some(arg => /^--clone(=(true|1))?$/.test(arg));
}

/** Environment variables that name a program git runs, or config or templates it reads. */
const GIT_PROGRAM_VARIABLE =
  /(^|[^A-Za-z0-9_])(GIT_SSH_COMMAND|GIT_SSH|GIT_CONFIG_COUNT|GIT_CONFIG_KEY_\d+|GIT_CONFIG_VALUE_\d+|GIT_CONFIG_PARAMETERS|GIT_CONFIG_GLOBAL|GIT_CONFIG_SYSTEM|GIT_EXTERNAL_DIFF|GIT_PAGER|GIT_EDITOR|GIT_SEQUENCE_EDITOR|GIT_ASKPASS|GIT_PROXY_COMMAND|GIT_EXEC_PATH|GIT_TEMPLATE_DIR)\+?=/;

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

/**
 * The program-running setting the call's own words give git, by name; null when they give none. `gitConfigKey` is the
 * key a `git config` part of the call sets when it runs a program (ShellScan.gitProgram).
 */
export function gitOwnProgram(parts: readonly Part[], script: string, gitConfigKey: string | null): string | null {
  const gitParts = parts.filter(part => runsLocalGit(written(part)));
  if (gitParts.length === 0) return null;
  const variable = GIT_PROGRAM_VARIABLE.exec(script)?.[2];
  if (variable) return variable;
  for (const part of gitParts) {
    const parsed = partProgram(written(part));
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
  return gitConfigKey !== null && gitParts.length > 1 ? gitConfigKey : null;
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
export function gitWritesArePlain(parts: readonly Part[], script: string, gitConfigKey: string | null): boolean {
  if (gitConfigKey !== null || gitOwnProgram(parts, script, null) !== null) return false;
  return parts.every(part => {
    if (part.readOnly) return true;
    if (!runsLocalGit(written(part))) return false;
    const parsed = partProgram(written(part));
    const words = parsed?.args ?? [];
    const at = words.findIndex(word => !word.startsWith('-'));
    return parsed?.program !== 'git' || words[at] !== 'config' || plainGitConfig(words.slice(at + 1));
  });
}
