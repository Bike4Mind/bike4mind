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
