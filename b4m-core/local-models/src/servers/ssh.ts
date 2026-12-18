import { spawn as spawnChild, type ChildProcess } from 'node:child_process';
import { chmod, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Duplex } from 'node:stream';
import { signalTree, trackChild } from '../processTree';
import type { FetchLike } from '../types';
import { createServerFetch, ServerTransportError } from './serverFetch';

/** The far-end port of an SSH server saved before records carried one: Ollama's. */
export const SSH_DEFAULT_PORT = 11434;
/** Where an SSH server's Ollama is reached: loopback on the far end of the stdio forward. */
export const SSH_OLLAMA_URL = sshServerUrl(SSH_DEFAULT_PORT);
export const SSH_CONNECT_TIMEOUT_S = 15;
/** A probe over SSH waits for the connect timeout plus the server's answer. */
export const SSH_PROBE_TIMEOUT_MS = (SSH_CONNECT_TIMEOUT_S + 5) * 1000;

/** The URL requests use for the server on the far end's loopback port `port`. */
export function sshServerUrl(port: number): string {
  return `http://127.0.0.1:${port}`;
}

/** What to do when parseSshPort turns a far-end port down. */
export const SSH_PORT_PROBLEM = 'Enter the port the server listens on, on that machine: a number from 1 to 65535.';

/** A TCP port from 1 to 65535, as a number or digits only; null for anything else. */
export function parseSshPort(value: unknown): number | null {
  const text = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : '';
  if (!/^\d{1,5}$/.test(text)) return null;
  const port = Number(text);
  return port >= 1 && port <= 65_535 ? port : null;
}

// An optional user, then a host name or a Host alias. No option, no spaces, no shell or ssh_config syntax.
const DESTINATION = /^(?:[A-Za-z0-9._][A-Za-z0-9._-]{0,63}@)?[A-Za-z0-9_][A-Za-z0-9._-]{0,252}$/;

/** Why `input` is not a usable SSH destination (`user@host` or a Host alias); null when it is. */
export function sshDestinationProblem(input: string): string | null {
  const value = input.trim();
  if (!value) return 'Enter an SSH destination such as user@host, or a Host alias from your ssh config.';
  if (value.startsWith('-')) return 'An SSH destination cannot start with "-".';
  if (!DESTINATION.test(value)) {
    return 'Enter an SSH destination such as user@host, or a Host alias, using only letters, digits, dots, dashes and underscores.';
  }
  return null;
}

export function parseSshDestination(input: string): string | null {
  return sshDestinationProblem(input) === null ? input.trim() : null;
}

/** A short default name: the host without its user or domain. */
export function suggestSshName(destination: string): string {
  const host = destination.slice(destination.indexOf('@') + 1);
  if (/^[\d.]+$/.test(host)) return host;
  return host.split('.')[0] || host;
}

// What ssh, a ProxyCommand and an agent need. DISPLAY and SSH_ASKPASS stay out so nothing can prompt.
const POSIX_ENV = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'LC_MESSAGES',
  'TMPDIR',
  'XDG_RUNTIME_DIR',
  'SSH_AUTH_SOCK',
  'KRB5CCNAME',
]);
const WINDOWS_ENV = new Set([
  'PATH',
  'PATHEXT',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'USERNAME',
  'USERDOMAIN',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMDATA',
  'TEMP',
  'TMP',
  'SSH_AUTH_SOCK',
]);

/** The ssh child's environment: an allowlist, never the app's own environment with its keys and tokens. */
export function sshChildEnv(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform
): Record<string, string> {
  const windows = platform === 'win32';
  const allowed = windows ? WINDOWS_ENV : POSIX_ENV;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && allowed.has(windows ? key.toUpperCase() : key)) out[key] = value;
  }
  return out;
}

// The host-key options a host app may add (SshSetup.hostKeyOptions). They can widen which known_hosts files ssh
// reads, never relax StrictHostKeyChecking=yes, which comes first and so wins anyway.
const HOST_KEY_OPTION = /^(StrictHostKeyChecking=yes|(GlobalKnownHostsFile|CheckHostIP|UpdateHostKeys)=[^\0\r\n]*)$/;

/**
 * Arguments for one stdio forward to the far end's loopback `port`. Nothing in them can prompt or run a command.
 * Without our own `controlPath` the forward may reuse the user's master but never becomes one: a master
 * started here would end the user's sessions when it exits, or persist with this stripped environment.
 */
