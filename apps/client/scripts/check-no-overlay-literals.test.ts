// @vitest-environment node
import { afterAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_SOURCE = fs.readFileSync(
  fileURLToPath(new URL('../../../scripts/check-no-overlay-literals.sh', import.meta.url)),
  'utf8'
);

// Assembled at runtime so this file does not itself contain a guarded literal.
const WORD = ['quan', 'tum'].join('');
// Bracketed so an allowlist entry does not itself match the guarded pattern.
const WORD_RE = ['quan[t]', 'um'].join('');
const GIT = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

// Runs the guard in a scratch git repo so it never inspects the real checkout.
const runGuard = (
  files: Record<string, string | Buffer>,
  allowlist: string[],
  args: string[] = [],
  env: NodeJS.ProcessEnv = process.env
) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'overlay-literals-'));
  tempDirs.push(root);
  fs.mkdirSync(path.join(root, 'scripts'));
  fs.writeFileSync(path.join(root, 'scripts/check-no-overlay-literals.sh'), SCRIPT_SOURCE);
  fs.writeFileSync(path.join(root, 'scripts/overlay-literals-allowlist.txt'), allowlist.join('\n') + '\n');
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), content);
  }
  const git = (...a: string[]) => spawnSync('git', a, { cwd: root, encoding: 'utf8' });
  git('init', '-q');
  git('add', '-A');
  const res = spawnSync('bash', ['scripts/check-no-overlay-literals.sh', ...args], {
    cwd: root,
    encoding: 'utf8',
    env,
  });
  return { status: res.status, out: res.stdout + res.stderr };
};

