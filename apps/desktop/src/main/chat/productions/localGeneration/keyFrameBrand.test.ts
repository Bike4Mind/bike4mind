import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StudioBrandKit } from '@bike4mind/common';
import { createKeyFrameBrandSource, type KeyFrameBrandDeps } from './keyFrameBrand';

const LOGO = 'f'.repeat(24);
let workDir: string;

beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'keyframe-brand-'));
});

afterEach(async () => {
  await rm(workDir, { recursive: true, force: true });
});

const kit = (overrides: Partial<StudioBrandKit> = {}) =>
  ({ colors: ['#123456'], productFileIds: [], characters: [], ...overrides }) as StudioBrandKit;

const deps = (overrides: Partial<KeyFrameBrandDeps> = {}): KeyFrameBrandDeps => ({
  getBrandKit: async () => kit({ logoFileId: LOGO, fontFamily: 'Inter' }),
  getFile: async () => ({ download_url: 'https://cdn.example.test/logo.png', mime_type: 'image/png', file_size: 4 }),
  openDownload: async () => ({ stream: Readable.from([Buffer.from('logo')]), contentType: 'image/png' }),
  ...overrides,
});

describe('key frame brand source', () => {
  it('reads the colours and font and downloads the logo', async () => {
    const brand = await createKeyFrameBrandSource(deps())('p1', workDir, new AbortController().signal);
    expect(brand).toEqual({ colors: ['#123456'], fontFamily: 'Inter', logoPath: join(workDir, 'brand-logo.png') });
    expect(await readFile(join(workDir, 'brand-logo.png'), 'utf8')).toBe('logo');
  });

  it('leaves the logo off when there is none, it is not an image, or it fails', async () => {
    const signal = new AbortController().signal;
    const openDownload = vi.fn();
    expect(
      await createKeyFrameBrandSource(deps({ getBrandKit: async () => kit(), openDownload }))('p1', workDir, signal)
    ).toEqual({ colors: ['#123456'] });
    const video = deps({
      getFile: async () => ({ download_url: 'https://cdn.example.test/x', mime_type: 'video/mp4', file_size: 4 }),
      openDownload,
    });
    expect((await createKeyFrameBrandSource(video)('p1', workDir, signal)).logoPath).toBeUndefined();
    expect(openDownload).not.toHaveBeenCalled();
    const failing = deps({ getFile: async () => Promise.reject(new Error('gone')) });
    expect((await createKeyFrameBrandSource(failing)('p1', workDir, signal)).logoPath).toBeUndefined();
  });

  it('downloads the product images as screens, skipping the logo, duplicates and non-images', async () => {
    const [A, B, MOV] = ['a', 'b', 'c'].map(c => c.repeat(24)) as [string, string, string];
    const getFile = vi.fn(async (id: string) => ({
      download_url: `https://cdn.example.test/${id}`,
      mime_type: id === MOV ? 'video/mp4' : id === B ? 'image/jpeg' : 'image/png',
      file_size: 4,
    }));
    const brand = await createKeyFrameBrandSource(
      deps({
        getBrandKit: async () => kit({ logoFileId: LOGO, productFileIds: [A, LOGO, A, MOV, B] }),
        getFile,
        openDownload: async url => ({ stream: Readable.from([Buffer.from(url.slice(-1))]), contentType: 'x' }),
      })
    )('p1', workDir, new AbortController().signal);
    expect(brand.screenPaths).toEqual([join(workDir, 'brand-screen-1.png'), join(workDir, 'brand-screen-3.jpg')]);
    expect(await readFile(join(workDir, 'brand-screen-1.png'), 'utf8')).toBe('a');
    expect(getFile.mock.calls.map(([id]) => id)).toEqual([LOGO, A, MOV, B]);
  });

  it('marks the brand pending and says why when Files does not serve an image yet, without the URL', async () => {
    const warn = vi.fn();
    const pending = deps({
      getFile: async () => ({ download_url: null, mime_type: 'image/png', file_size: 4 }),
      warn,
    });
    const brand = await createKeyFrameBrandSource(pending)('p1', workDir, new AbortController().signal);
    expect(brand).toEqual({ colors: ['#123456'], fontFamily: 'Inter', pending: true });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('not downloadable yet'));
    const failing = deps({
      openDownload: async () => Promise.reject(new Error('403 from https://cdn.example.test/logo.png?sig=secret')),
      warn,
    });
    await createKeyFrameBrandSource(failing)('p1', workDir, new AbortController().signal);
    const line = warn.mock.calls.at(-1)![0] as string;
    expect(line).toContain('left off the local scene');
    expect(line).not.toContain('secret');
  });

  it('leaves screens off when there are none', async () => {
    const brand = await createKeyFrameBrandSource(deps())('p1', workDir, new AbortController().signal);
    expect(brand).not.toHaveProperty('screenPaths');
  });

  it('checks at most six distinct product screens in kit order', async () => {
    const productFileIds = ['1', '2', '3', '4', '5', '6', '7', '8'].map(id => id.repeat(24));
    const getFile = vi.fn(async () => ({ download_url: null, mime_type: 'image/png', file_size: 4 }));
    const source = createKeyFrameBrandSource(
      deps({ getBrandKit: async () => kit({ productFileIds: [LOGO, ...productFileIds], logoFileId: LOGO }), getFile })
    );
    await source('p1', workDir, new AbortController().signal);
    expect(getFile.mock.calls).toEqual([LOGO, ...productFileIds.slice(0, 6)].map(id => [id]));
  });

  it('leaves the logo off when the stream outgrows the cap its metadata declared', async () => {
    const oversized = deps({
      openDownload: async () => ({
        stream: Readable.from([Buffer.alloc(6 * 1024 * 1024), Buffer.alloc(6 * 1024 * 1024)]),
        contentType: 'image/png',
      }),
    });
    const brand = await createKeyFrameBrandSource(oversized)('p1', workDir, new AbortController().signal);
    expect(brand).toEqual({ colors: ['#123456'], fontFamily: 'Inter' });
  });
});
