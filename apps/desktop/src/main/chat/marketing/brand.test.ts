import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PRODUCT_BRAND_FILE_PATH } from '@bike4mind/common';
import { describe, expect, it } from 'vitest';
import { loadProductBrand } from './brand';

const VALID = `---
name: Acme Notes
tagline: Notes that keep up
url: https://acme-notes.example.com
audience: Busy teams
tone: Friendly and direct
voice:
  voiceId: voice_test_1
colors:
  primary: "#112233"
typography:
  headline: Inter
logo: public/logo.svg
features:
  - name: Quick capture
    oneLiner: Save a note in one keystroke
run:
  install: pnpm install
  start: pnpm dev
  url: http://localhost:3000
login:
  kind: none
seed:
  command: pnpm seed:demo
---
# Acme Notes

Write like a colleague, not a brochure.
`;

async function productWith(brandText?: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'b4m-marketing-brand-'));
  if (brandText !== undefined) {
    const file = join(root, PRODUCT_BRAND_FILE_PATH);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, brandText);
  }
  return root;
}

describe('loadProductBrand', () => {
  it('loads a valid Acme Notes brand file', async () => {
    const result = await loadProductBrand(await productWith(VALID));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.brand.name).toBe('Acme Notes');
    expect(result.brand.run.timeoutSec).toBe(120);
    expect(result.brand.seed.command).toBe('pnpm seed:demo');
    expect(result.body).toBe('# Acme Notes\n\nWrite like a colleague, not a brochure.\n');
  });

  it('reports every schema issue with its path', async () => {
    const broken = VALID.replace('voiceId: voice_test_1', 'voiceId: ""')
      .replace('url: http://localhost:3000', 'url: https://acme-notes.example.com')
      .replace('command: pnpm seed:demo', 'command: ""');

    const result = await loadProductBrand(await productWith(broken));

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors).toHaveLength(3);
    expect(result.errors.some(error => error.startsWith('voice.voiceId: '))).toBe(true);
    expect(result.errors.some(error => error.startsWith('run.url: '))).toBe(true);
    expect(result.errors.some(error => error.startsWith('seed.command: '))).toBe(true);
  });

  it('reports a missing file', async () => {
    expect(await loadProductBrand(await productWith())).toEqual({ ok: false, errors: ['No brand file'] });
  });

  it('reports front matter that is not YAML', async () => {
    const result = await loadProductBrand(await productWith('---\nname: [unclosed\n---\nbody\n'));

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toMatch(/^Front matter: /);
  });

  it('reports a file with no front matter as missing every required field', async () => {
    const result = await loadProductBrand(await productWith('# Just a heading\n'));

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.some(error => error.startsWith('name: '))).toBe(true);
  });
});
