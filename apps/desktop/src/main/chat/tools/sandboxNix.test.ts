import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NIX_DAEMON_SOCKETS, nixDaemonAccess, type NixDaemonAccess } from './nixTrust';
import { buildProfile, seatbeltAvailable, sandboxCommand } from './sandbox';

vi.mock('./nixTrust', async importOriginal => ({
  ...(await importOriginal<typeof import('./nixTrust')>()),
  nixDaemonAccess: vi.fn(),
}));
vi.mock('./userPath', async importOriginal => ({
  ...(await importOriginal<typeof import('./userPath')>()),
  resolveLoginShellVariables: async () => ({}),
}));

const access: NixDaemonAccess = {
  sockets: NIX_DAEMON_SOCKETS,
  cacheDirectory: '/Users/someone/Library/Caches/bike4mind-desktop/nix',
};

describe('the profile when the daemon says this user is not trusted', () => {
  const profile = buildProfile(['/Users/someone/code'], [], undefined, undefined, access);

  it('lets a command connect to the daemon socket by exactly its link path and its real path', () => {
    expect(profile).toContain(
      '(allow network-outbound (remote unix-socket (literal "/nix/var/nix/daemon-socket/socket")))'
    );
    expect(profile).toContain(
      '(allow network-outbound (remote unix-socket (literal "/private/var/run/nix-daemon.socket")))'
    );
  });

  it('never opens a wider part of /nix or /private/var/run to sockets or writes', () => {
    expect(profile).not.toMatch(/unix-socket \((subpath|regex)[^)]*\/nix/);
    expect(profile).not.toMatch(/unix-socket \((subpath|regex)[^)]*\/private\/var\/run/);
    expect(profile).not.toMatch(/file-write\*[^\n]*"\/(nix|private\/var\/run)/);
  });

  it('allows writing only the Nix cache folder, before the blanket guard denials', () => {
    const allow = profile.indexOf(
      '(allow file-write* (subpath "/Users/someone/Library/Caches/bike4mind-desktop/nix"))'
    );
    expect(allow).toBeGreaterThan(profile.indexOf('(deny file-write*)'));
    expect(allow).toBeLessThan(profile.indexOf('(deny network*)'));
    expect(profile).not.toContain('(subpath "/Users/someone/Library/Caches"))');
  });
});

describe('the profile for a trusted user, or when Nix cannot be checked', () => {
  it('is the profile without Nix access', () => {
    const without = buildProfile(['/Users/someone/code'], []);
    expect(buildProfile(['/Users/someone/code'], [], undefined, undefined, null)).toBe(without);
    expect(without).not.toContain('/nix');
  });
});

describe.skipIf(!seatbeltAvailable())('the profile sandboxCommand writes', () => {
  beforeEach(() => {
    vi.mocked(nixDaemonAccess).mockClear();
  });

  async function launchFor(result: NixDaemonAccess | null, nixDaemon: boolean) {
    vi.mocked(nixDaemonAccess).mockResolvedValue(result);
    const launch = await sandboxCommand('true', ['/Users/someone/code'], [], undefined, nixDaemon);
    try {
      return { profile: readFileSync(launch.args[1], 'utf8'), env: launch.env };
    } finally {
      await launch.cleanup();
    }
  }
  const profileFor = async (result: NixDaemonAccess | null, nixDaemon: boolean) =>
    (await launchFor(result, nixDaemon)).profile;

  it('points NIX_CACHE_HOME at the granted folder, and asks the daemon for each call', async () => {
    const first = await launchFor(access, true);
    expect(first.env).toEqual({ NIX_CACHE_HOME: access.cacheDirectory });
    expect(nixDaemonAccess).toHaveBeenCalledTimes(1);
    await launchFor(access, true);
    expect(nixDaemonAccess).toHaveBeenCalledTimes(2);
  });

  it('neither asks the daemon nor sets NIX_CACHE_HOME for a call not marked as a nix call', async () => {
    const other = await launchFor(access, false);
    expect(other.env).toBeUndefined();
    expect(nixDaemonAccess).not.toHaveBeenCalled();
  });

  it('carries the Nix socket and cache folder for a nix shell|develop|run call by a user who is not trusted', async () => {
    const profile = await profileFor(access, true);
    expect(profile).toContain('(literal "/nix/var/nix/daemon-socket/socket")');
    expect(profile).toContain('(subpath "/Users/someone/Library/Caches/bike4mind-desktop/nix")');
  });

  it('carries neither for any other call, even by a user who is not trusted', async () => {
    const profile = await profileFor(access, false);
    expect(profile).not.toContain('/nix/var');
    expect(profile).not.toContain('bike4mind-desktop/nix');
  });

  it('carries neither for a trusted user or when Nix cannot be checked', async () => {
    const profile = await profileFor(null, true);
    expect(profile).not.toContain('/nix/var');
    expect(profile).not.toContain('bike4mind-desktop/nix');
  });
});

describe.skipIf(!seatbeltAvailable())('under sandbox-exec', () => {
  let folder: string;
  let granted: Server;
  let refused: Server;
  let profilePath: string;
  let grantedSocket: string;
  let refusedSocket: string;

  const listen = (server: Server, path: string) => new Promise<void>(resolve => server.listen(path, resolve));
  const closed = (server: Server) => new Promise<void>(resolve => server.close(() => resolve()));

  async function connect(path: string): Promise<string> {
    const script = `require('net').connect(${JSON.stringify(path)}).on('connect', () => { console.log('connected'); process.exit(0); }).on('error', error => { console.log(error.code); process.exit(1); });`;
    try {
      const { stdout } = await promisify(execFile)('/usr/bin/sandbox-exec', [
        '-f',
        profilePath,
        process.execPath,
        '-e',
        script,
      ]);
      return stdout.trim();
    } catch (error) {
      return ((error as { stdout?: string }).stdout ?? '').trim();
    }
  }

  beforeAll(async () => {
    // A short path: a Unix socket address holds 104 bytes. The shared temp folders are closed to sockets,
    // so only the rule under test can let one through.
    folder = realpathSync(mkdtempSync('/private/tmp/b4m-nix-'));
    grantedSocket = join(folder, 'daemon.sock');
    refusedSocket = join(folder, 'other.sock');
    granted = createServer(socket => socket.end());
    refused = createServer(socket => socket.end());
    await listen(granted, grantedSocket);
    await listen(refused, refusedSocket);
    profilePath = join(folder, 'profile.sb');
    const profile = buildProfile([join(folder, 'work')], [], undefined, undefined, {
      sockets: [grantedSocket],
      cacheDirectory: join(folder, 'cache', 'nix'),
    });
    writeFileSync(profilePath, profile);
  });

  afterAll(async () => {
    await Promise.all([closed(granted), closed(refused)]);
    rmSync(folder, { recursive: true, force: true });
  });

  it('connects to the granted socket', async () => {
    expect(await connect(grantedSocket)).toBe('connected');
  });

  it('refuses every other socket beside it', async () => {
    expect(await connect(refusedSocket)).toBe('EPERM');
  });
});
