// @vitest-environment node
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { injectShellScriptHashes, inlineScriptHashes, PLACEHOLDER } from './injectShellScriptHashes.mjs';
import { SHELL_SCRIPT_HASHES } from '../server/csp/shellScriptHashes';

const sha256 = (text: string) => crypto.createHash('sha256').update(text, 'utf8').digest('base64');

const SHELL = [
  '<!DOCTYPE html><html><head><script src="/_next/static/chunks/a.js" async=""></script></head><body>',
  '<script>(function(){a()})()</script>',
  '<script id="_R_">globalThis.x=1</script>',
  '<script>self.__next_f.push([1,"</div>"])</script>',
  '</body></html>',
].join('');
const NOT_FOUND = '<html><body><script>notFound()</script></body></html>';
const PROXY_CHUNK = `var csp="script-src 'self' ${PLACEHOLDER} blob:";`;

function writeTree(nextDir: string, { shell = SHELL, chunk = PROXY_CHUNK } = {}) {
  fs.mkdirSync(path.join(nextDir, 'server/app'), { recursive: true });
  fs.mkdirSync(path.join(nextDir, 'server/chunks'), { recursive: true });
  fs.writeFileSync(path.join(nextDir, 'server/app/index.html'), shell);
  fs.writeFileSync(path.join(nextDir, 'server/app/_not-found.html'), NOT_FOUND);
  fs.writeFileSync(path.join(nextDir, 'server/chunks/proxy.js'), chunk);
  fs.writeFileSync(path.join(nextDir, 'server/chunks/proxy.js.map'), chunk);
  fs.writeFileSync(path.join(nextDir, 'server/chunks/other.js'), 'var other=1;');
}

describe('inlineScriptHashes', () => {
  it('hashes the text of each script without a src, exactly as written', () => {
    expect(inlineScriptHashes(SHELL)).toEqual([
      sha256('(function(){a()})()'),
      sha256('globalThis.x=1'),
      sha256('self.__next_f.push([1,"</div>"])'),
    ]);
  });
});

describe('injectShellScriptHashes', () => {
  let root: string;
  let nextDir: string;
  let standaloneNextDir: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-hashes-'));
    nextDir = path.join(root, '.next');
    standaloneNextDir = path.join(nextDir, 'standalone/apps/client/.next');
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('matches the placeholder the proxy compiles in', () => {
    expect(SHELL_SCRIPT_HASHES).toBe(PLACEHOLDER);
  });

  it('writes every prerendered page hash into both trees, sorted and unquoted', () => {
    writeTree(nextDir);
    writeTree(standaloneNextDir);
    const result = injectShellScriptHashes({ nextDir, standaloneNextDir });

    const expected = [...inlineScriptHashes(SHELL), sha256('notFound()')].sort();
    expect(result.hashes).toEqual(expected);
    for (const tree of [nextDir, standaloneNextDir]) {
      expect(fs.readFileSync(path.join(tree, 'server/chunks/proxy.js'), 'utf8')).toBe(
        `var csp="script-src 'self' ${expected.join(' ')} blob:";`
      );
      // Source maps and other chunks are left as they are.
      expect(fs.readFileSync(path.join(tree, 'server/chunks/proxy.js.map'), 'utf8')).toBe(PROXY_CHUNK);
      expect(fs.readFileSync(path.join(tree, 'server/chunks/other.js'), 'utf8')).toBe('var other=1;');
    }
  });

  it('patches only the .next tree when there is no standalone output', () => {
    writeTree(nextDir);
    expect(injectShellScriptHashes({ nextDir, standaloneNextDir }).trees).toEqual([nextDir]);
  });

  it('fails when a tree has no placeholder to replace', () => {
    writeTree(nextDir);
    writeTree(standaloneNextDir, { chunk: 'var csp="already patched";' });
    expect(() => injectShellScriptHashes({ nextDir, standaloneNextDir })).toThrow(/no __B4M_SHELL_SCRIPT_HASHES__/);
  });

  it('fails when the two trees serve different shells', () => {
    writeTree(nextDir);
    writeTree(standaloneNextDir, { shell: SHELL.replace('a()', 'b()') });
    expect(() => injectShellScriptHashes({ nextDir, standaloneNextDir })).toThrow(/differs/);
  });

  it('fails when the shell has no inline script', () => {
    writeTree(nextDir, { shell: '<html><body><script src="/a.js"></script></body></html>' });
    expect(() => injectShellScriptHashes({ nextDir })).toThrow(/no inline script/);
  });

  it('fails when there is no prerendered shell', () => {
    fs.mkdirSync(path.join(nextDir, 'server/chunks'), { recursive: true });
    expect(() => injectShellScriptHashes({ nextDir })).toThrow(/no prerendered shell/);
  });
});
