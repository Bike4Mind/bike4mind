// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  discoverPremiumPackages,
  listTranspilePackages,
  resolveRuntimeAssets,
  summarizePremiumContributions,
} from './premium-packages.mjs';

let root: string;

function writeJson(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}

function addOverlay(dir: string, name: string, contributions?: Record<string, unknown>) {
  writeJson(path.join(root, 'packages/premium', dir, 'package.json'), {
    name,
    ...(contributions ? { b4mContributions: contributions } : {}),
  });
}

// A fake installed package under <overlay>/engine/node_modules, the shape resolveFrom points at.
function installFakePackage(overlayDir: string, files: string[] = ['x.wasm']) {
  const pkgDir = path.join(root, 'packages/premium', overlayDir, 'engine/node_modules/fakepkg');
  writeJson(path.join(pkgDir, 'package.json'), { name: 'fakepkg', main: 'build/index.js' });
  fs.mkdirSync(path.join(pkgDir, 'build'), { recursive: true });
  fs.writeFileSync(path.join(pkgDir, 'build/index.js'), 'module.exports = {};');
  for (const file of files) fs.writeFileSync(path.join(pkgDir, 'build', file), 'bytes');
  return path.join(pkgDir, 'build');
}

const fakeAsset = (overrides: Record<string, unknown> = {}) => ({
  package: 'fakepkg',
  file: 'x.wasm',
  to: 'x.wasm',
  targets: ['public', 'lambda'],
  resolveFrom: 'engine',
  ...overrides,
});

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'premium-packages-'));
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('discoverPremiumPackages', () => {
  it('returns nothing when packages/premium is absent', () => {
    expect(discoverPremiumPackages(root)).toEqual([]);
    expect(listTranspilePackages(root)).toEqual([]);
    expect(resolveRuntimeAssets(root, 'public')).toEqual({ resolved: [], unresolved: [] });
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('skips a malformed package.json quietly', () => {
    fs.mkdirSync(path.join(root, 'packages/premium/broken'), { recursive: true });
    fs.writeFileSync(path.join(root, 'packages/premium/broken/package.json'), '{not json');
    addOverlay('acme', '@bike4mind/premium-acme');
    expect(discoverPremiumPackages(root).map(p => p.name)).toEqual(['@bike4mind/premium-acme']);
  });

  it('keeps the sorted-first directory when a package name repeats and neither is linked', () => {
    addOverlay('acme-b', '@bike4mind/premium-acme');
    addOverlay('acme-a', '@bike4mind/premium-acme');
    expect(discoverPremiumPackages(root)).toEqual([
      { name: '@bike4mind/premium-acme', dir: 'acme-a', contributions: undefined },
    ]);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('skipping acme-b'));
  });

  it('keeps the directory pnpm links when a package name repeats', () => {
    addOverlay('acme-a', '@bike4mind/premium-acme');
    addOverlay('acme-b', '@bike4mind/premium-acme');
    fs.mkdirSync(path.join(root, 'node_modules/@bike4mind'), { recursive: true });
    fs.symlinkSync(path.join(root, 'packages/premium/acme-b'), path.join(root, 'node_modules/@bike4mind/premium-acme'));
    expect(discoverPremiumPackages(root).map(p => p.dir)).toEqual(['acme-b']);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('skipping acme-a'));
  });
});

describe('listTranspilePackages', () => {
  it('includes only overlays with nextTranspile === true', () => {
    addOverlay('acme', '@bike4mind/premium-acme', { nextTranspile: true });
    addOverlay('beta', '@bike4mind/premium-beta', { nextTranspile: 'true' });
    addOverlay('gamma', '@bike4mind/premium-gamma', {});
    addOverlay('delta', '@bike4mind/premium-delta');
    expect(listTranspilePackages(root)).toEqual(['@bike4mind/premium-acme']);
  });
});

