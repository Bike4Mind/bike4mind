import { execFile } from 'node:child_process';
import { chmod, lstat, mkdir, realpath, stat } from 'node:fs/promises';
import { homedir, platform } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** The multi-user Nix daemon's socket, by its link path and by the real path the link points to. */
export const NIX_DAEMON_SOCKETS: readonly string[] = [
  '/nix/var/nix/daemon-socket/socket',
  '/private/var/run/nix-daemon.socket',
];

/** The system Nix client the multi-user installer links, run by absolute path rather than from PATH. */
export const SYSTEM_NIX_CLIENT = '/nix/var/nix/profiles/default/bin/nix';

/** What the sandbox profile grants so `nix shell|develop|run` can work: the daemon socket and a cache folder. */
export interface NixDaemonAccess {
  sockets: readonly string[];
  cacheDirectory: string;
}

/**
 * The daemon's own answer to whether this client is trusted, newest spelling first (`store ping` before Nix 2.19).
 * Both are `nix-command` subcommands, which a default install leaves disabled, so each turns it on for itself.
 */
export const DAEMON_TRUST_QUERIES: readonly (readonly string[])[] = [
  ['--extra-experimental-features', 'nix-command', 'store', 'info', '--json', '--store', 'daemon'],
  ['--extra-experimental-features', 'nix-command', 'store', 'ping', '--json', '--store', 'daemon'],
];

/**
 * Desktop's own folder for Nix's caches, under the OS cache folder like its other caches
 * (host/remote/runtime/remoteRuntimeCacheDir.ts). The environment never moves it.
 */
export function nixCacheDirectory(home: string): string {
  return join(home, 'Library', 'Caches', 'bike4mind-desktop', 'nix');
}

/** True only when the daemon's JSON answer says `trusted` is 0 or false; anything else is not an answer of "no". */
export function daemonSaysUntrusted(output: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    return false;
  }
  if (typeof parsed !== 'object' || parsed === null || !('trusted' in parsed)) return false;
  return parsed.trusted === 0 || parsed.trusted === false;
}

export interface NixClientFile {
  /** The real path, which is what gets run. */
  path: string;
  uid: number;
  mode: number;
  isFile: boolean;
}

/** A client only root can have changed: a root-owned file no group or other user can write. */
export function safeNixClient(file: NixClientFile): boolean {
  return file.isFile && file.uid === 0 && (file.mode & 0o022) === 0;
}

export interface NixClientProbe {
  /** The system client's real file, or null when it is missing. */
  clientFile(): Promise<NixClientFile | null>;
  /** The client's stdout for `args`, or null on a nonzero exit, a timeout or a failed start. */
  query(path: string, args: readonly string[]): Promise<string | null>;
  /** Makes the cache folder and returns it, or null when it is not a private folder of this user's. */
  cacheDirectory(): Promise<string | null>;
}

/**
 * The profile additions when the running daemon says this user is NOT trusted, else null. A trusted client's daemon
 * access is effectively root, so it is never put inside the sandbox; no answer, or any answer but an explicit "no",
 * is treated the same way.
 */
export async function detectNixDaemonAccess(probe: NixClientProbe): Promise<NixDaemonAccess | null> {
  const file = await probe.clientFile();
  if (!file || !safeNixClient(file)) return null;
  for (const query of DAEMON_TRUST_QUERIES) {
    const output = await probe.query(file.path, query);
    if (output === null) continue;
    if (!daemonSaysUntrusted(output)) return null;
    const cacheDirectory = await probe.cacheDirectory();
    return cacheDirectory ? { sockets: NIX_DAEMON_SOCKETS, cacheDirectory } : null;
  }
  return null;
}

/** Makes `directory` with mode 0700 and confirms it is a real folder (not a link) this user owns. */
export async function preparePrivateDirectory(directory: string): Promise<string | null> {
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const info = await lstat(directory);
    if (!info.isDirectory() || info.uid !== process.getuid?.()) return null;
    await chmod(directory, 0o700);
    return directory;
  } catch {
    return null;
  }
}

const hostProbe: NixClientProbe = {
  async clientFile() {
    try {
      const path = await realpath(SYSTEM_NIX_CLIENT);
      const info = await stat(path);
      return { path, uid: info.uid, mode: info.mode, isFile: info.isFile() };
    } catch {
      return null;
    }
  },
  async query(path, args) {
    // Every NIX_* setting goes: a relocated config, store or socket would make this answer describe another daemon
    // than the one the profile's socket paths reach.
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('NIX_')));
    try {
      const { stdout } = await run(path, [...args], { cwd: homedir(), env, timeout: 5000 });
      return stdout;
    } catch {
      return null;
    }
  },
  cacheDirectory: () => preparePrivateDirectory(nixCacheDirectory(homedir())),
};

/** Asked of the daemon for each call, so a daemon restart or config change is seen by the next one. */
export function nixDaemonAccess(): Promise<NixDaemonAccess | null> {
  return platform() === 'darwin' ? detectNixDaemonAccess(hostProbe) : Promise.resolve(null);
}
