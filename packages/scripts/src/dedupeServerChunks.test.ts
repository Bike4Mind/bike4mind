import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Exercises apps/client/scripts/dedupeServerChunks.mjs, which deletes chunks from the standalone tree
 * OpenNext packages the hosted server function from. Run as a subprocess: postbuild depends on its
 * exit code.
 */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const SCRIPT = path.join(REPO_ROOT, 'apps', 'client', 'scripts', 'dedupeServerChunks.mjs');

let tmpRoot: string;
let nextDir: string;
let standaloneNext: string;

function runScript(args: string[]): { status: number; output: string } {
  try {
    const stdout = execFileSync('node', [SCRIPT, ...args], { encoding: 'utf8', stdio: 'pipe' });
    return { status: 0, output: stdout };
  } catch (err) {
    const e = err as { status: number; stdout: string; stderr: string };
    return { status: e.status, output: `${e.stdout}${e.stderr}` };
  }
}

function write(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

const server = (...parts: string[]) => path.join(standaloneNext, 'server', ...parts);
const routeLoading = (...chunks: string[]) => chunks.map(chunk => `R.c("server/chunks/${chunk}")`).join('\n');
const readTrace = (file: string) => (JSON.parse(fs.readFileSync(file, 'utf8')) as { files: string[] }).files;
const dedupe = () => runScript(['--if-standalone', `--standalone-next=${standaloneNext}`, nextDir]);

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dedupe-server-chunks-'));
  nextDir = path.join(tmpRoot, '.next');
  standaloneNext = path.join(nextDir, 'standalone', 'apps', 'client', '.next');
});

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('dedupeServerChunks.mjs', () => {
  it('keeps the first name of identical chunks and points routes and traces at it', () => {
    write(server('chunks', 'b_copy._.js'), 'module.exports=[1,()=>{}]');
    write(server('chunks', 'a_kept._.js'), 'module.exports=[1,()=>{}]');
    write(server('chunks', 'c_other._.js'), 'module.exports=[2,()=>{}]');
    write(server('pages', 'api', 'x.js'), routeLoading('b_copy._.js', 'c_other._.js'));
    write(
      path.join(nextDir, 'server', 'pages', 'api', 'x.js.nft.json'),
      JSON.stringify({
        version: 1,
        files: ['../../chunks/a_kept._.js', '../../chunks/b_copy._.js', '../../chunks/c_other._.js'],
      })
    );

    const { status, output } = dedupe();

    expect(status, output).toBe(0);
    expect(fs.existsSync(server('chunks', 'b_copy._.js'))).toBe(false);
    expect(fs.existsSync(server('chunks', 'a_kept._.js'))).toBe(true);
    expect(fs.readFileSync(server('pages', 'api', 'x.js'), 'utf8')).toBe(routeLoading('a_kept._.js', 'c_other._.js'));
    expect(readTrace(path.join(nextDir, 'server', 'pages', 'api', 'x.js.nft.json'))).toEqual([
      '../../chunks/a_kept._.js',
      '../../chunks/c_other._.js',
    ]);
  });

  it('repeats until chunks that differed only by a removed copy are merged too', () => {
    write(server('chunks', 'a._.js'), 'leaf');
    write(server('chunks', 'b._.js'), 'leaf');
    write(server('chunks', 'p._.js'), 'load("server/chunks/a._.js")');
    write(server('chunks', 'q._.js'), 'load("server/chunks/b._.js")');
    write(
      path.join(nextDir, 'server', 'pages', 'r.js.nft.json'),
      JSON.stringify({ version: 1, files: ['../chunks/q._.js', '../chunks/b._.js'] })
    );

    const { status, output } = dedupe();

    expect(status, output).toBe(0);
    expect(fs.readdirSync(server('chunks')).sort()).toEqual(['a._.js', 'p._.js']);
    expect(readTrace(path.join(nextDir, 'server', 'pages', 'r.js.nft.json'))).toEqual([
      '../chunks/p._.js',
      '../chunks/a._.js',
    ]);
  });

  it('never merges identical chunks in different directories', () => {
    write(server('chunks', 'a._.js'), 'same');
    write(server('chunks', 'ssr', 'a._.js'), 'same');

    expect(dedupe().status).toBe(0);
    expect(fs.existsSync(server('chunks', 'ssr', 'a._.js'))).toBe(true);
    expect(fs.existsSync(server('chunks', 'a._.js'))).toBe(true);
  });

  it('leaves a reference whose name only ends like a removed copy', () => {
    write(server('chunks', 'a._.js'), 'same');
    write(server('chunks', 'b._.js'), 'same');
    write(server('pages', 'x.js'), 'R.c("server/chunks/xb._.js")\nR.c("server/chunks/b._.js.map")');

    expect(dedupe().status).toBe(0);
    expect(fs.readFileSync(server('pages', 'x.js'), 'utf8')).toBe(
      'R.c("server/chunks/xb._.js")\nR.c("server/chunks/b._.js.map")'
    );
  });

  it('rewrites standalone manifests, root-level traces and the root instrumentation entry', () => {
    write(server('chunks', 'a._.js'), 'same');
    write(server('chunks', 'b._.js'), 'same');
    write(server('app', 'page_client-reference-manifest.json'), '{"chunks":["server/chunks/b._.js"]}');
    write(
      path.join(nextDir, 'next-server.js.nft.json'),
      JSON.stringify({ version: 1, files: ['server/chunks/b._.js'] })
    );
    write(
      path.join(nextDir, 'server', 'instrumentation.js.nft.json'),
      JSON.stringify({ version: 1, files: ['chunks/b._.js'] })
    );
    write(path.join(nextDir, 'server', 'instrumentation.js'), routeLoading('b._.js'));

    const { status, output } = dedupe();

    expect(status, output).toBe(0);
    expect(fs.readFileSync(server('app', 'page_client-reference-manifest.json'), 'utf8')).toBe(
      '{"chunks":["server/chunks/a._.js"]}'
    );
    expect(readTrace(path.join(nextDir, 'next-server.js.nft.json'))).toEqual(['server/chunks/a._.js']);
    expect(readTrace(path.join(nextDir, 'server', 'instrumentation.js.nft.json'))).toEqual(['chunks/a._.js']);
    expect(fs.readFileSync(path.join(nextDir, 'server', 'instrumentation.js'), 'utf8')).toBe(routeLoading('a._.js'));
  });

  it('never rewrites a client chunk that shares a removed server chunk name', () => {
    write(server('chunks', 'a._.js'), 'same');
    write(server('chunks', 'b._.js'), 'same');
    write(server('pages', 'x.js'), 'load("static/chunks/b._.js")');

    expect(dedupe().status).toBe(0);
    expect(fs.readFileSync(server('pages', 'x.js'), 'utf8')).toBe('load("static/chunks/b._.js")');
  });

  it('fails when a deleted chunk is still named in a spelling it cannot rewrite', () => {
    write(server('chunks', 'a._.js'), 'same');
    write(server('chunks', 'b._.js'), 'same');
    write(server('pages', 'x.json'), '{"file":"chunks\\\\b._.js"}');

    const { status, output } = dedupe();

    expect(status).toBe(1);
    expect(output).toContain('deleted chunks are still referenced');
    expect(output).toContain('b._.js');
  });

  it('is a no-op without a standalone build when --if-standalone is set', () => {
    fs.mkdirSync(nextDir, { recursive: true });
    const { status, output } = dedupe();
    expect(status).toBe(0);
    expect(output).toContain('nothing to dedupe');
  });

  it('fails when the standalone tree has no server chunks', () => {
    fs.mkdirSync(path.join(nextDir, 'standalone'), { recursive: true });
    expect(dedupe().status).toBe(1);
  });
});
