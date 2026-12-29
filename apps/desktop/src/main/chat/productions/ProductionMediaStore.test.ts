import { mkdir, mkdtemp, readdir, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ProductionMediaStore, parseProductionMediaUrl, productionMediaUrl } from './ProductionMediaStore';
import { serveProductionMedia } from './productionMediaProtocol';

vi.mock('electron', () => ({ protocol: { handle: vi.fn(), registerSchemesAsPrivileged: vi.fn() } }));

const PRODUCTION = 'a'.repeat(24);
const OTHER = 'b'.repeat(24);
const SCOPE = 'example-account';

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'b4m-production-media-'));
  const base = join(root, 'production-media');
  const work = join(root, 'work');
  await mkdir(work);
  const source = join(work, 'clip.mp4');
  await writeFile(source, '0123456789');
  return { root, base, work, source, store: new ProductionMediaStore(base, SCOPE) };
}

describe('ProductionMediaStore', () => {
  it('keeps a generated file under the production and names it by its type', async () => {
    const { store, source, base } = await setup();
    const fileId = await store.keep(PRODUCTION, source, 'video/mp4');
    expect(fileId).toMatch(/^local_[a-f0-9]{32}\.mp4$/);
    expect(await readdir(join(base, SCOPE, PRODUCTION))).toEqual([fileId]);
    expect(await store.locate(PRODUCTION, fileId)).toMatchObject({ size: 10, mimeType: 'video/mp4' });
  });

  it('refuses a type it cannot keep and an empty file', async () => {
    const { store, source, work } = await setup();
    await expect(store.keep(PRODUCTION, source, 'application/pdf')).rejects.toThrow(/cannot be kept/);
    const empty = join(work, 'empty.wav');
    await writeFile(empty, '');
    await expect(store.keep(PRODUCTION, empty, 'audio/wav')).rejects.toThrow(/no usable file/);
  });

  it('answers null for a file that is gone, another production, or a malformed id', async () => {
    const { store, source } = await setup();
    const fileId = await store.keep(PRODUCTION, source, 'video/mp4');
    expect(await store.locate(OTHER, fileId)).toBeNull();
    expect(await store.locate(PRODUCTION, `local_${'c'.repeat(32)}.mp4`)).toBeNull();
    expect(await store.locate(PRODUCTION, '../../etc/passwd')).toBeNull();
    expect(await store.locate('..', fileId)).toBeNull();
  });

  it('refuses a kept name that is a link to a file outside the folder', async () => {
    const { store, base, root } = await setup();
    const outside = join(root, 'secret.png');
    await writeFile(outside, 'secret');
    const fileId = `local_${'d'.repeat(32)}.png`;
    await mkdir(join(base, SCOPE, PRODUCTION), { recursive: true });
    await symlink(outside, join(base, SCOPE, PRODUCTION, fileId));
    expect(await store.locate(PRODUCTION, fileId)).toBeNull();
  });

  it('removes every kept file when the production is deleted', async () => {
    const { store, source, base } = await setup();
    await store.keep(PRODUCTION, source, 'video/mp4');
    await store.keep(PRODUCTION, source, 'video/mp4');
    await store.removeProduction(PRODUCTION);
    await expect(readdir(join(base, SCOPE, PRODUCTION))).rejects.toThrow();
  });

  it('keeps scenes with the production: copied with its files, never over its own, and removed with it', async () => {
    const { store, source } = await setup();
    expect(await store.readScenes(PRODUCTION)).toBeNull();
    await store.writeScenes(PRODUCTION, 'one');
    await store.writeScenes(PRODUCTION, 'two');
    const fileId = await store.keep(PRODUCTION, source, 'video/mp4');
    await store.copy(PRODUCTION, OTHER, [fileId]);
    expect(await store.readScenes(OTHER)).toBe('two');
    await store.writeScenes(OTHER, 'own');
    await store.copy(PRODUCTION, OTHER, [fileId]);
    expect(await store.readScenes(OTHER)).toBe('own');
    await store.removeProduction(PRODUCTION);
    expect(await store.readScenes(PRODUCTION)).toBeNull();
    await expect(store.writeScenes('..', 'x')).rejects.toThrow(/not valid/);
  });

  it('copies the named files to another production', async () => {
    const { store, source } = await setup();
    const fileId = await store.keep(PRODUCTION, source, 'video/mp4');
    await store.copy(PRODUCTION, OTHER, [fileId, `local_${'e'.repeat(32)}.png`, 'f'.repeat(24)]);
    expect(await store.locate(OTHER, fileId)).not.toBeNull();
  });

  it('keeps the shapes of a clip across a restart, copies them with it and removes them with the production', async () => {
    const { store, source, base } = await setup();
    const wide = await store.keep(PRODUCTION, source, 'video/mp4');
    const tall = await store.keep(PRODUCTION, source, 'video/mp4');
    const variants = { '16:9': wide, '9:16': tall };
    expect(await store.variants(PRODUCTION, wide)).toEqual({});
    await store.writeVariants(PRODUCTION, wide, variants);
    const restarted = new ProductionMediaStore(base, SCOPE);
    expect(await restarted.variants(PRODUCTION, wide)).toEqual(variants);

    await store.copy(PRODUCTION, OTHER, [wide]);
    await store.removeProduction(PRODUCTION);
    expect(await store.variants(PRODUCTION, wide)).toEqual({});
    expect(await store.variants(OTHER, wide)).toEqual(variants);
    expect(await store.locate(OTHER, tall)).not.toBeNull();
  });

  it('leaves out a shape whose file is gone or whose record is not a kept file', async () => {
    const { store, source, base } = await setup();
    const wide = await store.keep(PRODUCTION, source, 'video/mp4');
    const tall = await store.keep(PRODUCTION, source, 'video/mp4');
    await store.writeVariants(PRODUCTION, wide, { '16:9': wide, '9:16': tall, '1:1': '../../secret.mp4' });
    await unlink((await store.locate(PRODUCTION, tall))!.path);
    expect(await store.variants(PRODUCTION, wide)).toEqual({ '16:9': wide });
    await writeFile(join(base, SCOPE, PRODUCTION, `${wide}.variants.json`), '{broken');
    expect(await store.variants(PRODUCTION, wide)).toEqual({});
    await writeFile(join(base, SCOPE, PRODUCTION, `${wide}.variants.json`), 'null');
    expect(await store.variants(PRODUCTION, wide)).toEqual({});
  });

  it('marks a stand-in clip, and carries the mark to a copy', async () => {
    const { store, source, base } = await setup();
    const standIn = await store.keep(PRODUCTION, source, 'video/mp4', { standIn: true });
    const plain = await store.keep(PRODUCTION, source, 'video/mp4');
    expect(await store.isStandIn(PRODUCTION, standIn)).toBe(true);
    expect(await store.isStandIn(PRODUCTION, plain)).toBe(false);
    expect(await store.isStandIn(OTHER, standIn)).toBe(false);
    expect(await store.isStandIn(PRODUCTION, 'f'.repeat(24))).toBe(false);
    await store.copy(PRODUCTION, OTHER, [standIn, plain]);
    await store.copy(PRODUCTION, OTHER, [standIn, plain]);
    expect(await store.isStandIn(OTHER, standIn)).toBe(true);
    expect(await store.isStandIn(OTHER, plain)).toBe(false);
    const otherAccount = new ProductionMediaStore(base, 'different-account');
    expect(await otherAccount.isStandIn(OTHER, standIn)).toBe(false);

    const copied = await store.locate(OTHER, standIn);
    expect(copied).not.toBeNull();
    await unlink(copied!.path);
    expect(await store.isStandIn(OTHER, standIn)).toBe(false);
    expect(await store.isStandIn(PRODUCTION, standIn)).toBe(true);
  });
});

