import { execFile } from 'node:child_process';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import type { SshAliasDescription } from '@shared/hostConnection';
import { parseSshTargetInput, sshTargetDestination } from '@shared/sshTarget';
import { ensurePrivateDirectory } from '../../../host/auth/privateDirectory';
import { findOnPath, resolveUserPath } from '../../chat/tools/userPath';
import type { ProcessSpec } from './processTransport';

/**
 * The only user input that reaches an ssh command line. It must start with a letter or digit, so
 * it can never read as an option, and it is always passed after `--` as well.
 */
export const SSH_ALIAS_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._@-]*$/;
const MAX_ALIAS_LENGTH = 255;

export const isValidSshAlias = (alias: string): boolean =>
  alias.length <= MAX_ALIAS_LENGTH && SSH_ALIAS_PATTERN.test(alias);

export function requireSshAlias(alias: unknown): string {
  if (typeof alias !== 'string' || !isValidSshAlias(alias)) {
    throw new Error(`Not an SSH host alias: ${JSON.stringify(alias)}`);
  }
  return alias;
}

/**
 * Whether `destination` may go on an ssh command line: an alias, or exactly the destination
 * sshTargetDestination builds for a typed target. Neither can start with `-`, and both are passed
 * after `--` as well.
 */
export function isValidSshDestination(destination: string): boolean {
  if (isValidSshAlias(destination)) return true;
  const parsed = parseSshTargetInput(destination);
  return parsed.ok && sshTargetDestination(parsed.target) === destination;
}

export function requireSshDestination(destination: unknown): string {
  if (typeof destination !== 'string' || !isValidSshDestination(destination)) {
    throw new Error(`Not an SSH destination: ${JSON.stringify(destination)}`);
  }
  return destination;
}

/** A fixed string: nothing from the host or the user is interpolated into a remote command. */
export const REMOTE_CONNECT_COMMAND = 'exec "$HOME/.b4m/host/bin/b4m-host" connect';

/** Runs the script that arrives on stdin; the installer's scripts are fixed text (install/remoteScripts.ts). */
export const REMOTE_SCRIPT_COMMAND = 'sh -s';

/**
 * Where Desktop's ssh multiplexing sockets live. Short on purpose: a unix socket path is limited
 * to about 104 bytes on macOS, and `%C` adds 40. Written with `~` so ssh expands it; ssh takes the
 * home directory from the password database, which is what `userInfo().homedir` reads too.
 */
const CONTROL_PATH = '~/.b4m/desktop/cm/%C';
export const controlDirectory = (): string => join(userInfo().homedir, '.b4m', 'desktop', 'cm');

/**
 * Options every Desktop ssh call passes. BatchMode stops ssh from ever prompting, so a host that
 * needs a password or an unknown host key fails with ssh's own message instead of hanging (host
 * keys: hostKeyOptions). The ControlMaster options let a window's connection
 * reuse the control connection's session instead of authenticating again; Windows OpenSSH has no
 * multiplexing, so there they are left out.
 */
export function sshOptions(platform: NodeJS.Platform = process.platform): string[] {
  const options = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=15'];
  options.push('-o', 'ServerAliveCountMax=3');
  if (platform !== 'win32') {
    options.push('-o', 'ControlMaster=auto', '-o', `ControlPath=${CONTROL_PATH}`, '-o', 'ControlPersist=60');
  }
  return options;
}

/**
 * The arguments of `ssh` that run `b4m-host connect` on `destination` (an alias or a typed
 * target, see sshRouteDestination) with stdio as the protocol channel.
 */
export function sshConnectArgs(
  destination: string,
  hostKeys: string[],
  platform: NodeJS.Platform = process.platform
): string[] {
  const valid = requireSshDestination(destination);
  return ['-T', ...sshOptions(platform), ...hostKeys, '--', valid, REMOTE_CONNECT_COMMAND];
}

/** The arguments of `ssh` that run a POSIX shell script, sent on stdin, on `destination`. */
export function sshScriptArgs(
  destination: string,
  hostKeys: string[],
  platform: NodeJS.Platform = process.platform
): string[] {
  const valid = requireSshDestination(destination);
  return ['-T', ...sshOptions(platform), ...hostKeys, '--', valid, REMOTE_SCRIPT_COMMAND];
}

