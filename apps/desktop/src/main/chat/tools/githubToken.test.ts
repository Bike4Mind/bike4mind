import { mkdir, mkdtemp, realpath, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ghLoginSignal, GitHubTokenCache, locateGh, readWithGh, type GitHubCredentials } from './githubToken';

const userPath = vi.hoisted(() => ({ path: '' }));
vi.mock('./userPath', async importOriginal => ({
  ...(await importOriginal<typeof import('./userPath')>()),
  resolveLoginShellVariables: async () => ({}),
  resolveUserPath: async () => userPath.path,
}));

const LOGIN: GitHubCredentials = { token: `gho_${'T'.repeat(36)}`, gh: '/opt/homebrew/bin/gh' };

const AT = { path: LOGIN.gh, real: LOGIN.gh };
const SIGNED_IN = '1000:120';
const locatedAt =
  (path: string, real = path) =>
  async () => ({ path, real });

describe('GitHubTokenCache', () => {
  it('knows a missing login only from a current read, without reading', async () => {
    let now = 0;
    let login: GitHubCredentials | null = null;
    const read = vi.fn(async () => login);
    const cache = new GitHubTokenCache(
      read,
      () => now,
      async () => AT,
      async () => SIGNED_IN
    );

    expect(cache.knownMissing()).toBe(false);
    expect(read).not.toHaveBeenCalled();
    await cache.get();
    expect(cache.knownMissing()).toBe(true);
    now = 60_000;
    expect(cache.knownMissing()).toBe(false);
    login = LOGIN;
    await cache.get();
    expect(cache.knownMissing()).toBe(false);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('reads once, shares a read in flight, and reads again after ten minutes', async () => {
    let now = 0;
    const read = vi.fn(async () => LOGIN);
    const cache = new GitHubTokenCache(
      read,
      () => now,
      async () => AT,
      async () => SIGNED_IN
    );

    const [first, second] = await Promise.all([cache.get(), cache.get()]);
    expect(first).toEqual(LOGIN);
    expect(second).toEqual(LOGIN);
    expect(read).toHaveBeenCalledWith(LOGIN.gh);
    now = 9 * 60_000;
    await cache.get();
    expect(read).toHaveBeenCalledTimes(1);
    now = 10 * 60_000;
    await cache.get();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('remembers a missing login for a minute, so a machine without gh does not run it for every call', async () => {
    let now = 0;
    const read = vi.fn(async (): Promise<GitHubCredentials | null> => null);
    const cache = new GitHubTokenCache(
      read,
      () => now,
      async () => AT,
      async () => SIGNED_IN
    );

    expect(await cache.get()).toBeNull();
    now = 59_000;
    expect(await cache.get()).toBeNull();
    expect(read).toHaveBeenCalledTimes(1);
    read.mockResolvedValue(LOGIN);
    now = 60_000;
    expect(await cache.get()).toEqual(LOGIN);
  });

  it('answers null, never throws, when the read fails or there is no gh', async () => {
    expect(
      await new GitHubTokenCache(
        async () => Promise.reject(new Error('gh crashed')),
        Date.now,
        async () => AT
      ).get()
    ).toBeNull();
    const read = vi.fn(async () => LOGIN);
    expect(
      await new GitHubTokenCache(
        read,
        Date.now,
        async () => null,
        async () => SIGNED_IN
      ).get()
    ).toBeNull();
    expect(read).not.toHaveBeenCalled();
  });

  it('follows the account: reads again when the sign-in state changes, is forgotten, or cannot be read', async () => {
    let signal: string | null = SIGNED_IN;
    const read = vi.fn(async () => LOGIN);
    const cache = new GitHubTokenCache(
      read,
      Date.now,
      async () => AT,
      async () => signal
    );

    await cache.get();
    await cache.get();
    expect(read).toHaveBeenCalledTimes(1);
    signal = '2000:130';
    await cache.get();
    expect(read).toHaveBeenCalledTimes(2);
    cache.forget();
    await cache.get();
    expect(read).toHaveBeenCalledTimes(3);
    signal = null;
    await cache.get();
    await cache.get();
    expect(read).toHaveBeenCalledTimes(5);
  });

  it.each([
    ['on PATH under a writable folder', locatedAt('/Users/dev/app/bin/gh')],
    ['linked from a writable folder', locatedAt('/usr/local/bin/gh', '/Users/dev/app/bin/gh')],
  ])('never runs, or hands out from the cache, a gh %s', async (_label, locate) => {
    const read = vi.fn(async () => LOGIN);
    const writable = ['/Users/dev/app'];
    expect(await new GitHubTokenCache(read, Date.now, locate, async () => SIGNED_IN).get(writable)).toBeNull();
    expect(read).not.toHaveBeenCalled();

    let where = locatedAt(LOGIN.gh);
    const cache = new GitHubTokenCache(
      read,
      Date.now,
      () => where(),
      async () => SIGNED_IN
    );
    expect(await cache.get(writable)).toEqual(LOGIN);
    where = locate;
    expect(await cache.get(writable)).toBeNull();
  });
});

describe.skipIf(process.platform === 'win32')('readWithGh and locateGh', () => {
  let directory: string;

  beforeEach(async () => {
    directory = await realpath(await mkdtemp(join(tmpdir(), 'b4m-gh-token-')));
  });
  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  /** A stand-in gh in `folder` that prints `output` for exactly `auth token --hostname github.com`. */
  async function fakeGh(folder: string, output: string): Promise<string> {
    await mkdir(folder, { recursive: true });
    const gh = join(folder, 'gh');
    await writeFile(
      gh,
      `#!/bin/sh\n[ "$*" = "auth token --hostname github.com" ] || exit 9\nprintf '%s\\n' '${output}'\n`,
      { mode: 0o755 }
    );
    userPath.path = `${folder}:/usr/bin:/bin`;
    return gh;
  }

  it('reads the token gh prints for github.com, with the gh that printed it', async () => {
    const gh = await fakeGh(join(directory, 'bin'), LOGIN.token);
    expect(await locateGh()).toEqual({ path: gh, real: gh });
    expect(await readWithGh(gh)).toEqual({ token: LOGIN.token, gh });
  });

  it.each([
    ['an error message', 'no oauth token found for github.com'],
    ['an empty answer', ''],
    ['a value with spaces', 'gho_abc def ghi jkl mno pqr'],
  ])('hands on nothing for %s', async (_label, output) => {
    const gh = await fakeGh(join(directory, 'bin'), output);
    expect(await readWithGh(gh)).toBeNull();
  });

  it('uses no gh whose path git could not run safely as a helper', async () => {
    await fakeGh(join(directory, 'my bin'), LOGIN.token);
    expect(await locateGh()).toBeNull();
  });

  it('answers null when there is no gh', async () => {
    userPath.path = directory;
    expect(await locateGh()).toBeNull();
  });
});

describe('ghLoginSignal', () => {
  it("changes when gh's hosts file changes, and is null without one", async () => {
    const folder = await mkdtemp(join(tmpdir(), 'b4m-gh-config-'));
    const saved = process.env.GH_CONFIG_DIR;
    process.env.GH_CONFIG_DIR = folder;
    try {
      expect(await ghLoginSignal()).toBeNull();
      const hosts = join(folder, 'hosts.yml');
      await writeFile(hosts, 'github.com:\n  user: a\n');
      await utimes(hosts, 1000, 1000);
      const first = await ghLoginSignal();
      expect(first).not.toBeNull();
      await writeFile(hosts, 'github.com:\n  user: b\n');
      await utimes(hosts, 2000, 2000);
      expect(await ghLoginSignal()).not.toBe(first);
    } finally {
      if (saved === undefined) delete process.env.GH_CONFIG_DIR;
      else process.env.GH_CONFIG_DIR = saved;
      await rm(folder, { recursive: true, force: true });
    }
  });
});
