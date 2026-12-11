import { mkdir, mkdtemp, readFile, readdir, realpath, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { STARTER_COMPOSITIONS, seedStarterCompositions, syncRunAssets } from './starter';
import { assertStillFormat, isStillComposition, readStillLayout } from './stills';

const SIZES = {
  'composition-9x16': [1080, 1920],
  'composition-16x9': [1920, 1080],
  'image-1x1': [1080, 1080],
  'image-4x5': [1080, 1350],
  'carousel-4x5': [1080, 1350],
} as const;
const STILL_STARTERS = { 'image-1x1': 'image', 'image-4x5': 'image', 'carousel-4x5': 'carousel' } as const;

describe('starter compositions', () => {
  it.each(Object.entries(SIZES))('%s has the root attributes and timeline the check needs', (directory, size) => {
    const html = STARTER_COMPOSITIONS[directory as keyof typeof SIZES];
    const [width, height] = size;
    expect(html).toMatch(
      new RegExp(`data-composition-id="main"[\\s\\S]*?data-width="${width}"\\s+data-height="${height}"`)
    );
    expect(html).toContain("window.__timelines['main'] = tl;");
    expect(html).toContain('gsap.timeline({ paused: true })');
    // Hyperframes refuses asset paths that climb out of the composition folder.
    expect(html).not.toMatch(/src="\.\.\//);
  });

  it.each(Object.entries(STILL_STARTERS))('%s is a still layout that fits its format', (directory, format) => {
    const html = STARTER_COMPOSITIONS[directory as keyof typeof STILL_STARTERS];
    expect(isStillComposition(html)).toBe(true);
    expect(() => assertStillFormat(readStillLayout(html), format)).not.toThrow();
  });

  it('keeps the video starters unmarked, so they stay behind the narration gate', () => {
    expect(isStillComposition(STARTER_COMPOSITIONS['composition-9x16'])).toBe(false);
    expect(isStillComposition(STARTER_COMPOSITIONS['composition-16x9'])).toBe(false);
  });

  it('is ASCII only', () => {
    for (const html of Object.values(STARTER_COMPOSITIONS)) {
      expect([...html].every(character => character.charCodeAt(0) < 128)).toBe(true);
    }
  });
});

describe('seedStarterCompositions', () => {
  let runFolder: string;

  beforeEach(async () => {
    runFolder = await realpath(await mkdtemp(join(tmpdir(), 'b4m-starter-')));
  });

  it('writes each starter as the index.html of its composition folder', async () => {
    expect(await seedStarterCompositions(runFolder)).toEqual(Object.keys(STARTER_COMPOSITIONS));

    for (const [directory, html] of Object.entries(STARTER_COMPOSITIONS)) {
      expect(await readFile(join(runFolder, directory, 'index.html'), 'utf8')).toBe(html);
    }
  });

  it('leaves a composition that is already there untouched', async () => {
    await mkdir(join(runFolder, 'composition-16x9'), { recursive: true });
    await writeFile(join(runFolder, 'composition-16x9', 'index.html'), '<p>mine</p>');

    expect(await seedStarterCompositions(runFolder)).toEqual(
      Object.keys(STARTER_COMPOSITIONS).filter(directory => directory !== 'composition-16x9')
    );

    expect(await readFile(join(runFolder, 'composition-16x9', 'index.html'), 'utf8')).toBe('<p>mine</p>');
  });
});

describe('syncRunAssets', () => {
  let runFolder: string;
  let compositionDir: string;

  beforeEach(async () => {
    runFolder = await realpath(await mkdtemp(join(tmpdir(), 'b4m-assets-')));
    compositionDir = join(runFolder, 'composition-9x16');
    await mkdir(compositionDir, { recursive: true });
  });

  async function put(path: string, content: string): Promise<void> {
    await mkdir(join(runFolder, path, '..'), { recursive: true });
    await writeFile(join(runFolder, path), content);
  }

  it("copies the run's screens and voice into the composition", async () => {
    await put('screens/home-1080x1920.png', 'home');
    await put('voice/narration.mp3', 'voice');
    await put('voice/narration.words.json', '[]');

    await syncRunAssets(runFolder, compositionDir);

    expect(await readFile(join(compositionDir, 'screens', 'home-1080x1920.png'), 'utf8')).toBe('home');
    expect((await readdir(join(compositionDir, 'voice'))).sort()).toEqual(['narration.mp3', 'narration.words.json']);
  });

  it("takes a redo's previous files first and lets this run's files win", async () => {
    await put('previous/screens/home-1080x1920.png', 'old home');
    await put('previous/screens/list-1080x1920.png', 'old list');
    await put('screens/home-1080x1920.png', 'new home');

    await syncRunAssets(runFolder, compositionDir);

    expect(await readFile(join(compositionDir, 'screens', 'home-1080x1920.png'), 'utf8')).toBe('new home');
    expect(await readFile(join(compositionDir, 'screens', 'list-1080x1920.png'), 'utf8')).toBe('old list');
  });

  it('replaces an older copy with the current file', async () => {
    await put('screens/home-1080x1920.png', 'first');
    await syncRunAssets(runFolder, compositionDir);
    await put('screens/home-1080x1920.png', 'second');

    await syncRunAssets(runFolder, compositionDir);

    expect(await readFile(join(compositionDir, 'screens', 'home-1080x1920.png'), 'utf8')).toBe('second');
  });

  it('skips links and folders, and creates nothing when there is nothing to copy', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'b4m-assets-outside-'));
    await writeFile(join(outside, 'secret.txt'), 'secret');
    await mkdir(join(runFolder, 'screens', 'nested'), { recursive: true });
    await symlink(join(outside, 'secret.txt'), join(runFolder, 'screens', 'link.png'));

    await syncRunAssets(runFolder, compositionDir);

    expect(await readdir(compositionDir)).toEqual([]);
  });
});