describe('check-no-overlay-literals.sh', () => {
  it('passes on a tree with no matches and an empty allowlist', () => {
    const { status, out } = runGuard({ 'a.txt': 'nothing here\n' }, ['# empty']);
    expect(status).toBe(0);
    expect(out).toContain('No unallowlisted overlay literals');
  });

  it('fails on an unallowlisted content match', () => {
    const { status, out } = runGuard({ 'src/a.ts': `const x = '${WORD}';\n` }, []);
    expect(status).toBe(1);
    expect(out).toContain('src/a.ts');
    expect(out).toContain('not allowlisted');
  });

  it('fails on a term embedded in a camelCase identifier', () => {
    const embedded = `is${WORD[0].toUpperCase()}${WORD.slice(1)}Enabled`;
    const { status, out } = runGuard({ 'src/a.ts': `const ${embedded} = true;\n` }, []);
    expect(status).toBe(1);
    expect(out).toContain('src/a.ts');
  });

  it('catches the short term when embedded but not inside an unrelated word', () => {
    const short = ['I', 'on', 'Q'].join('');
    expect(runGuard({ 'src/a.ts': `const is${short}Enabled = 1;\n` }, []).status).toBe(1);
    const unrelated = ['func', 'tion', 'Queue'].join('');
    expect(runGuard({ 'src/b.ts': `const ${unrelated} = 1;\n` }, ['# empty']).status).toBe(0);
  });

  it('fails on an unallowlisted path match', () => {
    const { status, out } = runGuard({ [`docs/${WORD}-notes.md`]: 'plain\n' }, []);
    expect(status).toBe(1);
    expect(out).toContain(`docs/${WORD}-notes.md`);
  });

  it('passes when the match is allowlisted by exact path', () => {
    const { status } = runGuard({ 'src/a.ts': `const x = '${WORD}';\n` }, ['src/a.ts']);
    expect(status).toBe(0);
  });

  it('fails on a stale allowlist entry', () => {
    const { status, out } = runGuard({ 'src/clean.ts': 'ok\n' }, ['src/clean.ts']);
    expect(status).toBe(1);
    expect(out).toContain('no longer match anything');
    expect(out).toContain('src/clean.ts');
  });

  it('matches re: entries against the whole path, including alternations', () => {
    const files = { [`a/${WORD}.md`]: 'x\n', [`b/${WORD}.md`]: 'x\n' };
    expect(runGuard(files, [`re:a/${WORD_RE}\\.md|b/${WORD_RE}\\.md`]).status).toBe(0);
    // An alternation must be anchored as a whole, not per branch.
    const partial = runGuard({ [`a/${WORD}.md.bak`]: 'x\n' }, [`re:a/${WORD_RE}\\.md|b/${WORD_RE}\\.md`]);
    expect(partial.status).toBe(1);
  });

  it('skips content of the exact vendored bundles but still fails the same literal elsewhere', () => {
    const literal = `const x = '${WORD}';\n`;
    expect(runGuard({ 'apps/client/public/scalar/scalar.standalone.js': literal }, ['# empty']).status).toBe(0);
    expect(runGuard({ 'apps/client/public/static/lib/mathjs@11.x.js': literal }, ['# empty']).status).toBe(0);
    const { status, out } = runGuard({ 'apps/client/public/s.js': literal }, ['# empty']);
    expect(status).toBe(1);
    expect(out).toContain('apps/client/public/s.js');
  });

  it('still scans other files next to the vendored bundles', () => {
    const literal = `const x = '${WORD}';\n`;
    for (const name of ['apps/client/public/scalar/README.md', 'apps/client/public/static/lib/d3@7.x.js']) {
      const { status, out } = runGuard({ [name]: literal }, ['# empty']);
      expect(status).toBe(1);
      expect(out).toContain(name);
    }
  });

  it('still fails a path-name match inside a vendored dir', () => {
    const name = `apps/client/public/scalar/${WORD}.js`;
    const { status, out } = runGuard({ [name]: 'plain\n' }, ['# empty']);
    expect(status).toBe(1);
    expect(out).toContain(name);
  });

  it('passes files whose only matches are known third-party tokens', () => {
    const dep = ['asn1-x509-post-', WORD].join('');
    const key = ['POT', 'ION', 'QUEST_API_KEY'].join('');
    const short = ['Q', 'Ubo'].join('');
    const files = {
      'pnpm-lock.yaml': `  '@peculiar/${dep}@2.10.0':\n`,
      'src/secrets.ts': `  ${key}: {\n`,
      'docs-site/pnpm-lock.yaml': `    resolution: {integrity: sha512-aS9s${short}D+9p/Q==}\n`,
    };
    expect(runGuard(files, ['# empty']).status).toBe(0);
  });

  it('fails a file that has a known token and a real literal on another line', () => {
    const dep = ['asn1-x509-post-', WORD].join('');
    const files = { 'pnpm-lock.yaml': `  '@peculiar/${dep}@2.10.0':\n  '@acme/${WORD}-sdk@1.0.0':\n` };
    const { status, out } = runGuard(files, ['# empty']);
    expect(status).toBe(1);
    expect(out).toContain('pnpm-lock.yaml');
  });

  it('strips integrity hashes only in lockfiles', () => {
    const line = `integrity: sha1-${WORD}}\n`;
    expect(runGuard({ 'pnpm-lock.yaml': line }, ['# empty']).status).toBe(0);
    const { status, out } = runGuard({ 'src/notes.txt': line }, ['# empty']);
    expect(status).toBe(1);
    expect(out).toContain('src/notes.txt');
  });

  it('does not strip a literal glued after a lockfile integrity hash', () => {
    const { status } = runGuard({ 'pnpm-lock.yaml': `integrity: sha512-abc=${WORD}\n` }, ['# empty']);
    expect(status).toBe(1);
  });

  it('fails a content match in a file with a non-ASCII path', () => {
    const name = 'src/caf\u00e9.ts';
    const { status, out } = runGuard({ [name]: `const x = '${WORD}';\n` }, ['# empty']);
    expect(status).toBe(1);
    expect(out).toContain(name);
  });

  it('fails a content match in a file that is not valid UTF-8', () => {
    const latin1 = Buffer.from(`caf\u00e9 '${WORD}'\n`, 'latin1');
    const { status, out } = runGuard({ 'src/latin1.txt': latin1 }, ['# empty']);
    expect(status).toBe(1);
    expect(out).toContain('src/latin1.txt');
  });

  it('strips a benign token from a non-UTF-8 file under a UTF-8 locale', () => {
    const key = ['POT', 'ION', 'QUEST'].join('');
    const latin1 = Buffer.from(`caf\u00e9 ${key}\n`, 'latin1');
    const env = { ...process.env, LC_ALL: 'en_US.UTF-8' };
    expect(runGuard({ 'src/latin1.txt': latin1 }, ['# empty'], [], env).status).toBe(0);
  });

  it('fails closed when a candidate cannot be stripped', () => {
    const realSed = spawnSync('sh', ['-c', 'command -v sed'], { encoding: 'utf8' }).stdout.trim();
    const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), 'overlay-literals-sed-'));
    tempDirs.push(shimDir);
    fs.writeFileSync(path.join(shimDir, 'sed'), `#!/bin/sh\ncase "$1" in -E) exit 4 ;; esac\nexec ${realSed} "$@"\n`, {
      mode: 0o755,
    });
    const env = { ...process.env, PATH: `${shimDir}${path.delimiter}${process.env.PATH ?? ''}` };
    const key = ['POT', 'ION', 'QUEST'].join('');
    const { status, out } = runGuard({ 'src/secrets.ts': `${key}\n` }, ['# empty'], [], env);
    expect(status).toBe(1);
    expect(out).toContain('src/secrets.ts');
  });

  it.each([
    ['mktemp', 'exit 1'],
    ['git', `for a; do [ "$a" = ls-files ] && exit 128; done\nexec ${GIT} "$@"`],
  ])('fails closed when %s fails', (tool, body) => {
    const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), 'overlay-literals-shim-'));
    tempDirs.push(shimDir);
    fs.writeFileSync(path.join(shimDir, tool), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    const env = { ...process.env, PATH: `${shimDir}${path.delimiter}${process.env.PATH ?? ''}` };
    const files = { [`src/${WORD}.ts`]: 'plain\n', 'src/a.ts': `const x = '${WORD}';\n` };
    for (const args of [[], ['--list']]) {
      expect(runGuard(files, ['# empty'], args, env).status).toBeGreaterThan(1);
    }
  });

  it('--list omits skipped and benign-only files', () => {
    const files = {
      'apps/client/public/scalar/scalar.standalone.js': `'${WORD}'\n`,
      'src/secrets.ts': `${['POT', 'ION', 'QUEST'].join('')}\n`,
      'src/a.ts': `const x = '${WORD}';\n`,
    };
    const { status, out } = runGuard(files, [], ['--list']);
    expect(status).toBe(0);
    expect(out.trim()).toBe('src/a.ts');
  });

  it('--list prints matching paths without consulting the allowlist', () => {
    const { status, out } = runGuard({ 'src/a.ts': `const x = '${WORD}';\n`, 'b.txt': 'ok\n' }, [], ['--list']);
    expect(status).toBe(0);
    expect(out.trim()).toBe('src/a.ts');
  });
});
