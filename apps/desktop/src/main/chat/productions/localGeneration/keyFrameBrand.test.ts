import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StudioBrandKit } from '@bike4mind/common';
import { createKeyFrameBrandSource, type KeyFrameBrandDeps } from './keyFrameBrand';
import { memoizeBrandSource } from './renderedFrameGenerator';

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

/** A PNG signature and IHDR: enough for the type and size checks. */
const png = (width: number, height: number): Buffer => {
  const bytes = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes);
  bytes.writeUInt32BE(13, 8);
  bytes.write('IHDR', 12, 'latin1');
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
};

async function linkedProject(files: Record<string, string | Buffer>): Promise<string> {
  const root = join(workDir, 'linked');
  for (const [name, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, name)), { recursive: true });
    await writeFile(join(root, name), content);
  }
  return root;
}

describe('a linked project folder', () => {
  it('fills an empty brand kit from disk without touching Files', async () => {
    const logo = png(256, 256);
    const screen = png(1440, 900);
    const folder = await linkedProject({
      'styles.css': ':root { --brand-primary: #0b6bcb; --font-body: "Inter", sans-serif; }',
      'public/logo.png': logo,
      'docs/images/app-screenshot.png': screen,
      'README.md': '# Hikes\n\n![The trip planner](docs/images/app-screenshot.png)',
    });
    const getFile = vi.fn();
    const openDownload = vi.fn();
    const brand = await createKeyFrameBrandSource(
      deps({
        getBrandKit: async () => kit({ colors: [] }),
        getFile,
        openDownload,
        getLinkedFolder: () => folder,
      })
    )('p1', join(workDir, 'brand'), new AbortController().signal);
    expect(brand.colors).toEqual(['#0b6bcb']);
    expect(brand.fontFamily).toBe('Inter');
    expect(await readFile(brand.logoPath!)).toEqual(logo);
    expect(brand.screenPaths).toHaveLength(1);
    expect(await readFile(brand.screenPaths![0]!)).toEqual(screen);
    expect(brand.screenLabels).toEqual(['app-screenshot.png The trip planner']);
    expect(getFile).not.toHaveBeenCalled();
    expect(openDownload).not.toHaveBeenCalled();
  });

  it('keeps what the brand kit sets and fills only the rest', async () => {
    const folder = await linkedProject({
      'styles.css': ':root { --brand-primary: #0b6bcb; --font-body: "Inter", sans-serif; }',
      'public/logo.png': png(256, 256),
      'docs/images/app-screenshot.png': png(1440, 900),
    });
    const brand = await createKeyFrameBrandSource(
      deps({ getBrandKit: async () => kit({ logoFileId: LOGO }), getLinkedFolder: () => folder })
    )('p1', join(workDir, 'brand'), new AbortController().signal);
    expect(brand.colors).toEqual(['#123456']);
    expect(await readFile(brand.logoPath!, 'utf8')).toBe('logo');
    expect(brand.fontFamily).toBe('Inter');
    expect(brand.screenPaths).toHaveLength(1);
  });

  it('never copies an image that resolves outside the folder', async () => {
    const outside = join(workDir, 'outside.png');
    await writeFile(outside, png(1440, 900));
    const folder = await linkedProject({ 'public/.keep': '', 'docs/images/.keep': '' });
    await symlink(outside, join(folder, 'public/logo.png'));
    await symlink(outside, join(folder, 'docs/images/app-screenshot.png'));
    const brand = await createKeyFrameBrandSource(
      deps({ getBrandKit: async () => kit({ colors: [] }), getLinkedFolder: () => folder })
    )('p1', join(workDir, 'brand'), new AbortController().signal);
    expect(brand).toEqual({ colors: [] });
  });

  it('says why a scan failed and still returns the brand kit', async () => {
    const warn = vi.fn();
    const brand = await createKeyFrameBrandSource(
      deps({ getBrandKit: async () => kit(), getLinkedFolder: () => join(workDir, 'gone'), warn })
    )('p1', join(workDir, 'brand'), new AbortController().signal);
    expect(brand).toEqual({ colors: ['#123456'] });
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/linked project's folder.*ENOENT/));
  });

  it('falls back to screenshot files when the page capture fails', async () => {
    const folder = await linkedProject({
      'index.html': '<body><h1>Plan hikes</h1></body>',
      'docs/images/app-screenshot.png': png(1440, 900),
    });
    const warn = vi.fn();
    const capture = async () => Promise.reject(new Error('too slow'));
    const brand = await createKeyFrameBrandSource(
      deps({ getBrandKit: async () => kit(), getLinkedFolder: () => folder, capture, warn })
    )('p1', join(workDir, 'brand'), new AbortController().signal);
    expect(brand.screenPaths).toEqual([join(workDir, 'brand', 'project-screen-1.png')]);
    expect(brand).not.toHaveProperty('screensArePage');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('too slow'));
  });

  it('captures the page once for a four shot run', async () => {
    const folder = await linkedProject({ 'index.html': '<body><h1>Plan hikes</h1></body>' });
    const capture = vi.fn(async () => [png(1280, 720)]);
    const source = createKeyFrameBrandSource(
      deps({ getBrandKit: async () => kit(), getLinkedFolder: () => folder, capture })
    );
    const shared = memoizeBrandSource(() => source);
    const signal = new AbortController().signal;
    const shots = [];
    for (let shot = 0; shot < 4; shot++) shots.push(await shared('four-shots', workDir, signal, 'same'));
    try {
      expect(capture).toHaveBeenCalledTimes(1);
      expect(new Set(shots.map(brand => brand.screenPaths?.[0])).size).toBe(1);
      expect(shots[0]!.screensArePage).toBe(true);
    } finally {
      await rm(dirname(shots[0]!.screenPaths![0]!), { recursive: true, force: true });
    }
  });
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
      file_name: `${id[0]}-view.png`,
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
    expect(brand.screenLabels).toEqual(['a-view.png', 'b-view.png']);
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
