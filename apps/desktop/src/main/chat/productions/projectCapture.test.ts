import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { captureRequestAllowed, captureViewport, resolveCapturePage } from './projectCapture';

vi.mock('electron', () => ({ BrowserWindow: vi.fn(), session: { fromPartition: vi.fn() } }));

const cleanup: string[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

async function folders() {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'project-capture-')));
  cleanup.push(base);
  const root = join(base, 'site');
  const outside = join(base, 'secret');
  await mkdir(root);
  await mkdir(outside);
  await writeFile(join(root, 'index.html'), '<h1>Hi</h1>');
  await writeFile(join(root, 'app.css'), 'body{}');
  await writeFile(join(outside, 'key.txt'), 'nope');
  await symlink(join(outside, 'key.txt'), join(root, 'escape.txt'));
  return { root, outside };
}

describe('project capture path check', () => {
  it('allows files inside the folder and inline data', async () => {
    const { root } = await folders();
    expect(await captureRequestAllowed(root, pathToFileURL(join(root, 'app.css')).toString())).toBe(true);
    expect(await captureRequestAllowed(root, 'data:image/png;base64,AAAA')).toBe(true);
  });

  it('refuses the network, files outside the folder and symlinks that lead out', async () => {
    const { root, outside } = await folders();
    expect(await captureRequestAllowed(root, 'https://example.com/a.js')).toBe(false);
    expect(await captureRequestAllowed(root, 'http://localhost:3000/')).toBe(false);
    expect(await captureRequestAllowed(root, pathToFileURL(join(outside, 'key.txt')).toString())).toBe(false);
    expect(await captureRequestAllowed(root, pathToFileURL(join(root, 'escape.txt')).toString())).toBe(false);
    expect(await captureRequestAllowed(root, pathToFileURL(join(root, 'missing.css')).toString())).toBe(false);
    expect(await captureRequestAllowed(root, 'file://remote-host/share/a.css')).toBe(false);
    expect(await captureRequestAllowed(root, 'not a url')).toBe(false);
  });

  it('refuses a page that resolves outside the folder', async () => {
    const { root, outside } = await folders();
    await expect(resolveCapturePage(root, join(root, 'index.html'))).resolves.toEqual({
      root,
      page: join(root, 'index.html'),
    });
    await expect(resolveCapturePage(root, join(outside, 'key.txt'))).rejects.toThrow('outside the linked folder');
    await expect(resolveCapturePage(root, join(root, 'escape.txt'))).rejects.toThrow('outside the linked folder');
  });

  it('sizes the window to the production aspect ratio', () => {
    expect(captureViewport('16:9')).toEqual({ width: 1280, height: 720 });
    expect(captureViewport('9:16')).toEqual({ width: 720, height: 1280 });
  });
});
