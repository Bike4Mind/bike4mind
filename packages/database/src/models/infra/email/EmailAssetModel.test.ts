import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import mongoose from 'mongoose';
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../../__test__/createMongoServer';
import { EmailAsset, emailAssetRepository, type EmailAssetInput } from './EmailAssetModel';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

let server: Awaited<ReturnType<typeof createMongoServer>>;

beforeAll(async () => {
  server = await createMongoServer();
  await mongoose.connect(server.getUri());
  await EmailAsset.syncIndexes();
});
afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});
beforeEach(async () => {
  await EmailAsset.deleteMany({});
});

let seq = 0;
const asset = (overrides: Partial<EmailAssetInput> = {}): EmailAssetInput => {
  seq += 1;
  return {
    sha256: `sha-${seq}`,
    key: `email-assets/newsletters/2026-12/${seq}.png`,
    contentType: 'image/png',
    bytes: 1000,
    width: 600,
    height: 300,
    products: [],
    originalName: 'hero.png',
    uploadedBy: 'admin-1',
    actor: 'session',
    ...overrides,
  };
};

describe('EmailAsset schema', () => {
  it('rejects a second record with the same sha256 or key', async () => {
    await emailAssetRepository.create(asset({ sha256: 'dup', key: 'k1' }));
    await expect(emailAssetRepository.create(asset({ sha256: 'dup' }))).rejects.toMatchObject({ code: 11000 });
    await expect(emailAssetRepository.create(asset({ key: 'k1' }))).rejects.toMatchObject({ code: 11000 });
  });

  it.each([['Bad_Slug'], [''], ['-lead'], ['a'.repeat(41)]])('rejects product tag %j', async tag => {
    await expect(emailAssetRepository.create(asset({ products: [tag] }))).rejects.toThrow(/Invalid product tag/);
  });

  it('has both list indexes', async () => {
    const keys = (await EmailAsset.collection.listIndexes().toArray()).map(i => JSON.stringify(i.key));
    expect(keys).toContain(JSON.stringify({ hiddenAt: 1, products: 1, _id: -1 }));
    expect(keys).toContain(JSON.stringify({ hiddenAt: 1, _id: -1 }));
  });
});

describe('emailAssetRepository.list', () => {
  it('pages newest first by cursor and excludes hidden images', async () => {
    const a = await emailAssetRepository.create(asset());
    const b = await emailAssetRepository.create(asset());
    const c = await emailAssetRepository.create(asset());
    const hidden = await emailAssetRepository.create(asset());
    await emailAssetRepository.hide(String(hidden._id));

    const first = await emailAssetRepository.list({ limit: 2 });
    expect(first.items.map(i => String(i._id))).toEqual([String(c._id), String(b._id)]);
    expect(first.nextCursor).toBe(String(b._id));

    const second = await emailAssetRepository.list({ limit: 2, cursor: first.nextCursor! });
    expect(second.items.map(i => String(i._id))).toEqual([String(a._id)]);
    expect(second.nextCursor).toBeNull();
  });

  it('includes pending purges for full admins while keeping hidden images out', async () => {
    const pending = await emailAssetRepository.create(asset({ products: ['agents'] }));
    const hidden = await emailAssetRepository.create(asset({ products: ['notebooks'] }));
    await emailAssetRepository.markPurging(String(pending._id), new Date());
    await emailAssetRepository.hide(String(hidden._id));

    const page = await emailAssetRepository.list({ limit: 10, includePurging: true });
    expect(page.items.map(image => image._id)).toEqual([pending._id]);
    expect(await emailAssetRepository.listProducts(true)).toEqual(['agents']);
    expect((await emailAssetRepository.list({ limit: 10 })).items).toEqual([]);
    expect(await emailAssetRepository.listProducts()).toEqual([]);
  });

  it('filters by product and lists the visible product tags', async () => {
    const tagged = await emailAssetRepository.create(asset({ products: ['notebooks', 'agents'] }));
    await emailAssetRepository.create(asset());
    const hidden = await emailAssetRepository.create(asset({ products: ['secret'] }));
    await emailAssetRepository.hide(String(hidden._id));

    const { items } = await emailAssetRepository.list({ limit: 10, product: 'notebooks' });
    expect(items.map(i => String(i._id))).toEqual([String(tagged._id)]);
    expect(await emailAssetRepository.listProducts()).toEqual(['agents', 'notebooks']);
  });
});

describe('emailAssetRepository.reuseExisting', () => {
  it('adds the tag once and clears hiddenAt', async () => {
    const doc = await emailAssetRepository.create(asset({ products: ['agents'] }));
    const id = String(doc._id);
    await emailAssetRepository.hide(id);

    await emailAssetRepository.reuseExisting(id, 'notebooks');
    const again = await emailAssetRepository.reuseExisting(id, 'notebooks');
    expect(again?.products).toEqual(['agents', 'notebooks']);
    expect(again?.hiddenAt).toBeNull();
  });

  it('leaves tags alone when no product is given', async () => {
    const doc = await emailAssetRepository.create(asset({ products: ['agents'] }));
    expect((await emailAssetRepository.reuseExisting(String(doc._id)))?.products).toEqual(['agents']);
  });

  it('returns null for an image being purged, and restore refuses it too', async () => {
    const doc = await emailAssetRepository.create(asset());
    const id = String(doc._id);
    const at = new Date();
    const purging = await emailAssetRepository.markPurging(id, at);
    expect(purging?.purgingAt).toEqual(at);
    expect(purging?.hiddenAt).toEqual(at);

    expect(await emailAssetRepository.reuseExisting(id, 'agents')).toBeNull();
    expect(await emailAssetRepository.restore(id)).toBeNull();
  });

  it('returns null when marking a missing image as purging', async () => {
    expect(await emailAssetRepository.markPurging(String(new mongoose.Types.ObjectId()), new Date())).toBeNull();
  });

  it('deletePurging deletes only a purging record', async () => {
    const doc = await emailAssetRepository.create(asset());
    const id = String(doc._id);
    expect(await emailAssetRepository.deletePurging(id)).toBe(false);
    await emailAssetRepository.markPurging(id, new Date());
    expect(await emailAssetRepository.deletePurging(id)).toBe(true);
    expect(await emailAssetRepository.findById(id)).toBeNull();
  });
});

describe('emailAssetRepository.hide', () => {
  it('keeps the first hiddenAt on a repeat hide and restore clears it', async () => {
    const doc = await emailAssetRepository.create(asset());
    const id = String(doc._id);
    const first = await emailAssetRepository.hide(id);
    const second = await emailAssetRepository.hide(id);
    expect(second?.hiddenAt?.getTime()).toBe(first?.hiddenAt?.getTime());
    expect((await emailAssetRepository.restore(id))?.hiddenAt).toBeNull();
  });
});