describe('serveProductionMedia', () => {
  it('streams a kept file in ranges', async () => {
    const { store, source } = await setup();
    const fileId = await store.keep(PRODUCTION, source, 'video/mp4');
    const url = productionMediaUrl(PRODUCTION, fileId);
    expect(parseProductionMediaUrl(url)).toEqual({ productionId: PRODUCTION, fileId });

    expect((await serveProductionMedia(null, new Request(url))).status).toBe(404);
    const whole = await serveProductionMedia(store, new Request(url));
    expect(whole.status).toBe(200);
    expect(whole.headers.get('content-type')).toBe('video/mp4');
    expect(await whole.text()).toBe('0123456789');
    const part = await serveProductionMedia(store, new Request(url, { headers: { Range: 'bytes=2-5' } }));
    expect(part.status).toBe(206);
    expect(await part.text()).toBe('2345');
  });

  it.each([
    ['a traversal path', `b4m-production-media://media/${PRODUCTION}/..%2F..%2Fsecret.png`],
    ['an extra segment', `b4m-production-media://media/${PRODUCTION}/x/local_${'1'.repeat(32)}.png`],
    ['an absolute path', 'b4m-production-media://media/%2Fetc%2Fpasswd'],
    ['another host', `b4m-production-media://other/${PRODUCTION}/local_${'1'.repeat(32)}.png`],
    ['a missing file', `b4m-production-media://media/${PRODUCTION}/local_${'1'.repeat(32)}.png`],
    ['another scheme', `b4m-media://media/${PRODUCTION}/local_${'1'.repeat(32)}.png`],
  ])('404s %s', async (_label, url) => {
    const { store } = await setup();
    expect((await serveProductionMedia(store, new Request(url))).status).toBe(404);
  });
});
