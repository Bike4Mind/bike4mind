#!/usr/bin/env node
// The full uncached lint (`pnpm lint:ci`, CI's Lint step) as two concurrent ESLint processes over
// complementary halves of the tree: TYPED_LINT_DIR alone, and the rest on worker threads. A worker
// that meets a type-aware file builds its own TypeScript program, and threading the whole tree ran
// out of memory on a 16 GB runner. packages/scripts/src/ciLintTypedDir.test.ts keeps every
// type-aware config block inside TYPED_LINT_DIR.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const TYPED_LINT_DIR = 'apps/client/pages/api';
export const REST_CONCURRENCY = 3;

export const lintCommands = () => [
  ['--quiet', TYPED_LINT_DIR],
  ['.', '--quiet', '--ignore-pattern', `${TYPED_LINT_DIR}/**`, `--concurrency=${REST_CONCURRENCY}`],
];

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function runEslint(args) {
  const require = createRequire(import.meta.url);
  const eslintBin = path.join(path.dirname(require.resolve('eslint/package.json')), 'bin/eslint.js');
  return new Promise(resolve => {
    const child = spawn(process.execPath, [eslintBin, ...args], {
      cwd: repoRoot,
      stdio: 'inherit',
      env: { ...process.env, NODE_OPTIONS: '--max-old-space-size=8192' },
    });
    child.on('error', error => {
      console.error(error);
      resolve(2);
    });
    // A signal-killed child (the OOM killer included) has no exit code.
    child.on('exit', code => resolve(code ?? 2));
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const codes = await Promise.all(lintCommands().map(runEslint));
  process.exitCode = Math.max(...codes);
}