export function sshArgs(
  destination: string,
  controlPath: string | null = null,
  platform: NodeJS.Platform = process.platform,
  port: number = SSH_DEFAULT_PORT,
  hostKeyOptions: readonly string[] = []
): string[] {
  const target = parseSshPort(port);
  if (target === null) throw new SshRefusedError(SSH_PORT_PROBLEM);
  const refused = hostKeyOptions.find(value => !HOST_KEY_OPTION.test(value));
  if (refused !== undefined) throw new Error(`Not a host-key option ssh can be given: ${JSON.stringify(refused)}`);
  const option = (value: string) => ['-o', value];
  return [
    ...option('BatchMode=yes'),
    ...option(`ConnectTimeout=${SSH_CONNECT_TIMEOUT_S}`),
    ...option('RemoteCommand=none'),
    ...option('StrictHostKeyChecking=yes'),
    ...option('ForwardAgent=no'),
    ...option('ForwardX11=no'),
    // -W implies this, but a config can override it; a LocalForward must never ride on our master.
    ...option('ClearAllForwardings=yes'),
    ...option('PermitLocalCommand=no'),
    ...option('ServerAliveInterval=15'),
    ...option('ServerAliveCountMax=3'),
    ...hostKeyOptions.flatMap(option),
    ...(controlPath
      ? [...option('ControlMaster=auto'), ...option(`ControlPath=${controlPath}`), ...option('ControlPersist=120')]
      : [...option('ControlMaster=no'), ...(platform === 'win32' ? option('ControlPath=none') : [])]),
    '-W',
    `127.0.0.1:${target}`,
    '--',
    destination,
  ];
}

// sun_path sizes, counting the terminating NUL. Windows OpenSSH has no connection sharing.
const SOCKET_PATH_LIMIT: Partial<Record<NodeJS.Platform, number>> = {
  linux: 108,
  darwin: 104,
  freebsd: 104,
  openbsd: 104,
};
// %C expands to 40 hex characters, and the master first binds that name plus a 17-character suffix.
const CONTROL_NAME_CHARS = 40 + 17;

/** The shared-connection socket under `~/.ssh/b4m`, or null where it would not fit the OS limit. */
export function sharedControlPath(home: string, platform: NodeJS.Platform): { dir: string; option: string } | null {
  const limit = SOCKET_PATH_LIMIT[platform];
  if (!limit) return null;
  const dir = path.posix.join(home, '.ssh', 'b4m');
  if (Buffer.byteLength(dir) + 1 + CONTROL_NAME_CHARS >= limit) return null;
  return { dir, option: '~/.ssh/b4m/%C' };
}

/** Whether `ssh -G` output shows the user's own ControlPath, which then decides sharing instead of ours. */
export function setsControlPath(effectiveConfig: string): boolean {
  return effectiveConfig.split('\n').some(line => {
    const [key, ...rest] = line.trim().split(/\s+/);
    return key?.toLowerCase() === 'controlpath' && rest.join(' ').toLowerCase() !== 'none';
  });
}

/** Needs the user to act: trust a host key, fix a login, or change the server. Shown as Refused. */
export class SshRefusedError extends ServerTransportError {
  constructor(message: string) {
    super(message);
    this.name = 'SshRefusedError';
  }
}

/** The connection did not come up or dropped; a later check may succeed. Shown as Unreachable. */
export class SshConnectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SshConnectionError';
  }
}

/**
 * SSH logged in, but the far end refused the forward to the port: nothing listens there, or (`ambiguous`, over a
 * shared connection, which reports both the same way) its sshd does not allow forwarding.
 */
export class SshForwardRefusedError extends SshConnectionError {
  constructor(
    message: string,
    readonly ambiguous: boolean
  ) {
    super(message);
    this.name = 'SshForwardRefusedError';
  }
}

const NOISE = [/^Warning: Permanently added/i, /^Pseudo-terminal will not be allocated/i];

function lastLine(stderr: string): string | null {
  const lines = stderr
    .split(/\r?\n/)
    .map(line => line.replace(/[^\x20-\x7e]/g, '').trim())
    .filter(line => line && !NOISE.some(pattern => pattern.test(line)));
  const line = lines.at(-1);
  return line ? line.slice(0, 300) : null;
}

