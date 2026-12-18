// Runs the secure channel suite inside the installed Electron binary as Node
// (ELECTRON_RUN_AS_NODE=1), so the code is checked against Electron's BoringSSL-backed `crypto`,
// which lacks ciphers Node's OpenSSL has. Vitest's workers inherit the binary and environment.
// `--repo` also runs the slow full-rekey vector file (`*.repo.test.ts`). Extra args go to vitest.
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
/** @type {string} The electron package's main export is the path of its binary. */
const electron = require('electron');
const vitest = join(dirname(require.resolve('vitest/package.json')), 'vitest.mjs');

const args = process.argv.slice(2);
const withRepoLane = args.includes('--repo');
const vitestArgs = args.filter(arg => arg !== '--repo');

function run(extraEnv) {
  const result = spawnSync(electron, [vitest, 'run', 'src/shared/secureChannel', ...vitestArgs], {
    cwd: packageRoot,
    stdio: 'inherit',
    env: { ...process.env, ...extraEnv, ELECTRON_RUN_AS_NODE: '1', SECURE_CHANNEL_EXPECT_ELECTRON: '1' },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

run({});
if (withRepoLane) run({ REPO_TEST_LANE: 'repo' });
