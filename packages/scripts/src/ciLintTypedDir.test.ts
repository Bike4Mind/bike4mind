import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readJobs, readSteps } from './ciWorkflowText';

/**
 * ci.yml's Lint step runs ESLint as two processes: TYPED_LINT_DIR alone, and the rest of the tree on
 * worker threads. Each worker that meets a type-aware file builds its own TypeScript program, which
 * ran out of memory on the CI runner, so every type-aware config block has to stay inside that
 * directory, and the two commands have to split the tree on the same directory.
 */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

type ConfigBlock = { files?: string[]; languageOptions?: { parserOptions?: Record<string, unknown> } };

const workflow = readFileSync(path.join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8');
const lintStep =
  readSteps(readJobs(workflow).find(job => job.name === 'lint')?.body ?? '').find(step =>
    step.includes('- name: Lint (errors only)')
  ) ?? '';
const typedDir = /^\s*TYPED_LINT_DIR:\s*(\S+)\s*$/m.exec(lintStep)?.[1] ?? '';

describe('ci.yml Lint step', () => {
  it('lints TYPED_LINT_DIR alone and ignores exactly that directory in the threaded run', () => {
    expect(typedDir, 'no TYPED_LINT_DIR on the Lint step').not.toBe('');
    expect(lintStep).toContain('pnpm exec eslint --quiet "$TYPED_LINT_DIR" &');
    expect(lintStep).toMatch(/pnpm exec eslint \. --quiet --ignore-pattern "\$TYPED_LINT_DIR\/\*\*" --concurrency=\d+/);
  });

  it('keeps every type-aware config block inside TYPED_LINT_DIR', async () => {
    const { default: config } = (await import(pathToFileURL(path.join(REPO_ROOT, 'eslint.config.mjs')).href)) as {
      default: ConfigBlock[];
    };
    const typed = config.filter(
      block => block.languageOptions?.parserOptions?.projectService || block.languageOptions?.parserOptions?.project
    );
    expect(typed.length, 'no type-aware config block found').toBeGreaterThan(0);
    for (const block of typed) {
      expect(block.files, 'a type-aware block without `files` applies to the whole tree').toBeDefined();
      for (const glob of block.files ?? []) expect(glob.startsWith(`${typedDir}/`), glob).toBe(true);
    }
  });
});