/** What ssh's stderr and exit code mean, in words that say what to do. */
export function describeSshFailure(
  stderr: string,
  code: number | null,
  destination: string,
  app = 'Desktop',
  platform: NodeJS.Platform = process.platform,
  port: number = SSH_DEFAULT_PORT
): Error {
  const target = `127.0.0.1:${port}`;
  // A saved port other than Ollama's may run any kind of server, so the advice names none.
  const ollama = port === SSH_DEFAULT_PORT;
  const terminal = `\`ssh ${destination}\``;
  // Windows ssh.exe keeps its own known_hosts and keys, so a WSL terminal does not help, and BatchMode cannot prompt.
  const windows = platform === 'win32';
  const shell = windows ? 'a Windows terminal (PowerShell or Command Prompt, not WSL)' : 'a terminal';
  const connectOnce = `${shell} with ${terminal}`;
  const passphrase = windows
    ? ` ${app} cannot ask for a passphrase, so a key that has one must be loaded into ssh-agent.`
    : '';
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(stderr)) {
    return new SshRefusedError(
      `The host key of ${destination} has changed since this computer last connected. Check why, then connect once from ${connectOnce} to trust the new key.`
    );
  }
  if (/Host key verification failed|host key is known|No .* host key is known/i.test(stderr)) {
    return new SshRefusedError(`Connect once from ${connectOnce} to trust this server's host key.${passphrase}`);
  }
  if (/open failed: connect failed/i.test(stderr)) {
    return new SshForwardRefusedError(
      ollama
        ? `SSH to ${destination} works, but Ollama is not running on it: nothing answers at ${target} there. Start Ollama on that machine.`
        : `SSH to ${destination} works, but nothing answers at ${target} there. Start the model server on that machine, or check its port.`,
      false
    );
  }
  if (/administratively prohibited/i.test(stderr)) {
    return new SshRefusedError(
      `${destination} does not allow SSH port forwarding, which ${app} needs to reach ${ollama ? 'Ollama' : 'a model server'} there. Set AllowTcpForwarding to yes or local in its sshd_config.`
    );
  }
  if (/: Permission denied \(|Too many authentication failures|no more authentication methods/i.test(stderr)) {
    return new SshRefusedError(
      `${destination} refused the SSH login. Check that ${terminal} works in ${shell}. ${app} cannot ask for a password or passphrase, so load a key that has one into ssh-agent with ssh-add.`
    );
  }
  // Over a shared connection ssh reports every refused forward the same way, so name both causes.
  if (/Session open refused by peer|stdio forwarding failed/i.test(stderr)) {
    return new SshForwardRefusedError(
      `SSH to ${destination} works, but it refused the forward to ${target}. Check that ${ollama ? 'Ollama' : 'the model server'} is running there and that its sshd_config allows TCP forwarding (AllowTcpForwarding).`,
      true
    );
  }
  if (/Could not resolve hostname/i.test(stderr)) {
    return new SshConnectionError(`Could not find ${destination}. Check the name, or its HostName in your ssh config.`);
  }
  const line = lastLine(stderr);
  if (line) return new SshConnectionError(`ssh ${destination} failed: ${line}`);
  return new SshConnectionError(`ssh ${destination} stopped (exit code ${code ?? 'unknown'}).`);
}

type Spawn = (
  command: string,
  args: string[],
  options: { env: Record<string, string>; windowsHide: boolean; detached?: boolean }
) => ChildProcess;

/** What a host app resolves before a fetch's first ssh run; each field replaces the matching SshDeps one. */
export interface SshSetup {
  command?: string;
  /** Still filtered by sshChildEnv. */
  env?: Record<string, string | undefined>;
  /** `Keyword=value` options: GlobalKnownHostsFile, CheckHostIP, UpdateHostKeys or StrictHostKeyChecking=yes only. */
  hostKeyOptions?: string[];
}

export interface SshDeps {
  /** The ssh binary; defaults to `ssh` on PATH. */
  command?: string;
  spawn?: Spawn;
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  /** The home ssh expands `~` to, which is the account's, not $HOME. */
  home?: string;
  makeDir?(dir: string): Promise<void>;
  /**
   * Runs once per fetch before its first ssh run (`ssh -G` included); Desktop uses it so model servers check host
   * keys against the same known_hosts files as Remote Connections. A failure fails that request; the next retries.
   * The CLI passes none, so its ssh runs are unchanged.
   */
  setup?(destination: string): Promise<SshSetup>;
}

const STDERR_LIMIT = 8 * 1024;
const CONFIG_LIMIT = 256 * 1024;
export const CONFIG_TIMEOUT_MS = 5_000;

const defaultSpawn: Spawn = (command, args, options) =>
  spawnChild(command, args, { ...options, stdio: ['pipe', 'pipe', 'pipe'] });

/** One `ssh -G` run: `done` gives its output, or null when it fails or is ended; `end` kills it at once. */
interface ConfigRead {
  done: Promise<string | null>;
  end(): void;
}

// chmod as well: mkdir leaves the mode of an existing directory alone.
async function makePrivateDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
}

