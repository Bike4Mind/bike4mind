import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { captureEphemeralSource, runWithEphemeralSource } from './ephemeral';
import { generateKeyPair } from './primitives';
import { RelayClientHandshake } from './relayHandshake';
import { withFixedEphemeral } from './testing';

const SOURCE_ROOT = resolve(__dirname, '../..');
const SHARED_ROOT = resolve(__dirname, '..');
const TESTING_MODULE = resolve(__dirname, 'testing');
const EPHEMERAL_MODULE = resolve(__dirname, 'ephemeral');
const IMPORT_SPECIFIER = /(?:from\s+|import\s*\(\s*|require\s*\(\s*)['"]([^'"]+)['"]/g;

function listSourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : listSourceFiles(path);
    return /\.(ts|tsx|mts|cts)$/.test(entry.name) ? [path] : [];
  });
}

let sources: Map<string, string> | null = null;
/** Every source file under `src` with its text, read once for all the checks below. */
function sourceTexts(): Map<string, string> {
  sources ??= new Map(listSourceFiles(SOURCE_ROOT).map(file => [file, readFileSync(file, 'utf8')]));
  return sources;
}

/** Resolves a relative or `@shared/` specifier to an extensionless absolute path. */
function resolveSpecifier(file: string, specifier: string): string | null {
  const base = specifier.startsWith('@shared/')
    ? join(SHARED_ROOT, specifier.slice('@shared/'.length))
    : specifier.startsWith('.')
      ? resolve(dirname(file), specifier)
      : null;
  return base?.replace(/\.(ts|js)$/, '').replace(/\/index$/, '') ?? null;
}

function importersOf(target: string): string[] {
  const name = target.slice(target.lastIndexOf('/') + 1);
  return [...sourceTexts()]
    .filter(([, text]) => text.includes(name))
    .filter(([file, text]) =>
      [...text.matchAll(IMPORT_SPECIFIER)].some(match => resolveSpecifier(file, match[1]) === target)
    )
    .map(([file]) => file);
}

const isTestFile = (file: string): boolean => /\.test\.tsx?$/.test(file) || file.includes('/__fixtures__/');
const fromRoot = (file: string): string => relative(SOURCE_ROOT, file);

describe('test-only ephemeral keys stay out of production code', () => {
  // Reading every file under src is the slow part (~1.5s); do it once, as setup.
  beforeAll(() => {
    sourceTexts();
  });

  it('only tests and their fixtures import secureChannel/testing', () => {
    const importers = importersOf(TESTING_MODULE);
    // Non-vacuous: the vector tests are known importers, so the scan does see imports.
    expect(importers.map(fromRoot)).toContain('shared/secureChannel/vectors.test.ts');
    expect(importers.filter(file => !isTestFile(file)).map(fromRoot)).toEqual([]);
  });

  it('only the secure channel itself and its tests import ephemeral.ts', () => {
    const allowed = new Set(['noise.ts', 'sealed.ts', 'testing.ts'].map(name => join(__dirname, name)));
    const importers = importersOf(EPHEMERAL_MODULE).filter(file => !isTestFile(file) && !allowed.has(file));
    expect(importers.map(fromRoot)).toEqual([]);
  });

  it('runWithEphemeralSource is called from testing.ts alone', () => {
    const callers = [...sourceTexts()]
      .filter(
        ([file, text]) =>
          !isTestFile(file) && file !== `${EPHEMERAL_MODULE}.ts` && text.includes('runWithEphemeralSource')
      )
      .map(([file]) => file);
    expect(callers.map(fromRoot)).toEqual(['shared/secureChannel/testing.ts']);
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
