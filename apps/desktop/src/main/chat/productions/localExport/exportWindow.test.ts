import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IPC_CHANNELS } from '@shared/ipc';
import type { ProductionExportJob } from '@shared/productionExport';
import { createExportRenderer, exportRequestAllowed } from './exportWindow';

type Handler = (event: { sender: { id: number } }, ...args: unknown[]) => unknown;

const electron = vi.hoisted(() => ({
  handlers: new Map<string, unknown>(),
  windows: [] as { webContents: { id: number }; destroyed: boolean }[],
}));

vi.mock('electron', () => ({
  BrowserWindow: class {
    destroyed = false;
    webContents = {
      id: electron.windows.length + 1,
      on: vi.fn(),
      once: vi.fn(),
      setWindowOpenHandler: vi.fn(),
    };
    on = vi.fn();
    loadFile = vi.fn(async () => undefined);
    loadURL = vi.fn(async () => undefined);
    constructor() {
      electron.windows.push(this);
    }
    isDestroyed() {
      return this.destroyed;
    }
    destroy() {
      this.destroyed = true;
    }
  },
  ipcMain: { handle: (channel: string, handler: unknown) => electron.handlers.set(channel, handler) },
  powerSaveBlocker: { start: () => 1, stop: vi.fn() },
  session: {
    fromPartition: () => ({
      setPermissionRequestHandler: vi.fn(),
      setPermissionCheckHandler: vi.fn(),
      webRequest: { onBeforeRequest: vi.fn() },
    }),
  },
}));

const root = resolve('/apps/b4m~1/[beta] build/renderer');
const page = pathToFileURL(join(root, 'production-export.html')).href;

describe('the export channels', () => {
  let directory: string;
  beforeEach(async () => {
    electron.handlers.clear();
    electron.windows.length = 0;
    directory = await realpath(await mkdtemp(join(tmpdir(), 'export-window-')));
  });
  afterEach(() => rm(directory, { recursive: true, force: true }));

  const call = async (windowId: number, channel: string, ...args: unknown[]) =>
    (electron.handlers.get(channel) as Handler)({ sender: { id: windowId } }, ...args);

  it('answer each running export window about its own export only', async () => {
    const render = createExportRenderer({ warn: vi.fn() });
    const start = async (name: string) => {
      const source = join(directory, `${name}.src`);
      await writeFile(source, name);
      const output = { id: 'wide', aspectRatio: '16:9' as const, width: 320, height: 180 };
      const job: ProductionExportJob = {
        timeline: { version: 1, durationMs: 1000, fps: 30, backgroundColor: '#000000', outputs: [output], tracks: [] },
        output,
        sources: { [name]: { kind: 'video', mimeType: 'video/mp4', size: name.length } },
      };
      const outputPath = join(directory, `${name}.mp4`);
      const done = render({
        job,
        paths: new Map([[name, source]]),
        outputPath,
        signal: new AbortController().signal,
        onProgress: vi.fn(),
      });
      const count = electron.windows.length;
      await vi.waitFor(() => expect(electron.windows.length).toBe(count + 1));
      return { id: electron.windows[count].webContents.id, job, outputPath, done };
    };
    const first = await start('one');
    const second = await start('two');

    expect(await call(first.id, IPC_CHANNELS.productionExportJob)).toBe(first.job);
    expect(await call(second.id, IPC_CHANNELS.productionExportJob)).toBe(second.job);
    expect(String(await call(first.id, IPC_CHANNELS.productionExportRead, 'one', 0, 3))).toBe('one');
    await expect(call(first.id, IPC_CHANNELS.productionExportRead, 'two', 0, 3)).rejects.toThrow(/Not a readable/);
    await expect(call(first.id, IPC_CHANNELS.productionExportRead, 'one', 2, 4)).rejects.toThrow(/Not a readable/);
    await writeFile(join(directory, 'two.src'), 'a different source');
    await expect(call(second.id, IPC_CHANNELS.productionExportRead, 'two', 0, 3)).rejects.toThrow(/changed/);
    await expect(call(99, IPC_CHANNELS.productionExportJob)).rejects.toThrow(/Not the window/);

    await call(first.id, IPC_CHANNELS.productionExportWrite, 0, new Uint8Array([111, 107]));
    await call(first.id, IPC_CHANNELS.productionExportFinish);
    await first.done;
    expect(await readFile(first.outputPath, 'utf8')).toBe('ok');
    expect(electron.windows[0].destroyed).toBe(true);
    await expect(call(first.id, IPC_CHANNELS.productionExportJob)).rejects.toThrow(/Not the window/);

    await call(second.id, IPC_CHANNELS.productionExportFinish);
    await expect(second.done).rejects.toThrow(/empty file/);
  });
});

describe('exportRequestAllowed', () => {
  it('loads the app files however the URL escapes the install path', () => {
    expect(exportRequestAllowed(page, root)).toBe(true);
    const loose = page.replace('%7E', '~').replace('%5B', '[').replace('%5D', ']');
    expect(loose).not.toBe(page);
    expect(exportRequestAllowed(loose, root)).toBe(true);
    expect(exportRequestAllowed('data:image/svg+xml,x', root)).toBe(true);
  });

  it.each([
    ['the network', 'https://example.com/x.js'],
    ['a file outside the app', pathToFileURL(resolve(root, '../unrelated/fixture.txt')).href],
    ['a sibling folder with the same prefix', `${pathToFileURL(root).href}-other/x.js`],
    ['a path that climbs out', `${pathToFileURL(root).href}/../main/index.js`],
    ['an escaped separator', `${pathToFileURL(root).href}/..%2Fmain/index.js`],
    ['something that is not a URL', 'nope'],
  ])('refuses %s', (_label, url) => {
    expect(exportRequestAllowed(url, root)).toBe(false);
  });

  it('allows only the dev server in a dev build', () => {
    const dev = 'http://localhost:4000';
    expect(exportRequestAllowed('http://localhost:4000/src/x.ts', root, dev)).toBe(true);
    expect(exportRequestAllowed('ws://localhost:4000/', root, dev)).toBe(true);
    expect(exportRequestAllowed('http://localhost:4001/x', root, dev)).toBe(false);
    expect(exportRequestAllowed('https://localhost:4000/x', root, dev)).toBe(false);
    expect(exportRequestAllowed(page, root, dev)).toBe(false);
  });
});