function accountHome(): string {
  try {
    return os.userInfo().homedir;
  } catch {
    return os.homedir();
  }
}

/** One `ssh -W` process as the socket of one HTTP request. */
class SshForward extends Duplex {
  private stderr = '';
  private idleMs = 0;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly child: ChildProcess,
    describe: (stderr: string, code: number | null) => Error,
    spawnFailed: (error: NodeJS.ErrnoException) => Error
  ) {
    super();
    const { stdout, stderr, stdin } = child;
    stdout?.on('data', (chunk: Buffer) => {
      this.touch();
      if (!this.push(chunk)) stdout.pause();
    });
    // The verdict is at the end, after any debug output from a LogLevel in the user's config.
    stderr?.on('data', (chunk: Buffer) => {
      this.stderr = (this.stderr + chunk.toString('utf8')).slice(-STDERR_LIMIT);
    });
    stdout?.on('error', error => this.destroy(error));
    stderr?.on('error', () => undefined);
    // EPIPE when ssh exits first; the close handler reports why it exited.
    stdin?.on('error', () => undefined);
    child.once('error', error => this.destroy(spawnFailed(error)));
    child.once('close', code => {
      if (this.destroyed) return;
      if (code === 0) this.push(null);
      else this.destroy(describe(this.stderr, code));
    });
  }

  override _read(): void {
    this.child.stdout?.resume();
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.touch();
    const stdin = this.child.stdin;
    if (!stdin || stdin.destroyed) return callback();
    stdin.write(chunk, () => callback());
  }

  override _final(callback: (error?: Error | null) => void): void {
    this.child.stdin?.end();
    callback();
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    clearTimeout(this.idleTimer);
    if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill();
    callback(error);
  }

  // The parts of net.Socket that Node's http client calls.
  setTimeout(ms: number, callback?: () => void): this {
    this.idleMs = ms;
    if (callback) {
      if (ms === 0) this.removeListener('timeout', callback);
      else this.once('timeout', callback);
    }
    this.touch();
    return this;
  }

  setNoDelay(): this {
    return this;
  }

  setKeepAlive(): this {
    return this;
  }

  ref(): this {
    return this;
  }

  unref(): this {
    return this;
  }

  destroySoon(): void {
    if (this.writable) this.end();
    if (this.writableFinished) this.destroy();
    else this.once('finish', () => this.destroy());
  }

  private touch(): void {
    clearTimeout(this.idleTimer);
    if (this.idleMs > 0 && !this.destroyed) {
      this.idleTimer = setTimeout(() => this.emit('timeout'), this.idleMs);
      this.idleTimer.unref?.();
    }
  }
}

export interface SshEndpoint {
  /** Validated with `parseSshDestination`. */
  destination: string;
  /** The far end's loopback port; defaults to SSH_DEFAULT_PORT. Validated with `parseSshPort`. */
  port?: number;
  /** Shown in errors. */
  label: string;
  app?: string;
  /** A server's own credential (an OpenAI-compatible server's --api-key), added as over http; ssh does the login. */
  credentialHeaders?(): Record<string, string> | null;
}

/**
 * Fetch for a model server reached over SSH. Each request runs the system ssh with a stdio forward to the far
 * end's 127.0.0.1:`port`, non-interactively; when the user's ssh config sets no ControlPath, requests share
 * one connection through a short socket under ~/.ssh/b4m.
 */
