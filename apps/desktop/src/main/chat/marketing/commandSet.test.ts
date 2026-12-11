import type { ProductBrandFrontmatter } from '@bike4mind/common';
import { describe, expect, it } from 'vitest';
import { commandSetFor, commandSetHash } from './commandSet';

const brand = {
  run: { install: 'pnpm install', start: 'pnpm dev', url: 'http://localhost:3000', timeoutSec: 120 },
  seed: { command: 'pnpm seed:demo' },
} as Pick<ProductBrandFrontmatter, 'run' | 'seed'> as ProductBrandFrontmatter;

const toolchain = ['git fetch origin main', 'npx hyperframes check', 'ffmpeg -version'];

describe('commandSet', () => {
  it('takes the run, seed and toolchain commands and the run URL from the brand', () => {
    expect(commandSetFor(brand, toolchain)).toEqual({
      install: 'pnpm install',
      start: 'pnpm dev',
      url: 'http://localhost:3000',
      seed: 'pnpm seed:demo',
      toolchain,
    });
    expect(commandSetFor({ ...brand, run: { ...brand.run, install: undefined } }, toolchain)).not.toHaveProperty(
      'install'
    );
  });

  it('changes hash when run.start changes', () => {
    const before = commandSetHash(commandSetFor(brand, toolchain));
    const after = commandSetHash(
      commandSetFor({ ...brand, run: { ...brand.run, start: 'pnpm dev --port 3001' } }, toolchain)
    );

    expect(after).not.toBe(before);
    expect(before).toMatch(/^[a-f0-9]{64}$/);
  });

  it('changes hash when any other command changes', () => {
    const base = commandSetFor(brand, toolchain);
    const hashes = [
      base,
      { ...base, install: undefined },
      { ...base, seed: 'pnpm seed:other' },
      { ...base, url: 'http://localhost:3001' },
      { ...base, url: undefined },
      { ...base, toolchain: [...toolchain, 'ffprobe -version'] },
      { ...base, toolchain: [...toolchain].reverse() },
    ].map(commandSetHash);

    expect(new Set(hashes).size).toBe(hashes.length);
  });

  it('same set, same hash regardless of key order', () => {
    expect(commandSetHash({ toolchain, seed: 'pnpm seed:demo', start: 'pnpm dev', install: 'pnpm install' })).toBe(
      commandSetHash({ install: 'pnpm install', start: 'pnpm dev', seed: 'pnpm seed:demo', toolchain })
    );
  });
});