/**
 * How ssh checks host keys on every Desktop run, whatever the user's config says: strictly, so an
 * unknown or changed key always ends the attempt and nothing is ever added to a known_hosts file.
 * The keys ssh accepts are the user's own (their UserKnownHostsFile, left as configured), their
 * global files (`globalFiles`, what `ssh -G` reports, passed back) and Desktop's own
 * (`desktopFiles`, DesktopKnownHosts), which only the user's confirmation in Desktop writes.
 */
export function hostKeyOptions(
  globalFiles: string[],
  desktopFiles: string[],
  platform: NodeJS.Platform = process.platform
): string[] {
  // CheckHostIP and UpdateHostKeys are the two ways ssh writes the user's known_hosts on its own.
  return [
    ...['-o', 'StrictHostKeyChecking=yes', '-o', 'CheckHostIP=no', '-o', 'UpdateHostKeys=no'],
    ...['-o', globalKnownHostsOption(globalFiles, desktopFiles, platform)],
  ];
}

/** `GlobalKnownHostsFile=` with the user's files and then Desktop's own (knownHostsFileList). */
export const globalKnownHostsOption = (
  userFiles: string[],
  desktopFiles: string[],
  platform: NodeJS.Platform = process.platform
): string => `GlobalKnownHostsFile=${knownHostsFileList(userFiles, desktopFiles, platform)}`;

/**
 * A known_hosts option value: the user's files (exactly as `ssh -G` gave them) and then Desktop's
 * own, each quoted so a path with a space stays one file.
 */
