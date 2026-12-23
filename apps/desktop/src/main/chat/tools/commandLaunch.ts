import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { COMMAND_TAG_ENV } from './commandTree';
import { resolveGitBash } from './gitBash';
import { wslCommand, wslCommandEnv, wslEnvNames, wslLocation } from '../../wsl/wslPath';
import { resolveLoginShellVariables, resolveUserPath } from './userPath';
import { protectedOnlyCommand, sandboxAvailable, sandboxCommand, type SandboxedCommand } from './sandbox';
import type { InstallLaunch } from './sandboxInstalls';
import type { SandboxNetworkLaunch } from './sandboxNetwork';

export const COMMAND_ENV = 'B4M_DESKTOP_COMMAND';
// Set on every command run inside the sandbox; the Desktop test guard reads it.
export const SANDBOX_ENV = 'B4M_DESKTOP_SANDBOX';

/**
 * Git Bash's MSYS runtime re-parses the Windows command line, so the command travels in the environment and
 * the argv stays fixed. Un-exported rather than unset, so `eval` gets the command text alone and errors quote it.
 */
export const WINDOWS_COMMAND_ARGS: readonly string[] = ['-c', `export -n ${COMMAND_ENV}; eval "$${COMMAND_ENV}"`];

export async function launchCommand(
  command: string,
  roots: readonly string[],
  protectedPaths: readonly string[],
  cwd: string,
  options: {
    sandboxed?: boolean;
    guarded?: boolean;
    engineState?: boolean;
    network?: SandboxNetworkLaunch;
    /** A lone `nix shell|develop|run` call (sandboxRouting.ts `nixDaemonCall`): the full profile may reach the Nix daemon. */
    nixDaemon?: boolean;
    /** An npm-family install on the proxy route (sandboxInstalls.ts `installLaunch`): its store and cache folders. */
    install?: InstallLaunch;
  } = {}
): Promise<SandboxedCommand> {
  // Decided before approval by sandboxRouting.ts, which never picks the sandbox for a WSL folder or where it is unavailable.
  if (options.sandboxed) {
    if (!sandboxAvailable()) {
      throw new Error('This command was approved to run in the sandbox, which is unavailable on this machine.');
    }
    return sandboxCommand(command, roots, protectedPaths, options.network, options.nixDaemon, options.install);
  }
  const wsl = wslLocation(cwd);
  // A guarded command runs under a profile that denies writes to protected locations whatever path the command
  // builds. Its approval counted on that profile (sandboxRouting.ts `containsUnreadWrites`), so without it the
  // command does not run.
  if (options.guarded) {
    if (wsl || !sandboxAvailable()) {
      throw new Error(
        'This command was approved to run under the protected-paths profile, which is unavailable here, so it was not run.'
      );
    }
    return protectedOnlyCommand(command, protectedPaths, options.engineState ? 'engine' : 'default', roots);
  }
  if (wsl) {
    // The distro's own bash, so the command gets Linux git, hooks, node_modules and toolchain.
    const enter = wslCommand(wsl, 'bash', []);
    return {
      executable: enter.file,
      args: [...enter.args, '-c', command],
      processTag: randomUUID(),
      wslDistro: wsl.distro,
      cleanup: async () => undefined,
    };
  }
  if (process.platform === 'win32') {
    return {
      executable: await resolveGitBash(),
      args: [...WINDOWS_COMMAND_ARGS],
      env: { [COMMAND_ENV]: command },
      processTag: randomUUID(),
      cleanup: async () => undefined,
    };
  }
  return { executable: '/bin/bash', args: ['-c', command], cleanup: async () => undefined };
}

/** A detached Windows child has no console, and wsl.exe without one exits -1 or drops the output; a WSL command is found by its tag instead. */
export const spawnsDetached = (launch: Pick<SandboxedCommand, 'wslDistro'>): boolean => !launch.wslDistro;

/**
 * What a failed spawn in `cwd` reports. Node blames the shell with ENOENT when it is `cwd` that is missing, and says
 * only ENOTDIR when it is a file; a WSL folder is left unchecked, since a stat of one can block while the distro starts.
 */
