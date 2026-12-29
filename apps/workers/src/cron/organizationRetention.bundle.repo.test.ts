import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { parseAlwaysExternal, SST_BUILTIN_EXTERNAL } from '../../../../scripts/check-lambda-bundle.mjs';

const root = path.resolve(import.meta.dirname, '../../../..');
let directory: string;

beforeAll(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'retention-bundle-'));
});
afterAll(() => fs.rmSync(directory, { recursive: true, force: true }));

/** Placeholders for what a deploy links, since the shared config reads it while loading. */
function linkedResources(): Record<string, string> {
  const config = fs.readFileSync(path.join(root, 'packages/server-utils/src/utils/config.ts'), 'utf8');
  const names = [...config.matchAll(/\bResource\.(\w+)/g)].map(match => match[1]);
  return Object.fromEntries(
    ['App', ...names].map(name => [
      `SST_RESOURCE_${name}`,
      JSON.stringify({ name: 'test', stage: 'test', value: 'test' }),
    ])
  );
}

/**
 * The Lambda bundle guard builds every handler but never loads one, so it misses a dependency that reads a
 * file from its own package while loading: the file is not beside the bundle, and the job never starts.
 */
it('loads once bundled, away from node_modules', { timeout: 120_000 }, async () => {
  const outfile = path.join(directory, 'handler.mjs');
  const external = [
    ...SST_BUILTIN_EXTERNAL,
    ...parseAlwaysExternal(fs.readFileSync(path.join(root, 'sst.config.ts'), 'utf8')),
  ];
  await build({
    absWorkingDir: root,
    entryPoints: ['apps/workers/src/cron/organizationRetention.ts'],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'esnext',
    mainFields: ['module', 'main'],
    external,
    logLevel: 'silent',
    // As SST adds to every function.
    banner: {
      js: "import { createRequire as topLevelCreateRequire } from 'module';const require = topLevelCreateRequire(import.meta.url);",
    },
  });
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `const { handler } = await import(${JSON.stringify(outfile)}); console.log(typeof handler); process.exit(0);`,
    ],
    { env: { PATH: process.env.PATH, ...linkedResources() } }
  );
  expect(stdout.trim().split('\n').at(-1)).toBe('function');
});
