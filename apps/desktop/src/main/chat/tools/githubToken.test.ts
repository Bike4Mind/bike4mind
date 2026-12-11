import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GitHubTokenCache, readWithGh, type GitHubCredentials } from './githubToken';

const userPath = vi.hoisted(() => ({ path: '' }));
vi.mock('./userPath', async importOriginal => ({
  ...(await importOriginal<typeof import('./userPath')>()),
  resolveLoginShellVariables: async () => ({}),
  resolveUserPath: async () => userPath.path,
}));

const LOGIN: GitHubCredentials = { token: `gho_${'T'.repeat(36)}`, gh: '/opt/homebrew/bin/gh' };

describe('GitHubTokenCache', () => {
  it('reads once, shares a read in flight, and reads again after ten minutes', async () => {
    let now = 0;
    const read = vi.fn(async () => LOGIN);
    const cache = new GitHubTokenCache(read, () => now);

    const [first, second] = await Promise.all([cache.get(), cache.get()]);
    expect(first).toEqual(LOGIN);
    expect(second).toEqual(LOGIN);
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
    const cache = new GitHubTokenCache(read, () => now);

    expect(await cache.get()).toBeNull();
    now = 59_000;
    expect(await cache.get()).toBeNull();
    expect(read).toHaveBeenCalledTimes(1);
    read.mockResolvedValue(LOGIN);
    now = 60_000;
    expect(await cache.get()).toEqual(LOGIN);
  });

  it('answers null, never throws, when the read fails', async () => {
    const cache = new GitHubTokenCache(async () => Promise.reject(new Error('gh crashed')));
    expect(await cache.get()).toBeNull();
  });
});

describe.skipIf(process.platform === 'win32')('readWithGh', () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'b4m-gh-token-'));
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
    expect(await readWithGh()).toEqual({ token: LOGIN.token, gh });
  });

  it.each([
    ['an error message', 'no oauth token found for github.com'],
    ['an empty answer', ''],
    ['a value with spaces', 'gho_abc def ghi jkl mno pqr'],
  ])('hands on nothing for %s', async (_label, output) => {
    await fakeGh(join(directory, 'bin'), output);
    expect(await readWithGh()).toBeNull();
  });

  it('uses no gh whose path git could not run safely as a helper', async () => {
    await fakeGh(join(directory, 'my bin'), LOGIN.token);
    expect(await readWithGh()).toBeNull();
  });

  it('answers null when there is no gh', async () => {
    userPath.path = directory;
    expect(await readWithGh()).toBeNull();
  });
});