export function spawnFailure(
  error: NodeJS.ErrnoException,
  cwd: string,
  launch: Pick<SandboxedCommand, 'wslDistro'>
): Error {
  if (launch.wslDistro) return error;
  if (error.code === 'ENOENT' && !existsSync(cwd)) {
    return new Error(
      `The working folder ${cwd} no longer exists. It may have been moved, renamed or deleted, so the command was not run.`,
      { cause: error }
    );
  }
  if (error.code === 'ENOTDIR' && !isDirectory(cwd)) {
    return new Error(`The working folder ${cwd} is not a directory, so the command was not run.`, { cause: error });
  }
  return error;
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * `env` with `safe.bareRepository=explicit` appended to git's GIT_CONFIG_COUNT entries and to a GIT_CONFIG_PARAMETERS
 * that is set (git reads it last), and the names it set. Command-line scope no repository's config can override.
 */
export function withExplicitBareRepositories(env: NodeJS.ProcessEnv): { env: NodeJS.ProcessEnv; names: string[] } {
  return withGitConfig(env, 'safe.bareRepository', 'explicit');
}

/** `env` with `key=value` appended the same way as `withExplicitBareRepositories`, and the names it set. */
export function withGitConfig(
  env: NodeJS.ProcessEnv,
  key: string,
  value: string
): { env: NodeJS.ProcessEnv; names: string[] } {
  const count = Number.parseInt(env.GIT_CONFIG_COUNT ?? '', 10);
  const next = Number.isInteger(count) && count > 0 ? count : 0;
  const names = ['GIT_CONFIG_COUNT', `GIT_CONFIG_KEY_${next}`, `GIT_CONFIG_VALUE_${next}`];
  const out: NodeJS.ProcessEnv = {
    ...env,
    [names[0] as string]: String(next + 1),
    [names[1] as string]: key,
    [names[2] as string]: value,
  };
  if (env.GIT_CONFIG_PARAMETERS !== undefined) {
    out.GIT_CONFIG_PARAMETERS = [env.GIT_CONFIG_PARAMETERS, `'${key}=${value}'`].filter(Boolean).join(' ');
    names.push('GIT_CONFIG_PARAMETERS');
  }
  return { env: out, names };
}

/** The ssh agent and tmux server a sandboxed command must not reach (see buildProfile in sandbox.ts). */
const SANDBOX_DROPPED_ENV = /^(SSH_AUTH_SOCK|TMUX(_.*)?)$/i;

/** `env` without the variable `name` in any letter case, which a Windows environment treats as one. */
function withoutName(env: NodeJS.ProcessEnv, name: string): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([key]) => key.toUpperCase() !== name));
}

/** What bash runs or defines before the command text: startup files and exported functions, which can replace `cd` or `git`. */
const STARTUP_ENV = /^(BASH_ENV$|ENV$|BASH_FUNC_)/;

function withoutStartupVariables(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const windows = process.platform === 'win32';
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => !STARTUP_ENV.test(windows ? name.toUpperCase() : name))
  );
}

/**
 * The user's own environment, with the PATH and exported variables a terminal would have rather than Finder's.
 * The app's own environment wins over the login shell's, so only what a Finder launch lacks is filled in.
 * Neither passes on its shell startup variables.
 */
export async function commandEnv(launch: SandboxedCommand, extra: NodeJS.ProcessEnv = {}): Promise<NodeJS.ProcessEnv> {
  const app = withoutStartupVariables(process.env);
  if (launch.wslDistro) {
    const crossing: NodeJS.ProcessEnv = { ...app, ...extra, [COMMAND_TAG_ENV]: launch.processTag };
    // Only what WSLENV names into Linux reaches it, so a Windows-side setting that does not cross is not counted on.
    const crossed = new Set(wslEnvNames(crossing).map(name => name.toUpperCase()));
    let counted = crossing;
    for (const name of ['GIT_CONFIG_COUNT', 'GIT_CONFIG_PARAMETERS']) {
      const value = Object.entries(crossing).find(([key]) => key.toUpperCase() === name)?.[1];
      counted = withoutName(counted, name);
      if (crossed.has(name) && value !== undefined) counted[name] = value;
    }
    const bare = withExplicitBareRepositories(counted);
    return wslCommandEnv(bare.env, launch.wslDistro, [...Object.keys(extra), COMMAND_TAG_ENV, ...bare.names]);
  }
  const [login, path] = await Promise.all([resolveLoginShellVariables(), resolveUserPath()]);
  let base: NodeJS.ProcessEnv = {
    ...withoutStartupVariables(login),
    ...app,
    PATH: path,
    ...extra,
    ...launch.env,
  };
  for (const [key, value] of launch.gitConfig ?? []) base = withGitConfig(base, key, value).env;
  let env = withExplicitBareRepositories(base).env;
  if (launch.sandboxed) {
    // Their sockets are outside what the profile lets a command connect to; a tool that would try one is
    // told up front that there is none, rather than failing on the connect.
    env = Object.fromEntries(Object.entries(env).filter(([name]) => !SANDBOX_DROPPED_ENV.test(name)));
    env[SANDBOX_ENV] = '1';
    // A shared turbo cache lies outside the writable folders: read hits from it, write nothing back.
    env.TURBO_CACHE ??= 'local:r';
  }
  if (launch.processTag) env[COMMAND_TAG_ENV] = launch.processTag;
  return env;
}