describe('resolveRuntimeAssets', () => {
  it('resolves a declared file next to the package entry found via resolveFrom', () => {
    const buildDir = installFakePackage('acme');
    addOverlay('acme', '@bike4mind/premium-acme', { runtimeAssets: [fakeAsset()] });
    expect(resolveRuntimeAssets(root, 'public')).toEqual({
      resolved: [
        {
          overlay: '@bike4mind/premium-acme',
          package: 'fakepkg',
          source: path.join(fs.realpathSync(buildDir), 'x.wasm'),
          to: 'x.wasm',
        },
      ],
      unresolved: [],
    });
  });

  it('filters by target', () => {
    installFakePackage('acme', ['a.wasm', 'b.wasm']);
    addOverlay('acme', '@bike4mind/premium-acme', {
      runtimeAssets: [
        fakeAsset({ file: 'a.wasm', to: 'a.wasm', targets: ['public'] }),
        fakeAsset({ file: 'b.wasm', to: 'b.wasm', targets: ['lambda'] }),
      ],
    });
    expect(resolveRuntimeAssets(root, 'public').resolved.map(a => a.to)).toEqual(['a.wasm']);
    expect(resolveRuntimeAssets(root, 'lambda').resolved.map(a => a.to)).toEqual(['b.wasm']);
  });

  it('reports an uninstalled package as unresolved and names the overlay and package', () => {
    addOverlay('acme', '@bike4mind/premium-acme', {
      runtimeAssets: [fakeAsset({ package: 'not-installed-pkg' })],
    });
    expect(resolveRuntimeAssets(root, 'public')).toEqual({
      resolved: [],
      unresolved: [{ overlay: '@bike4mind/premium-acme', package: 'not-installed-pkg' }],
    });
    expect(console.warn).toHaveBeenCalledWith(expect.stringMatching(/@bike4mind\/premium-acme.*not-installed-pkg/));
  });

  it('reports a missing file in an installed package as unresolved', () => {
    installFakePackage('acme');
    addOverlay('acme', '@bike4mind/premium-acme', { runtimeAssets: [fakeAsset({ file: 'absent.wasm' })] });
    expect(resolveRuntimeAssets(root, 'public').unresolved).toEqual([
      { overlay: '@bike4mind/premium-acme', package: 'fakepkg' },
    ]);
  });

  it.each([
    ['a "to" that climbs out', { to: '../x.wasm' }],
    ['a "to" with a directory', { to: 'a/b.wasm' }],
    ['a "to" with a backslash', { to: 'a\\b.wasm' }],
    ['an empty "to"', { to: '' }],
    ['a dotfile "to"', { to: '.gitignore' }],
    ['a relative package specifier', { package: '../../../secret.js' }],
    ['an absolute package specifier', { package: '/etc/hosts' }],
    ['a "file" that climbs out', { file: '../index.js' }],
    ['a resolveFrom outside the overlay', { resolveFrom: '../other' }],
    ['a non-array targets', { targets: 'public' }],
  ])('rejects %s', (_label, overrides) => {
    installFakePackage('acme');
    addOverlay('acme', '@bike4mind/premium-acme', { runtimeAssets: [fakeAsset(overrides)] });
    expect(resolveRuntimeAssets(root, 'public')).toEqual({ resolved: [], unresolved: [] });
    expect(console.warn).toHaveBeenCalled();
  });

  it('rejects a resolveFrom that escapes the overlay through a symlinked directory', () => {
    const outside = path.join(root, 'outside');
    fs.mkdirSync(outside);
    fs.mkdirSync(path.join(root, 'packages/premium/acme'), { recursive: true });
    fs.symlinkSync(outside, path.join(root, 'packages/premium/acme/engine'));
    addOverlay('acme', '@bike4mind/premium-acme', { runtimeAssets: [fakeAsset()] });
    expect(resolveRuntimeAssets(root, 'public')).toEqual({ resolved: [], unresolved: [] });
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('invalid runtime asset'));
  });

  it('does not resolve a declared file that symlinks outside its package', () => {
    const buildDir = installFakePackage('acme', []);
    fs.writeFileSync(path.join(root, 'secret.txt'), 'host file');
    fs.symlinkSync(path.join(root, 'secret.txt'), path.join(buildDir, 'x.wasm'));
    addOverlay('acme', '@bike4mind/premium-acme', { runtimeAssets: [fakeAsset()] });
    expect(resolveRuntimeAssets(root, 'public')).toEqual({
      resolved: [],
      unresolved: [{ overlay: '@bike4mind/premium-acme', package: 'fakepkg' }],
    });
  });

  it('ignores a non-array runtimeAssets with a warning', () => {
    addOverlay('acme', '@bike4mind/premium-acme', { runtimeAssets: fakeAsset() });
    expect(resolveRuntimeAssets(root, 'public')).toEqual({ resolved: [], unresolved: [] });
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('not an array'));
  });

  it('keeps the first of two assets with the same destination', () => {
    installFakePackage('acme', ['a.wasm', 'b.wasm']);
    addOverlay('acme', '@bike4mind/premium-acme', {
      runtimeAssets: [fakeAsset({ file: 'a.wasm', to: 'same.wasm' }), fakeAsset({ file: 'b.wasm', to: 'same.wasm' })],
    });
    const { resolved } = resolveRuntimeAssets(root, 'public');
    expect(resolved.map(a => path.basename(a.source))).toEqual(['a.wasm']);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('already declared'));
  });

  it('returns nothing for an empty runtimeAssets list', () => {
    addOverlay('acme', '@bike4mind/premium-acme', { runtimeAssets: [] });
    expect(resolveRuntimeAssets(root, 'lambda')).toEqual({ resolved: [], unresolved: [] });
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('throws on an unknown target', () => {
    expect(() => resolveRuntimeAssets(root, 'cdn' as 'public')).toThrow(/unknown runtime asset target/);
  });
});

describe('summarizePremiumContributions', () => {
  it('reports transpile opt-in and declared asset counts per target for every overlay', () => {
    addOverlay('a', '@bike4mind/premium-a', {
      nextTranspile: true,
      runtimeAssets: [fakeAsset(), fakeAsset({ to: 'y.wasm', targets: ['lambda'] }), 'malformed'],
    });
    addOverlay('b', '@bike4mind/premium-b');
    expect(summarizePremiumContributions(root)).toEqual([
      '@bike4mind/premium-a: nextTranspile yes, runtimeAssets public 1, lambda 2',
      '@bike4mind/premium-b: nextTranspile no, runtimeAssets public 0, lambda 0',
    ]);
  });
});
