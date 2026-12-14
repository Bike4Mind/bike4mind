import { execFile } from 'node:child_process';
import { homedir, platform, userInfo } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { resolveLoginShellVariables, resolveUserPath } from './userPath';

const run = promisify(execFile);

/** The multi-user Nix daemon's socket, by its link path and by the real path the link points to. */
export const NIX_DAEMON_SOCKETS: readonly string[] = [
  '/nix/var/nix/daemon-socket/socket',
  '/private/var/run/nix-daemon.socket',
];

/** What the sandbox profile grants so `nix shell|develop|run` can work: the daemon socket and Nix's cache folder. */
export interface NixDaemonAccess {
  sockets: readonly string[];
  cacheDirectory: string;
}

/**
 * The entries of Nix's `trusted-users` from `nix config show trusted-users` (the bare value) or `nix show-config`
 * (`trusted-users = a b`). Null when no value is found, which callers treat as unknown rather than as nobody.
 */
export function parseTrustedUsers(output: string): string[] | null {
  const lines = output.split('\n');
  const keyed = lines.flatMap(line => {
    const value = /^\s*trusted-users\s*=(.*)$/.exec(line)?.[1];
    return value === undefined ? [] : [value];
  });
  const entries = (keyed.length > 0 ? keyed : lines).join(' ').split(/\s+/).filter(Boolean);
  return entries.length > 0 ? entries : null;
}

/** Nix's own match: a name, `@group` for a group the user is in, or `*` for everyone. */
export function isTrustedNixUser(entries: readonly string[], user: string, groups: readonly string[]): boolean {
  return entries.some(
    entry => entry === '*' || entry === user || (entry.startsWith('@') && groups.includes(entry.slice(1)))
  );
}

export interface NixProbe {
  user: string;
  /** The `trusted-users` entries, or null when Nix is absent or the query failed. */
  trustedUsers(): Promise<string[] | null>;
  /** The groups the user is in, or null when they cannot be read. */
  groups(): Promise<string[] | null>;
  cacheDirectory(): Promise<string>;
}

/**
 * The profile additions for a user who is NOT a Nix trusted user, else null. A trusted user's daemon access is
 * effectively root, so it is never put inside the sandbox; an unknown answer (no Nix, a failed query, unreadable
 * groups) is treated the same way.
 */
export async function detectNixDaemonAccess(probe: NixProbe): Promise<NixDaemonAccess | null> {
  const entries = await probe.trustedUsers();
  if (!entries) return null;
  let groups: string[] = [];
  if (entries.some(entry => entry.startsWith('@'))) {
    const found = await probe.groups();
    if (!found) return null;
    groups = found;
  }
  if (isTrustedNixUser(entries, probe.user, groups)) return null;
  return { sockets: NIX_DAEMON_SOCKETS, cacheDirectory: await probe.cacheDirectory() };
}

async function nixOutput(args: string[]): Promise<string | null> {
  // `trusted-users` is the daemon's setting: read only the system config, so a per-user file or NIX_CONFIG
  // cannot make the answer differ from what the daemon enforces.
  const env: NodeJS.ProcessEnv = { ...process.env, NIX_USER_CONF_FILES: '' };
  delete env.NIX_CONFIG;
  try {
    const { stdout } = await run('nix', args, {
      cwd: homedir(),
      env: { ...env, PATH: await resolveUserPath() },
      timeout: 5000,
    });
    return stdout;
  } catch {
    return null;
  }
}

/**
 * The two spellings of the query, newest first (`nix show-config` before Nix 2.20). Both are `nix-command`
 * subcommands, which a default install leaves disabled and the probe's emptied user config cannot enable, so each
 * turns it on for itself.
 */
export const TRUSTED_USERS_QUERIES: readonly (readonly string[])[] = [
  ['--extra-experimental-features', 'nix-command', 'config', 'show', 'trusted-users'],
  ['--extra-experimental-features', 'nix-command', 'show-config'],
];

const hostProbe: NixProbe = {
  user: userInfo().username,
  async trustedUsers() {
    for (const query of TRUSTED_USERS_QUERIES) {
      const output = await nixOutput([...query]);
      if (output !== null) return parseTrustedUsers(output);
    }
    return null;
  },
  async groups() {
    try {
      const { stdout } = await run('id', ['-Gn'], { timeout: 5000 });
      return stdout.split(/\s+/).filter(Boolean);
    } catch {
      return null;
    }
  },
  async cacheDirectory() {
    // The command's environment lets the process one win over the login shell's, so does this.
    const configured = process.env.XDG_CACHE_HOME ?? (await resolveLoginShellVariables()).XDG_CACHE_HOME;
    return join(configured && isAbsolute(configured) ? configured : join(homedir(), '.cache'), 'nix');
  },
};

let cached: Promise<NixDaemonAccess | null> | undefined;

/** Decided once per app start; a change to the user's Nix config is picked up at the next launch. */
export function nixDaemonAccess(): Promise<NixDaemonAccess | null> {
  cached ??= platform() === 'darwin' ? detectNixDaemonAccess(hostProbe) : Promise.resolve(null);
  return cached;
}
