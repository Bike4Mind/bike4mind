import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createProductImages, type ProductImageRef } from './productImages';

const CART = 'a'.repeat(24);
const LOGO = 'b'.repeat(24);
let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'product-images-'));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const REFS: ProductImageRef[] = [
  { fileId: LOGO, name: 'Logo', logo: true },
  { fileId: CART, name: 'cart.png' },
];

function setup(refs = REFS, file: Record<string, unknown> = {}) {
  const getFile = vi.fn(async () => ({
    mime_type: 'image/png',
    file_size: 5,
    download_url: 'https://files.example/x',
    moderation_status: 'clean',
    ...file,
  }));
  const fetchGenerated = vi.fn(async () => ({ bytes: Buffer.from('bytes'), contentType: 'image/png' }));
  return { images: createProductImages(refs, { getFile, fetchGenerated } as never, async () => dir), fetchGenerated };
}

describe('product images', () => {
  it('copies each image here once and names it by a path scenes can use', async () => {
    const { images, fetchGenerated } = setup();
    const { items, missing } = await images.list();
    expect(items).toEqual([
      { path: `product-images/logo-${LOGO}.png`, name: 'Logo' },
      { path: `product-images/${CART}.png`, name: 'cart.png' },
    ]);
    expect(missing).toEqual([]);
    const path = await images.locate(items[1]!.path);
    expect(await readFile(path!, 'utf8')).toBe('bytes');
    await setup().images.list();
    expect(fetchGenerated).toHaveBeenCalledTimes(2);
    expect(await readdir(dir)).toHaveLength(2);
  });

  it('keeps a detached image for saved scenes only', async () => {
    await setup().images.list();
    const { images, fetchGenerated } = setup([REFS[0]!]);
    const path = `product-images/${CART}.png`;
    expect(await images.locate(path)).toBeNull();
    expect(await images.locate(path, 'saved')).toBe(join(dir, `${CART}.png`));
    expect(fetchGenerated).not.toHaveBeenCalled();
  });

  it('opens nothing but its own images', async () => {
    const { images, fetchGenerated } = setup();
    for (const path of [`product-images/${'c'.repeat(24)}.png`, 'product-images/../x.png', 'art/x.png']) {
      expect(await images.locate(path)).toBeNull();
    }
    expect(fetchGenerated).not.toHaveBeenCalled();
  });

  it.each([
    [{ mime_type: 'application/pdf' }, /not a PNG/],
    [{ moderation_status: 'blocked' }, /blocked/],
    [{ file_size: 30 * 1024 * 1024 }, /over 20 MB/],
    [{ download_url: undefined }, /still being checked/],
  ])('says why an image is left out: %o', async (file, reason) => {
    const { images, fetchGenerated } = setup([REFS[1]!], file);
    const { items, missing } = await images.list();
    expect(items).toEqual([]);
    expect(missing.join()).toMatch(reason);
    expect(fetchGenerated).not.toHaveBeenCalled();
  });
});