export function createSshFetch(endpoint: SshEndpoint, deps: SshDeps = {}): FetchLike {
  const destination = parseSshDestination(endpoint.destination);
  const port = parseSshPort(endpoint.port ?? SSH_DEFAULT_PORT);
  const app = endpoint.app ?? 'Desktop';
  let command = deps.command ?? 'ssh';
  const spawn = deps.spawn ?? defaultSpawn;
  const platform = deps.platform ?? process.platform;
  let env = sshChildEnv(deps.env, platform);
  const usable = destination !== null && port !== null;
  let args: string[] = usable ? sshArgs(destination, null, platform, port) : [];
  let prepared: Promise<void> | null = null;
  let configRead: ConfigRead | null = null;
  let waiting = 0;

  const spawnFailed = (error: NodeJS.ErrnoException) =>
    error.code === 'ENOENT'
      ? new SshRefusedError(`${app} could not find the ssh command. Install the OpenSSH client.`)
      : new SshConnectionError(`${app} could not start ssh (${error.code ?? error.message}).`);

  const prepare = async () => {
    if (!usable) return;
    // Before the early returns below: the host-key options apply with or without connection sharing.
    const setup = deps.setup ? await deps.setup(destination) : {};
    if (setup.command) command = setup.command;
    if (setup.env) env = sshChildEnv(setup.env, platform);
    const hostKeyOptions = setup.hostKeyOptions ?? [];
    args = sshArgs(destination, null, platform, port, hostKeyOptions);
    const shared = sharedControlPath(deps.home ?? accountHome(), platform);
    if (!shared) return;
    const read = effectiveConfig(destination);
    configRead = read;
    const config = await read.done;
    if (configRead === read) configRead = null;
    if (config === null || setsControlPath(config)) return;
    try {
      await (deps.makeDir ?? makePrivateDir)(shared.dir);
    } catch {
      return;
    }
    args = sshArgs(destination, shared.option, platform, port, hostKeyOptions);
  };

  // Only setup can reject. Its failure fails the requests waiting on it and clears `prepared` so the next one retries.
  const startPrepare = (): Promise<void> => {
    const run: Promise<void> = prepare().catch((error: unknown) => {
      if (prepared === run) prepared = null;
      const reason = error instanceof Error ? error.message : String(error);
      throw new SshConnectionError(`${app} could not set up ssh for ${destination}: ${reason}`);
    });
    // Every waiting request may have been aborted, leaving no one else to handle the rejection.
    run.catch(() => undefined);
    return run;
  };

  // `ssh -G` prints the configuration ssh would use, without connecting.
  const effectiveConfig = (target: string): ConfigRead => {
    let settle!: (value: string | null) => void;
    const done = new Promise<string | null>(resolve => {
      settle = resolve;
    });
    let child: ChildProcess;
    const group = platform !== 'win32';
    try {
      child = spawn(command, ['-G', '--', target], { env, windowsHide: true, detached: group });
    } catch {
      settle(null);
      return { done, end: () => undefined };
    }
    trackChild(child);
    let settled = false;
    const resolve = (value: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      settle(value);
    };
    // A `Match exec` grandchild can outlive ssh and hold the pipes open, so end its whole group and our pipe ends.
    const end = () => {
      if (settled) return;
      signalTree(child, 'SIGKILL');
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve(null);
    };
    const timer = setTimeout(end, CONFIG_TIMEOUT_MS);
    let out = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      if (out.length < CONFIG_LIMIT) out += chunk.toString('utf8');
    });
    child.stderr?.resume();
    child.stdout?.on('error', () => undefined);
    child.stderr?.on('error', () => undefined);
    child.once('error', () => resolve(null));
    child.once('close', code => resolve(code === 0 ? out : null));
    return { done, end };
  };

  const inner = createServerFetch({
    // As URL spells it, so port 80 (dropped from an origin) still matches.
    origin: new URL(sshServerUrl(port ?? SSH_DEFAULT_PORT)).origin,
    label: endpoint.label,
    app,
    credentialHeaders: () => endpoint.credentialHeaders?.() ?? null,
    connect: () => {
      let child: ChildProcess;
      try {
        // Its own session, so neither ssh nor a ProxyJump hop has a terminal to prompt on.
        child = spawn(command, args, { env, windowsHide: true, detached: platform !== 'win32' });
      } catch (error) {
        const forward = new Duplex({ read() {} });
        process.nextTick(() => forward.destroy(spawnFailed(error as NodeJS.ErrnoException)));
        return forward;
      }
      return new SshForward(
        child,
        (stderr, code) => describeSshFailure(stderr, code, destination as string, app, platform, port as number),
        spawnFailed
      );
    },
  });

  return async (input, init) => {
    if (!destination) throw new SshRefusedError(sshDestinationProblem(endpoint.destination) as string);
    if (port === null) throw new SshRefusedError(SSH_PORT_PROBLEM);
    // An aborted request would still spawn ssh (-G, then -W) before http notices the signal.
    const signal = init?.signal;
    signal?.throwIfAborted();
    const current = (prepared ??= startPrepare());
    waiting++;
    try {
      if (signal) {
        let onAbort!: () => void;
        const aborted = new Promise<never>((_resolve, reject) => {
          onAbort = () => reject(signal.reason);
          signal.addEventListener('abort', onAbort, { once: true });
        });
        try {
          await Promise.race([current, aborted]);
        } finally {
          signal.removeEventListener('abort', onAbort);
        }
      } else {
        await current;
      }
    } finally {
      waiting--;
      // Every request waiting on ssh -G was aborted: end it, and let the next request read the config again.
      if (waiting === 0 && configRead && prepared === current) {
        configRead.end();
        prepared = null;
      }
    }
    signal?.throwIfAborted();
    return inner(input, init);
  };
}
