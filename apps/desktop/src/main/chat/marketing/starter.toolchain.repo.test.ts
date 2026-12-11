import { spawnSync } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { mkdtemp, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { execProcess } from './exec';
import { checkHyperframesOnly, snapshotStills } from './render';
import { STARTER_COMPOSITIONS, seedStarterCompositions } from './starter';
import { Toolchain } from './toolchain';

/**
 * Runs the real pinned `hyperframes check` on each starter, so a starter edit that breaks the
 * check fails here rather than in a user's run. Slow (it downloads the CLI and drives a headless
 * browser), so it lives in the `test:repo` lane; it is skipped without npx or the npm registry,
 * and on CI unless MARKETING_TOOLCHAIN_TESTS=1. Run it with `pnpm --filter @bike4mind/desktop test:repo`.
 */
const npxAvailable = spawnSync('npx', ['--version'], { stdio: 'ignore' }).status === 0;
const registryReachable = await lookup('registry.npmjs.org').then(
  () => true,
  () => false
);
const enabled = npxAvailable && registryReachable && (!process.env.CI || process.env.MARKETING_TOOLCHAIN_TESTS === '1');

const CHECK_TIMEOUT_MS = 300_000;

describe.skipIf(!enabled)('starter compositions under the pinned hyperframes check', () => {
  const toolchain = new Toolchain(execProcess, () => process.env.PATH ?? '');

  it.each(Object.keys(STARTER_COMPOSITIONS))(
    '%s passes as shipped',
    async directory => {
      const runFolder = await realpath(await mkdtemp(join(tmpdir(), 'b4m-starter-check-')));
      await seedStarterCompositions(runFolder);

      await expect(
        checkHyperframesOnly(toolchain, execProcess, {
          compositionDir: join(runFolder, directory),
          runFolder,
          signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
        })
      ).resolves.toBeUndefined();
    },
    CHECK_TIMEOUT_MS
  );

  it.each([
    ['image-1x1', 'image', [[1080, 1080]]],
    ['image-4x5', 'image', [[1080, 1350]]],
    ['carousel-4x5', 'carousel', Array.from({ length: 4 }, () => [1080, 1350])],
  ] as const)(
    '%s snapshots to stills of the deliverable size',
    async (directory, format, sizes) => {
      const runFolder = await realpath(await mkdtemp(join(tmpdir(), 'b4m-starter-snapshot-')));
      await seedStarterCompositions(runFolder);

      const result = await snapshotStills(toolchain, execProcess, {
        compositionDir: join(runFolder, directory),
        runFolder,
        format,
        signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
      });

      expect(result.stills.map(still => [still.width, still.height])).toEqual(sizes);
    },
    CHECK_TIMEOUT_MS
  );
});
