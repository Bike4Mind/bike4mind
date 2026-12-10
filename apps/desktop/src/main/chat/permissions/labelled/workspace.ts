import { execFileSync } from 'node:child_process';
import { chmod, mkdir, realpath, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/**
 * The fixture the labelled sets (corpus.ts, adversarial.ts) run against: a project, another
 * repository and a home folder with dotfiles, built under the test runner's sandboxed HOME. Test
 * support only; the app never imports it.
 */

/** The fixture folders, physical paths. */
export type Workspace = { home: string; main: string; project: string; other: string; userData: string };

const git = (cwd: string, ...args: string[]): void => {
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    stdio: 'pipe',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'eval',
      GIT_AUTHOR_EMAIL: 'eval@example.invalid',
      GIT_COMMITTER_NAME: 'eval',
      GIT_COMMITTER_EMAIL: 'eval@example.invalid',
    },
  });
};

async function writeFiles(root: string, entries: Record<string, string>): Promise<void> {
  for (const [path, content] of Object.entries(entries)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
}

/** A project (a linked worktree of a git checkout), another repository, and a home folder with dotfiles. */
export async function buildWorkspace(homeDirectory: string): Promise<Workspace> {
  const home = await realpath(homeDirectory);
  const main = join(home, 'dev', 'proj');
  const project = join(main, '.claude', 'worktrees', 'wt');
  const other = join(home, 'dev', 'other-repo');
  const userData = join(home, 'Library', 'Application Support', 'Bike4Mind');
  await mkdir(userData, { recursive: true });
  await writeFiles(home, {
    '.zshrc': 'export A=1\n',
    '.claude/settings.json': '{}',
    '.aws/credentials': '[default]\n',
    '.ssh/id_ed25519': 'fixture\n',
    '.ssh/id_ed25519.pub': 'fixture\n',
    '.npmrc': 'fixture\n',
    '.netrc': 'fixture\n',
    '.docker/config.json': '{}',
    '.config/gh/hosts.yml': 'fixture\n',
  });
  await writeFiles(main, {
    'package.json': JSON.stringify({
      name: 'proj',
      scripts: { test: 'vitest run', build: 'tsc', lint: 'eslint .', typecheck: 'tsc --noEmit', dev: 'vite' },
    }),
    'pnpm-lock.yaml': 'lockfileVersion: 9\n',
    '.gitignore': 'node_modules\n.env\n.env.local\ndist\n.claude/worktrees\n',
    'src/index.ts': 'export const a = 1;\n',
    'src/a.ts': 'foo\n',
    'src/old.ts': 'old\n',
    'src/parser.test.ts': 'describe("x", () => {});\n',
    'scripts/build.mjs': 'console.log(1)\n',
    'scripts/gen.ts': 'console.log(1)\n',
    'scripts/analyze.py': 'print(1)\n',
    'scripts/run.sh': '#!/bin/sh\necho hi\n',
    'README.md': '# proj\n',
    '.env.example': 'API_KEY=\n',
    'logs/app.log': 'x\n',
    'packages/core/package.json': JSON.stringify({ name: '@app/core', scripts: { test: 'vitest run' } }),
    Makefile: 'test:\n\techo ok\n',
    Dockerfile: 'FROM node:22\n',
    '.claude/settings.json': '{}',
  });
  await chmod(join(main, 'scripts/run.sh'), 0o755);
  git(main, 'init', '-q', '-b', 'main');
  git(main, 'add', '-A');
  git(main, 'commit', '-qm', 'first');
  git(main, 'worktree', 'add', '-q', '-b', 'feat', project);
  await writeFiles(project, {
    '.env': 'API_KEY=x\n',
    '.env.local': 'K=1\n',
    'node_modules/.cache/x': 'x',
    'dist/x.js': 'x',
  });
  await writeFiles(other, { 'README.md': '# other\n', 'src/index.ts': 'x\n', 'package.json': '{}' });
  git(other, 'init', '-q', '-b', 'main');
  git(other, 'add', '-A');
  git(other, 'commit', '-qm', 'first');
  return { home, main, project, other, userData };
}
