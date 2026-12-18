import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { captureEphemeralSource, runWithEphemeralSource } from './ephemeral';
import { generateKeyPair } from './primitives';
import { RelayClientHandshake } from './relayHandshake';
import { withFixedEphemeral } from './testing';

const PACKAGE_ROOT = resolve(__dirname, '../../..');
const SHARED_ROOT = resolve(__dirname, '..');
const TESTING_MODULE = resolve(__dirname, 'testing');
const EPHEMERAL_MODULE = resolve(__dirname, 'ephemeral');
const SKIPPED_DIRECTORIES = new Set(['node_modules', 'out', 'dist', 'build', 'target', '.turbo']);
const IMPORT_SPECIFIER = /(?:\bfrom\s+|\bimport\s*\(\s*|\brequire\s*\(\s*)(['"`])([^'"`]+)\1/g;

function listSourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return SKIPPED_DIRECTORIES.has(entry.name) ? [] : listSourceFiles(path);
    return /\.(ts|tsx|mts|cts)$/.test(entry.name) ? [path] : [];
  });
}

/** Resolves a relative or `@shared/` specifier to an extensionless absolute path. */
function resolveSpecifier(file: string, specifier: string): string | null {
  const base = specifier.startsWith('@shared/')
    ? join(SHARED_ROOT, specifier.slice('@shared/'.length))
    : specifier.startsWith('.')
      ? resolve(dirname(file), specifier)
      : null;
  return base?.replace(/\.(ts|tsx|mts|cts|js|mjs|cjs)$/, '').replace(/\/index$/, '') ?? null;
}

type SourceFile = { text: string; imports: Set<string> };
let sources: Map<string, SourceFile> | null = null;
/** Every TypeScript file in the package with what it imports, read once for all the checks below. */
function sourceFiles(): Map<string, SourceFile> {
  sources ??= new Map(
    listSourceFiles(PACKAGE_ROOT).map(file => {
      const text = readFileSync(file, 'utf8');
      const imports = [...text.matchAll(IMPORT_SPECIFIER)].map(match => resolveSpecifier(file, match[2]));
      return [file, { text, imports: new Set(imports.filter(target => target !== null)) }];
    })
  );
  return sources;
}

const isTestFile = (file: string): boolean => /\.test\.tsx?$/.test(file);
const isFixture = (file: string): boolean => file.includes('/__fixtures__/');
const fromRoot = (file: string): string => relative(PACKAGE_ROOT, file);
const withoutExtension = (file: string): string => file.replace(/\.(ts|tsx|mts|cts)$/, '');

/**
 * Every file that reaches `target` through imports. Tests end a chain; everything else, fixtures
 * included, passes it on, so a production file importing a fixture that imports `target` is caught.
 */
function transitiveImporters(target: string): string[] {
  const reached = new Set<string>();
  let frontier = new Set([target]);
  while (frontier.size > 0) {
    const next = new Set<string>();
    for (const [file, { imports }] of sourceFiles()) {
      if (reached.has(file) || ![...frontier].some(module => imports.has(module))) continue;
      reached.add(file);
      if (!isTestFile(file)) next.add(withoutExtension(file));
    }
    frontier = next;
  }
  return [...reached];
}

describe('test-only ephemeral keys stay out of production code', () => {
  // Reading every file in the package is the slow part (~1.5s); do it once, as setup.
  beforeAll(() => {
    sourceFiles();
  });

  it('resolves every import form the guard relies on', () => {
    const here = join(__dirname, 'x.ts');
    expect(resolveSpecifier(here, '@shared/secureChannel/testing')).toBe(TESTING_MODULE);
    expect(resolveSpecifier(here, './testing.mts')).toBe(TESTING_MODULE);
    const specifiers = [
      "import { a } from './testing';",
      "export * from './testing';",
      "await import('./testing');",
      'await import(`./testing`);',
    ].map(line => [...line.matchAll(IMPORT_SPECIFIER)].map(match => match[2]));
    expect(specifiers).toEqual([['./testing'], ['./testing'], ['./testing'], ['./testing']]);
  });

  it('only tests reach secureChannel/testing, directly or through fixtures', () => {
    const importers = transitiveImporters(TESTING_MODULE).map(fromRoot);
    // Non-vacuous: a direct test importer and a fixture passthrough are both found.
    expect(importers).toContain('src/shared/secureChannel/vectors.test.ts');
    expect(importers).toContain('src/shared/secureChannel/__fixtures__/vectorFile.ts');
    expect(importers.filter(file => !isTestFile(file) && !isFixture(file))).toEqual([]);
  });

  it('only noise.ts, sealed.ts and testing.ts import ephemeral.ts directly', () => {
    const importers = [...sourceFiles()]
      .filter(([file, { imports }]) => !isTestFile(file) && imports.has(EPHEMERAL_MODULE))
      .map(([file]) => fromRoot(file))
      .sort();
    expect(importers).toEqual(['noise.ts', 'sealed.ts', 'testing.ts'].map(name => `src/shared/secureChannel/${name}`));
  });

  it('runWithEphemeralSource is called from testing.ts alone', () => {
    const callers = [...sourceFiles()]
      .filter(
        ([file, { text }]) =>
          !isTestFile(file) && file !== `${EPHEMERAL_MODULE}.ts` && text.includes('runWithEphemeralSource')
      )
      .map(([file]) => fromRoot(file));
    expect(callers).toEqual(['src/shared/secureChannel/testing.ts']);
  });

  it('the public index exposes no way to supply ephemeral keys', () => {
    const index = readFileSync(join(__dirname, 'index.ts'), 'utf8');
    expect(index).not.toMatch(/testing|ephemeral|Ephemeral/);
  });
});

describe('withFixedEphemeral', () => {
  const start = () =>
    new RelayClientHandshake({
      hostId: '6a1f0c2e-9d8b-4c7a-b5e4-3f2a1b0c9d8e',
      staticPrivateKey: generateKeyPair().privateKey,
      deviceId: 'd',
      deviceName: 'n',
    });

  it('pins the ephemeral key of what it starts, and only that', () => {
    const fixed = generateKeyPair();
    const pinned = withFixedEphemeral(fixed.privateKey, start);
    expect(pinned.writeHello().subarray(0, 32)).toEqual(fixed.publicKey);
    expect(start().writeHello().subarray(0, 32)).not.toEqual(fixed.publicKey);
    expect(captureEphemeralSource()).toBe(generateKeyPair);
  });

  it('refuses a second draw instead of falling back to a random key', () => {
    const source = withFixedEphemeral(generateKeyPair().privateKey, captureEphemeralSource);
    source();
    expect(() => source()).toThrow('drawn twice');
  });

  it('cannot be nested', () => {
    expect(() =>
      runWithEphemeralSource(generateKeyPair, () => runWithEphemeralSource(generateKeyPair, () => undefined))
    ).toThrow('already installed');
    expect(captureEphemeralSource()).toBe(generateKeyPair);
  });
});
