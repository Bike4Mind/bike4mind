import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DAEMON_TRUST_QUERIES,
  daemonSaysUntrusted,
  detectNixDaemonAccess,
  NIX_DAEMON_SOCKETS,
  nixCacheDirectory,
  preparePrivateDirectory,
  safeNixClient,
  type NixClientFile,
  type NixClientProbe,
} from './nixTrust';
import { buildProfile } from './sandbox';

const CLIENT: NixClientFile = { path: '/nix/store/abc-nix/bin/nix', uid: 0, mode: 0o100555, isFile: true };
const CACHE = '/Users/alice/Library/Caches/bike4mind-desktop/nix';

function probe(
  answers: (string | null)[],
  overrides: Partial<NixClientProbe> = {}
): NixClientProbe & { asked: string[][] } {
  const asked: string[][] = [];
  let index = 0;
  return {
    asked,
    clientFile: async () => CLIENT,
    query: async (_path, args) => {
      asked.push([...args]);
      return answers[index++] ?? null;
    },
    cacheDirectory: async () => CACHE,
    ...overrides,
  };
}

describe('daemonSaysUntrusted', () => {
  it('is an explicit no only for trusted 0 or false', () => {
    expect(daemonSaysUntrusted('{"trusted":0,"url":"daemon","version":"2.24.0"}')).toBe(true);
    expect(daemonSaysUntrusted('{"trusted":false}')).toBe(true);
  });

  it('is not a no for a trusted client, a missing field or output that is not a JSON object', () => {
    expect(daemonSaysUntrusted('{"trusted":1,"url":"daemon"}')).toBe(false);
    expect(daemonSaysUntrusted('{"trusted":true}')).toBe(false);
    expect(daemonSaysUntrusted('{"url":"daemon","version":"2.12.0"}')).toBe(false);
    expect(daemonSaysUntrusted('{"trusted":"0"}')).toBe(false);
    expect(daemonSaysUntrusted('Store URL: daemon\nTrusted: 0\n')).toBe(false);
    expect(daemonSaysUntrusted('')).toBe(false);
    expect(daemonSaysUntrusted('0')).toBe(false);
    expect(daemonSaysUntrusted('null')).toBe(false);
  });
});

describe('safeNixClient', () => {
  it('accepts a root-owned file no one else can write', () => {
    expect(safeNixClient(CLIENT)).toBe(true);
    expect(safeNixClient({ ...CLIENT, mode: 0o100755 })).toBe(true);
  });

  it('refuses another owner, a group- or world-writable file, and a non-file', () => {
    expect(safeNixClient({ ...CLIENT, uid: 501 })).toBe(false);
    expect(safeNixClient({ ...CLIENT, mode: 0o100775 })).toBe(false);
    expect(safeNixClient({ ...CLIENT, mode: 0o100557 })).toBe(false);
    expect(safeNixClient({ ...CLIENT, isFile: false })).toBe(false);
  });
});

describe('DAEMON_TRUST_QUERIES', () => {
  it('ask the daemon store as JSON, with nix-command turned on, newest spelling first', () => {
    expect(DAEMON_TRUST_QUERIES.map(query => query.join(' '))).toEqual([
      '--extra-experimental-features nix-command store info --json --store daemon',
      '--extra-experimental-features nix-command store ping --json --store daemon',
    ]);
  });
});

describe('detectNixDaemonAccess', () => {
  it('grants the daemon socket and cache folder when the daemon says trusted 0', async () => {
    await expect(detectNixDaemonAccess(probe(['{"trusted":0}']))).resolves.toEqual({
      sockets: NIX_DAEMON_SOCKETS,
      cacheDirectory: CACHE,
    });
  });

  it('grants nothing when the daemon says trusted 1', async () => {
    await expect(detectNixDaemonAccess(probe(['{"trusted":1}']))).resolves.toBeNull();
  });

  it('grants nothing when the answer has no trusted field, and does not ask again', async () => {
    const answers = probe(['{"url":"daemon"}', '{"trusted":0}']);
    await expect(detectNixDaemonAccess(answers)).resolves.toBeNull();
    expect(answers.asked).toHaveLength(1);
  });

  it('grants nothing for output that is not JSON', async () => {
    await expect(detectNixDaemonAccess(probe(['error: cannot connect to socket']))).resolves.toBeNull();
  });

  it('falls back to store ping when store info fails', async () => {
    const older = probe([null, '{"trusted":0}']);
    await expect(detectNixDaemonAccess(older)).resolves.not.toBeNull();
    expect(older.asked.map(args => args[3])).toEqual(['info', 'ping']);
  });

  it('grants nothing when both queries fail (nonzero exit, timeout or no daemon)', async () => {
    await expect(detectNixDaemonAccess(probe([null, null]))).resolves.toBeNull();
  });

  it('grants nothing, and runs nothing, when the client is missing or not safe', async () => {
    for (const clientFile of [null, { ...CLIENT, uid: 501 }, { ...CLIENT, mode: 0o100777 }]) {
      const unsafe = probe(['{"trusted":0}'], { clientFile: async () => clientFile });
      await expect(detectNixDaemonAccess(unsafe)).resolves.toBeNull();
      expect(unsafe.asked).toEqual([]);
    }
  });

  it('grants nothing when the cache folder cannot be made private', async () => {
    const noCache = probe(['{"trusted":0}'], { cacheDirectory: async () => null });
    await expect(detectNixDaemonAccess(noCache)).resolves.toBeNull();
  });
});

describe.skipIf(process.platform === 'win32')('the Nix cache folder', () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'b4m-nix-home-'));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it('is made private under the app cache folder', async () => {
    const directory = nixCacheDirectory(home);
    expect(directory).toBe(join(home, 'Library', 'Caches', 'bike4mind-desktop', 'nix'));
    await expect(preparePrivateDirectory(directory)).resolves.toBe(directory);
    expect(statSync(directory).mode & 0o777).toBe(0o700);
  });

  it('is tightened back to 0700 when it already exists with a looser mode', async () => {
    const directory = nixCacheDirectory(home);
    mkdirSync(directory, { recursive: true });
    chmodSync(directory, 0o755);
    await preparePrivateDirectory(directory);
    expect(statSync(directory).mode & 0o777).toBe(0o700);
  });

  it('is refused when it is a link to another folder', async () => {
    const directory = nixCacheDirectory(home);
    mkdirSync(join(home, 'elsewhere'));
    mkdirSync(join(directory, '..'), { recursive: true });
    symlinkSync(join(home, 'elsewhere'), directory);
    await expect(preparePrivateDirectory(directory)).resolves.toBeNull();
  });

  it('is not moved by a broad or redirected NIX_CACHE_HOME or XDG_CACHE_HOME', async () => {
    const profileNow = async () => {
      const access = await detectNixDaemonAccess(
        probe(['{"trusted":0}'], { cacheDirectory: () => preparePrivateDirectory(nixCacheDirectory(home)) })
      );
      return buildProfile(['/Users/alice/code'], [], undefined, undefined, access);
    };
    const plain = await profileNow();
    vi.stubEnv('NIX_CACHE_HOME', '/');
    vi.stubEnv('XDG_CACHE_HOME', '/Users');
    const redirected = await profileNow();

    expect(redirected).toBe(plain);
    expect(redirected).not.toContain('(allow file-write* (subpath "/"))');
    expect(redirected).not.toContain('(allow file-write* (subpath "/Users"))');
  });
});
