import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { commandEnv, launchCommand } from './commandLaunch';
import { seatbeltAvailable } from './sandbox';

vi.mock('./userPath', async importOriginal => ({
  ...(await importOriginal<typeof import('./userPath')>()),
  resolveLoginShellVariables: async () => ({}),
  resolveUserPath: async () => process.env.PATH ?? '',
}));

/**
 * The profile an npm-family install gets (design 4.10), run for real. The store and the probe target sit in
 * /Users/Shared, not temp (writable in every sandboxed run) nor home (the test setup points it into temp).
 */
describe.skipIf(!seatbeltAvailable())('an install inside the macOS sandbox', () => {
  let root: string;
  let outside: string;
  let store: string;
  let cache: string;

  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'b4m-install-darwin-')));
    execFileSync('git', ['init', '-q', root]);
    outside = join('/Users/Shared', `.b4m-install-darwin-${randomUUID()}`);
    store = join(outside, 'store');
    cache = join(outside, 'cache');
    await mkdir(store, { recursive: true });
    await mkdir(cache, { recursive: true });
  });
  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  });

  async function run(command: string): Promise<string> {
    const launch = await launchCommand(command, [root], [], root, {
      sandboxed: true,
      install: { folders: [store, cache], env: { npm_config_cache: cache } },
    });
    try {
      const env = await commandEnv(launch);
      return await new Promise<string>((resolve, reject) => {
        const child = spawn(launch.executable, launch.args, { cwd: root, env });
        let out = '';
        child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
        child.stderr.on('data', (chunk: Buffer) => (out += chunk.toString()));
        child.on('error', reject);
        child.on('close', () => resolve(out));
      });
    } finally {
      await launch.cleanup();
    }
  }

  it('lets the install write its store and cache, and points npm at the cache', async () => {
    const out = await run(
      `echo pkg > "${store}/blob" && echo hit > "$npm_config_cache/entry" && echo cache=$npm_config_cache`
    );

    expect(out).toContain(`cache=${cache}`);
    expect(await readFile(join(store, 'blob'), 'utf8')).toBe('pkg\n');
    expect(await readFile(join(cache, 'entry'), 'utf8')).toBe('hit\n');
  }, 30_000);

  it('refuses a lifecycle script writing outside the roots and the install folders', async () => {
    const probe = join(outside, 'startup-file');
    await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { postinstall: `echo x > "${probe}"` } }));

    // npm runs the script as an install does, with its cache pointed at the granted folder.
    const out = await run('npm run --silent postinstall; echo status=$?');

    expect(out).toMatch(/Operation not permitted/);
    expect(out).toMatch(/status=[1-9]/);
    expect(existsSync(probe)).toBe(false);
  }, 30_000);
});
