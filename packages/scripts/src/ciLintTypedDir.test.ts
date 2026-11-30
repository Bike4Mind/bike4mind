import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readJobs, readSteps } from './ciWorkflowText';

/**
 * scripts/lint-ci.mjs runs the full lint as two ESLint processes: TYPED_LINT_DIR alone, and the rest
 * of the tree on worker threads. Each worker that meets a type-aware file builds its own TypeScript
 * program, which ran out of memory on the CI runner, so every type-aware config block has to stay
 * inside that directory, and CI and `pnpm lint:ci` have to stay that one script.
 */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const importFromRoot = (file: string) => import(pathToFileURL(path.join(REPO_ROOT, file)).href);

type ConfigBlock = { files?: string[]; languageOptions?: { parserOptions?: Record<string, unknown> } };
type LintCi = { TYPED_LINT_DIR: string; REST_CONCURRENCY: number; lintCommands: () => string[][] };

const { TYPED_LINT_DIR, REST_CONCURRENCY, lintCommands } = (await importFromRoot('scripts/lint-ci.mjs')) as LintCi;

describe('the full lint (pnpm lint:ci)', () => {
  it('is one script for CI and for local runs', () => {
    const rootPackage = JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };
    expect(rootPackage.scripts['lint:ci']).toBe('node scripts/lint-ci.mjs');

    const workflow = readFileSync(path.join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8');
    const lintStep =
      readSteps(readJobs(workflow).find(job => job.name === 'lint')?.body ?? '').find(step =>
        step.includes('- name: Lint (errors only)')
      ) ?? '';
    expect(lintStep).toMatch(/^\s*run: pnpm lint:ci\s*$/m);
    expect(lintStep).not.toContain('eslint');
  });

  it('lints TYPED_LINT_DIR alone and ignores exactly that directory in the threaded run', () => {
    expect(lintCommands()).toEqual([
      ['--quiet', TYPED_LINT_DIR],
      ['.', '--quiet', '--ignore-pattern', `${TYPED_LINT_DIR}/**`, `--concurrency=${REST_CONCURRENCY}`],
    ]);
  });

  it('keeps every type-aware config block inside TYPED_LINT_DIR', async () => {
    const { default: config } = (await importFromRoot('eslint.config.mjs')) as { default: ConfigBlock[] };
    const typed = config.filter(
      block => block.languageOptions?.parserOptions?.projectService || block.languageOptions?.parserOptions?.project
    );
    expect(typed.length, 'no type-aware config block found').toBeGreaterThan(0);
    for (const block of typed) {
      expect(block.files, 'a type-aware block without `files` applies to the whole tree').toBeDefined();
      for (const glob of block.files ?? []) expect(glob.startsWith(`${TYPED_LINT_DIR}/`), glob).toBe(true);
    }
  });
});
