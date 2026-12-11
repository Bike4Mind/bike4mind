import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserPage } from '../tools/types';
import { captureScreens } from './capture';

type CapturePage = BrowserPage & { url: string };

function capturePage(url: string): CapturePage {
  let size = 'default';
  const page: CapturePage = {
    url,
    currentUrl: () => page.url,
    frameUrls: () => [page.url],
    navigate: vi.fn(async (next: string) => ({ url: next, title: '' })),
    stop: vi.fn(),
    back: vi.fn(async () => undefined),
    snapshot: vi.fn(async () => {
      throw new Error('not used');
    }),
    click: vi.fn(async () => ''),
    scroll: vi.fn(async () => ''),
    fill: vi.fn(async () => ''),
    press: vi.fn(async () => undefined),
    screenshot: vi.fn(async () => Buffer.from(`png at ${size}`)),
    evaluate: vi.fn(async () => null),
    drainEvents: () => [],
    settle: vi.fn(async () => undefined),
    setViewport: vi.fn(async (next: { width: number; height: number } | null) => {
      size = next ? `${next.width}x${next.height}` : 'default';
    }),
    close: vi.fn(async () => undefined),
  };
  return page;
}

describe('captureScreens', () => {
  let runFolder: string;

  beforeEach(async () => {
    runFolder = await mkdtemp(join(tmpdir(), 'marketing-capture-'));
  });
  afterEach(async () => {
    await rm(runFolder, { recursive: true, force: true });
  });

  it('refuses a non-local page', async () => {
    const page = capturePage('https://acme-notes.example.com/notes');

    await expect(captureScreens(page, { runFolder, name: 'notes-list' })).rejects.toThrow(/local pages only/);
    expect(page.setViewport).not.toHaveBeenCalled();
    expect(page.screenshot).not.toHaveBeenCalled();
  });

  it('writes both sizes and restores the viewport', async () => {
    const page = capturePage('http://localhost:4100/notes');

    const { files } = await captureScreens(page, { runFolder, name: 'notes-list' });

    expect(vi.mocked(page.setViewport).mock.calls).toEqual([
      [{ width: 1080, height: 1920 }],
      [{ width: 1920, height: 1080 }],
      [null],
    ]);
    const screens = join(runFolder, 'screens');
    expect(files).toEqual([
      { aspect: '9:16', path: join(screens, 'notes-list-9x16.png'), width: 1080, height: 1920 },
      { aspect: '16:9', path: join(screens, 'notes-list-16x9.png'), width: 1920, height: 1080 },
    ]);
    expect(await readFile(join(screens, 'notes-list-9x16.png'), 'utf8')).toBe('png at 1080x1920');
    expect(await readFile(join(screens, 'notes-list-16x9.png'), 'utf8')).toBe('png at 1920x1080');
  });

  it('captures only the sizes asked for', async () => {
    const page = capturePage('http://localhost:4100/notes');

    const { files } = await captureScreens(page, { runFolder, name: 'editor', sizes: ['16:9'] });

    expect(files.map(file => file.aspect)).toEqual(['16:9']);
    expect(await readdir(join(runFolder, 'screens'))).toEqual(['editor-16x9.png']);
  });

  it('captures the square and 4:5 post sizes', async () => {
    const page = capturePage('http://localhost:4100/notes');

    const { files } = await captureScreens(page, { runFolder, name: 'editor', sizes: ['1:1', '4:5'] });

    expect(files).toEqual([
      { aspect: '1:1', path: join(runFolder, 'screens', 'editor-1x1.png'), width: 1440, height: 1440 },
      { aspect: '4:5', path: join(runFolder, 'screens', 'editor-4x5.png'), width: 1440, height: 1800 },
    ]);
  });

  it('restores the viewport when a screenshot throws', async () => {
    const page = capturePage('http://localhost:4100/notes');
    vi.mocked(page.screenshot).mockRejectedValueOnce(new Error('The page rendered nothing to capture yet.'));

    await expect(captureScreens(page, { runFolder, name: 'notes-list' })).rejects.toThrow('rendered nothing');
    expect(vi.mocked(page.setViewport).mock.calls.at(-1)).toEqual([null]);
  });

  it('refuses a page that navigated off local while it settled, and still restores the viewport', async () => {
    const page = capturePage('http://localhost:4100/notes');
    vi.mocked(page.settle).mockImplementationOnce(async () => {
      page.url = 'https://elsewhere.example.com/';
    });

    await expect(captureScreens(page, { runFolder, name: 'notes-list' })).rejects.toThrow(/local pages only/);
    expect(page.screenshot).not.toHaveBeenCalled();
    expect(vi.mocked(page.setViewport).mock.calls.at(-1)).toEqual([null]);
  });

  it.each(['../escape', 'Notes', 'a/b', '', 'x'.repeat(41)])('refuses the screen name %j', async name => {
    const page = capturePage('http://localhost:4100/notes');

    await expect(captureScreens(page, { runFolder, name })).rejects.toThrow(/screen name/);
    expect(page.screenshot).not.toHaveBeenCalled();
  });
});