export function knownHostsFileList(
  userFiles: string[],
  desktopFiles: string[],
  platform: NodeJS.Platform = process.platform
): string {
  // ssh's option parser reads `\\` inside quotes as one backslash, which would break a UNC path;
  // Windows OpenSSH takes forward slashes. The user's own paths go back exactly as ssh -G gave them.
  const ownFiles = platform === 'win32' ? desktopFiles.map(file => file.replaceAll('\\', '/')) : desktopFiles;
  const files = [...userFiles, ...ownFiles].map(file => {
    if (/["\0\n\r]/.test(file)) throw new Error(`Not a known_hosts path ssh can be given: ${JSON.stringify(file)}`);
    return `"${file}"`;
  });
  return files.join(' ');
}

/** Thrown when there is no ssh on the user's PATH. */
export class SshNotFoundError extends Error {
  constructor() {
    super('No ssh program was found on PATH. Install OpenSSH to connect to other machines.');
    this.name = 'SshNotFoundError';
  }
}

export type SshEnvironment = { ssh: string; env: NodeJS.ProcessEnv };

/** The ssh program and the environment it runs with: the user's terminal PATH, so their ssh and agent setup apply. */
export async function resolveSshEnvironment(): Promise<SshEnvironment> {
  const path = await resolveUserPath();
  const ssh = await findOnPath('ssh', path);
  if (!ssh) throw new SshNotFoundError();
  return { ssh, env: { ...process.env, PATH: path } };
}

/**
 * The environment of an ssh run whose stderr Desktop reads (classifySshFailure): libc's error
 * strings in English. Not used for the long-lived host connection, because ssh forwards LC_* to
 * the machine by default (SendEnv) and its sessions should keep the user's locale.
 */
export const englishMessagesEnv = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({ ...env, LC_ALL: 'C' });

/**
 * What every ssh run needs besides the destination: Desktop's known_hosts files (its own, and a
 * staged one while a key the user confirmed is checked), and the ssh environment when known.
 */
export type SshRunOptions = { knownHostsFiles: string[]; environment?: SshEnvironment };

/** An ssh process with `args`. Creates the multiplexing directory ssh expects to exist. */
async function sshProcess(
  destination: string,
  buildArgs: (destination: string, hostKeys: string[]) => string[],
  options: SshRunOptions,
  shortLived: boolean
): Promise<ProcessSpec> {
  const environment = options.environment ?? (await resolveSshEnvironment());
  const { globalKnownHostsFiles } = await describeHostKeyConfig(destination, environment);
  const args = buildArgs(destination, hostKeyOptions(globalKnownHostsFiles, options.knownHostsFiles));
  if (process.platform !== 'win32') await ensurePrivateDirectory(controlDirectory());
  const env = shortLived ? englishMessagesEnv(environment.env) : environment.env;
  return { command: environment.ssh, args, env, label: destination };
}

/** The process that connects to the host program through `destination` (an alias or a typed target). */
export async function sshSpec(destination: string, options: SshRunOptions): Promise<ProcessSpec> {
  return sshProcess(destination, (valid, hostKeys) => sshConnectArgs(valid, hostKeys), options, false);
}

/** The process that runs one of the installer's scripts through `destination`. */
export async function sshScriptSpec(destination: string, options: SshRunOptions): Promise<ProcessSpec> {
  return sshProcess(destination, (valid, hostKeys) => sshScriptArgs(valid, hostKeys), options, true);
}

/** `ssh -G` output as keyword -> value: one pair per line, keywords lower case, the first one kept. */
function sshGValues(output: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const line of output.split(/\r?\n/)) {
    const match = /^(\S+)\s+(.*)$/.exec(line.trim());
    if (match && !values.has(match[1].toLowerCase())) values.set(match[1].toLowerCase(), match[2]);
  }
  return values;
}

/** Reads `ssh -G` output into what a destination reaches. */
export function parseSshG(alias: string, output: string): SshAliasDescription {
  const values = sshGValues(output);
  const port = Number(values.get('port') ?? '22');
  const set = (keyword: string) => {
    const value = values.get(keyword);
    return value && value.toLowerCase() !== 'none' ? value : undefined;
  };
  const jump = set('proxyjump');
  const command = set('proxycommand');
  const proxy = jump ? `jump ${jump}` : command ? `command ${command}` : undefined;
  return {
    alias,
    hostname: values.get('hostname') ?? alias,
    user: values.get('user') ?? '',
    port: Number.isInteger(port) && port > 0 ? port : 22,
    ...(proxy ? { proxy } : {}),
  };
}

const DESCRIBE_TIMEOUT_MS = 10_000;

/**
 * How ssh checks the host key of a destination: the host and port it reaches, the user's own and
 * global known_hosts files their config gives (`ssh -G` expands `~` and `%` tokens), and whether
 * a ProxyJump or ProxyCommand stands between. `ssh -G` prints paths unquoted, so a known_hosts
 * file whose path has a space is not supported.
 */
export type HostKeyConfig = {
  hostname: string;
  port: number;
  userKnownHostsFiles: string[];
  globalKnownHostsFiles: string[];
  proxy: string | undefined;
};

export function parseHostKeyConfig(destination: string, output: string): HostKeyConfig {
  const values = sshGValues(output);
  const { hostname, port, proxy } = parseSshG(destination, output);
  const files = (keyword: string) =>
    (values.get(keyword) ?? '').split(/\s+/).filter(file => file !== '' && file.toLowerCase() !== 'none');
  return {
    hostname,
    port,
    userKnownHostsFiles: files('userknownhostsfile'),
    globalKnownHostsFiles: files('globalknownhostsfile'),
    proxy,
  };
}

export async function describeHostKeyConfig(destination: string, environment?: SshEnvironment): Promise<HostKeyConfig> {
  return parseHostKeyConfig(destination, await runSshG(destination, environment));
}

/** Resolves `alias` (or any valid destination) the way ssh would, without connecting. */
export async function describeSshHost(alias: string, environment?: SshEnvironment): Promise<SshAliasDescription> {
  return parseSshG(requireSshDestination(alias), await runSshG(alias, environment));
}

async function runSshG(destination: string, environment?: SshEnvironment): Promise<string> {
  const valid = requireSshDestination(destination);
  const { ssh, env } = environment ?? (await resolveSshEnvironment());
  return new Promise<string>((resolve, reject) => {
    execFile(
      ssh,
      ['-G', '--', valid],
      { env, timeout: DESCRIBE_TIMEOUT_MS, encoding: 'utf8', windowsHide: true },
      (error, stdout, stderr) => {
        if (error) reject(new Error(stderr.trim() || error.message));
        else resolve(stdout);
      }
    );
  });
}
