import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PRODUCT_BRAND_FILE_PATH } from '@bike4mind/common';
import { describe, expect, it } from 'vitest';
import { MarketingStore, productIdFor } from './MarketingStore';
import { discoverProducts } from './products';

const VALID = `---
name: Acme Notes
tagline: Notes that keep up
url: https://acme-notes.example.com
audience: Busy teams
tone: Friendly
voice:
  voiceId: voice_test_1
colors:
  primary: "#112233"
typography:
  headline: Inter
logo: public/logo.svg
features: []
run:
  start: pnpm dev
  url: http://localhost:3000
login:
  kind: none
seed:
  command: pnpm seed:demo
---
Body
`;

async function project(brandText?: string): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'b4m-products-')));
  if (brandText !== undefined) {
    const file = join(root, PRODUCT_BRAND_FILE_PATH);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, brandText);
  }
  return root;
}

async function newStore(): Promise<MarketingStore> {
  const directory = await mkdtemp(join(tmpdir(), 'b4m-products-store-'));
  return new MarketingStore(join(directory, 'marketing-state.json'));
}

describe('discoverProducts', () => {
  it('finds only trusted projects with a brand file', async () => {
    const withBrand = await project(VALID);
    const withoutBrand = await project();
    const untrusted = await project(VALID);
    const missing = join(withoutBrand, 'gone');

    const found = await discoverProducts({ list: async () => [withBrand, withoutBrand, missing] }, await newStore());

    expect(found).toHaveLength(1);
    expect(found.map(product => product.root)).not.toContain(untrusted);
    expect(found[0]).toMatchObject({ id: productIdFor(withBrand), root: withBrand, brandErrors: [] });
    expect(found[0]?.brand?.name).toBe('Acme Notes');
  });

  it('reports brand errors instead of throwing', async () => {
    const good = await project(VALID);
    const bad = await project('---\nname: Acme Notes\n---\n');

    const found = await discoverProducts({ list: async () => [bad, good] }, await newStore());

    const broken = found.find(product => product.root === bad);
    expect(broken?.brand).toBeUndefined();
    expect(broken?.brandErrors.length).toBeGreaterThan(0);
    expect(found.find(product => product.root === good)?.brand).toBeDefined();
  });
});
