import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { protectedOnlyCommand, sandboxAvailable, sandboxCommand } from './sandbox';

vi.mock('./userPath', async importOriginal => ({
  ...(await importOriginal<typeof import('./userPath')>()),
  resolveLoginShellVariables: async () => ({}),
}));

const runnable = process.platform === 'linux' && sandboxAvailable();

describe.skipIf(!runnable)('a protected place under the Linux launcher, run for real', () => {
  let root: string;

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'b4m-linux-exec-')));
    await mkdir(join(root, 'pkg', '.claude'), { recursive: true });
    await writeFile(join(root, 'pkg', '.claude', 'settings.json'), 'original');
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const carryOff = 'mv pkg pkg-moved; mkdir -p pkg/.claude; echo changed > pkg/.claude/settings.json; true';

  async function run(launch: Awaited<ReturnType<typeof sandboxCommand>>): Promise<void> {
    spawnSync(launch.executable, launch.args, { cwd: root, encoding: 'utf8', timeout: 30_000 });
    await launch.cleanup();
  }

  it.each([
    ['the sandbox', () => sandboxCommand(carryOff, [root], [])],
    ['the protected-paths profile', () => protectedOnlyCommand(carryOff, [], 'default', [root])],
  ])('is not carried off by renaming the folder above it under %s', async (_name, launcher) => {
    await run(await launcher());

    expect(existsSync(join(root, 'pkg-moved'))).toBe(false);
    expect(await readFile(join(root, 'pkg', '.claude', 'settings.json'), 'utf8')).toBe('original');
  });
});
