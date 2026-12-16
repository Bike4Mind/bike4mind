// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { cleanPremiumRuntimeAssets, copyPremiumRuntimeAssets } from './copy-premium-runtime-assets.mjs';

let root: string;
let publicDir: string;

function writeJson(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}

// One overlay whose fake package ships each of `files`, every one declared for public/ under its own name.
function addOverlayWithAssets(files: string[]) {
  const overlayDir = path.join(root, 'packages/premium/acme');
  const pkgDir = path.join(overlayDir, 'node_modules/fakepkg');
  writeJson(path.join(pkgDir, 'package.json'), { name: 'fakepkg', main: 'index.js' });
  fs.writeFileSync(path.join(pkgDir, 'index.js'), 'module.exports = {};');
  for (const file of files) fs.writeFileSync(path.join(pkgDir, file), `bytes of ${file}`);
  writeJson(path.join(overlayDir, 'package.json'), {
    name: '@bike4mind/premium-acme',
    b4mContributions: {
      runtimeAssets: files.map(file => ({ package: 'fakepkg', file, to: file, targets: ['public'] })),
    },
  });
}

const manifest = () => fs.readFileSync(path.join(publicDir, '.gitignore'), 'utf8').split('\n');

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'copy-runtime-assets-'));
  publicDir = path.join(root, 'apps/client/public');
  fs.mkdirSync(publicDir, { recursive: true });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('copyPremiumRuntimeAssets', () => {
  it('does nothing and writes no manifest on an open-core tree', () => {
    expect(copyPremiumRuntimeAssets({ repoRoot: root, publicDir })).toEqual([]);
    expect(fs.readdirSync(publicDir)).toEqual([]);
  });

  it('copies each asset to public/<to> and lists it in the generated .gitignore', () => {
    addOverlayWithAssets(['a.wasm']);
    expect(copyPremiumRuntimeAssets({ repoRoot: root, publicDir })).toEqual(['a.wasm']);
    expect(fs.readFileSync(path.join(publicDir, 'a.wasm'), 'utf8')).toBe('bytes of a.wasm');
    expect(manifest()).toEqual(expect.arrayContaining(['/.gitignore', '/a.wasm']));
  });

  it('never overwrites a file the app already ships under that name', () => {
    fs.writeFileSync(path.join(publicDir, 'a.wasm'), 'app file');
    addOverlayWithAssets(['a.wasm']);
    expect(copyPremiumRuntimeAssets({ repoRoot: root, publicDir })).toEqual([]);
    expect(fs.readFileSync(path.join(publicDir, 'a.wasm'), 'utf8')).toBe('app file');
    expect(fs.existsSync(path.join(publicDir, '.gitignore'))).toBe(false);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('public/a.wasm already exists'));
  });

  it('replaces its own earlier copy and drops one no longer declared', () => {
    addOverlayWithAssets(['a.wasm', 'b.wasm']);
    copyPremiumRuntimeAssets({ repoRoot: root, publicDir });
    addOverlayWithAssets(['a.wasm']);
    expect(copyPremiumRuntimeAssets({ repoRoot: root, publicDir })).toEqual(['a.wasm']);
    expect(fs.existsSync(path.join(publicDir, 'b.wasm'))).toBe(false);
    expect(manifest()).not.toContain('/b.wasm');
  });

  it('leaves a git-tracked file alone even when a stale manifest lists its name', () => {
    addOverlayWithAssets(['a.wasm']);
    copyPremiumRuntimeAssets({ repoRoot: root, publicDir });
    fs.writeFileSync(path.join(publicDir, 'a.wasm'), 'app file');
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['add', '-f', 'apps/client/public/a.wasm'], { cwd: root });

    expect(copyPremiumRuntimeAssets({ repoRoot: root, publicDir })).toEqual([]);
    expect(fs.readFileSync(path.join(publicDir, 'a.wasm'), 'utf8')).toBe('app file');
    expect(fs.existsSync(path.join(publicDir, '.gitignore'))).toBe(false);
  });
});

describe('cleanPremiumRuntimeAssets', () => {
  it('deletes only the listed copies and the manifest', () => {
    fs.writeFileSync(path.join(publicDir, 'favicon.ico'), 'app file');
    addOverlayWithAssets(['a.wasm']);
    copyPremiumRuntimeAssets({ repoRoot: root, publicDir });
    cleanPremiumRuntimeAssets({ publicDir });
    expect(fs.readdirSync(publicDir)).toEqual(['favicon.ico']);
  });
});
