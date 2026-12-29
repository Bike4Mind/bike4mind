import { open, type FileHandle } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrowserWindow, ipcMain, powerSaveBlocker, session } from 'electron';
import { IPC_CHANNELS } from '@shared/ipc';
import { PRODUCTION_EXPORT_MAX_TRANSFER_BYTES, type ProductionExportJob } from '@shared/productionExport';
import { trustRendererWindow } from '../../../ipcGate';
import { markExportWindow } from '../../../windows';
import { LocalExportError } from './LocalExportError';
import { openExportSource } from './openExportSource';

const PARTITION = 'production-export';
const PAGE = 'production-export.html';
// The window reports at least every few frames, so this long without a call means it hung.
const STALL_MS = 3 * 60_000;
const MAX_FAILURE_CHARS = 300;

const EXPORT_CHANNELS = [
  IPC_CHANNELS.productionExportJob,
  IPC_CHANNELS.productionExportRead,
  IPC_CHANNELS.productionExportWrite,
  IPC_CHANNELS.productionExportProgress,
  IPC_CHANNELS.productionExportFinish,
] as const;

type ExportAnswers = Record<(typeof EXPORT_CHANNELS)[number], (...args: unknown[]) => unknown>;

export interface ExportRender {
  job: ProductionExportJob;
  /** Where each of `job.sources` is on disk, by file id. */
  paths: ReadonlyMap<string, string>;
  outputPath: string;
  signal: AbortSignal;
  /** 0..1. */
  onProgress(fraction: number): void;
}

export type RenderExport = (render: ExportRender) => Promise<void>;

/** Whether the export window may load `url`: the app's own renderer files, its dev server, or inline data. */
export function exportRequestAllowed(url: string, rendererRoot: string, devUrl?: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'data:' || parsed.protocol === 'blob:') return true;
    if (devUrl) {
      const dev = new URL(devUrl);
      const socketProtocol = dev.protocol === 'https:' ? 'wss:' : 'ws:';
      return parsed.origin === dev.origin || (parsed.protocol === socketProtocol && parsed.host === dev.host);
    }
    // Compared as paths: Chromium and Node escape characters such as "~" and "[" differently in a file URL.
    return parsed.protocol === 'file:' && fileURLToPath(parsed).startsWith(`${rendererRoot}${sep}`);
  } catch {
    return false;
  }
}

const isOffset = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

async function readRange(file: FileHandle, start: number, end: number): Promise<Buffer> {
  const bytes = Buffer.alloc(end - start);
  let filled = 0;
  while (filled < bytes.length) {
    const { bytesRead } = await file.read(bytes, filled, bytes.length - filled, start + filled);
    if (bytesRead === 0) throw new Error('The source ended early');
    filled += bytesRead;
  }
  return bytes;
}

async function writeAt(file: FileHandle, data: Uint8Array, position: number): Promise<void> {
  let written = 0;
  while (written < data.length) {
    const { bytesWritten } = await file.write(data, written, data.length - written, position + written);
    if (bytesWritten === 0) throw new Error('The export file could not be written');
    written += bytesWritten;
  }
}

/**
 * Renders one export in a hidden, sandboxed window with no network. The window never sees a path: it asks for bytes
 * of a file id, and main writes the MP4. Its channels answer only the window of a running export, about that export.
 */
export function createExportRenderer(deps: { warn(message: string): void }): RenderExport {
  const running = new Map<number, ExportAnswers>();
  for (const channel of EXPORT_CHANNELS) {
    ipcMain.handle(channel, (event, ...args: unknown[]) => {
      const answers = running.get(event.sender.id);
      if (!answers) throw new Error('Not the window of a running export');
      return answers[channel](...args);
    });
  }

  return async ({ job, paths, outputPath, signal, onProgress }) => {
    signal.throwIfAborted();
    const devUrl = process.env.ELECTRON_RENDERER_URL;
    const rendererRoot = join(__dirname, '../renderer');
    const exportSession = session.fromPartition(PARTITION, { cache: false });
    exportSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    exportSession.setPermissionCheckHandler(() => false);
    exportSession.webRequest.onBeforeRequest((details, callback) =>
      callback({ cancel: !exportRequestAllowed(details.url, rendererRoot, devUrl) })
    );

    const output = await open(outputPath, 'wx', 0o600);
    const reads = new Set<Promise<Buffer>>();
    let blocker: number | undefined;
    let window: BrowserWindow | undefined;
    let contentsId: number | undefined;
    let stall: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      blocker = powerSaveBlocker.start('prevent-app-suspension');
      await new Promise<void>((resolve, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener('abort', onAbort, { once: true });
        if (signal.aborted) return onAbort();
        window = new BrowserWindow({
          show: false,
          webPreferences: {
            preload: join(__dirname, '../preload/productionExport.js'),
            session: exportSession,
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false,
            backgroundThrottling: false,
            spellcheck: false,
          },
        });
        markExportWindow(window);
        trustRendererWindow(window, EXPORT_CHANNELS);
        const contents = window.webContents;
        contentsId = contents.id;
        contents.setWindowOpenHandler(() => ({ action: 'deny' }));
        contents.on('will-navigate', event => event.preventDefault());
        contents.on('console-message', ({ level, message }) => {
          if (level === 'error') deps.warn(`PRODUCTIONS: export window: ${message}`);
        });
        contents.on('render-process-gone', (_event, { reason }) =>
          reject(new Error(`The export window ended: ${reason}`))
        );
        window.on('closed', () => reject(new Error('The export window was closed')));

        const alive = () => {
          clearTimeout(stall);
          stall = setTimeout(() => reject(new Error('The export stopped responding')), STALL_MS);
        };
        alive();
        const whileAlive =
          (answer: (...args: unknown[]) => unknown) =>
          (...args: unknown[]) => {
            alive();
            return answer(...args);
          };
        running.set(contentsId, {
          [IPC_CHANNELS.productionExportJob]: whileAlive(() => job),
          [IPC_CHANNELS.productionExportRead]: whileAlive(async (fileId, start, end) => {
            const path = typeof fileId === 'string' ? paths.get(fileId) : undefined;
            const source = typeof fileId === 'string' ? job.sources[fileId] : undefined;
            if (
              !path ||
              !source ||
              !isOffset(start) ||
              !isOffset(end) ||
              end < start ||
              end > source.size ||
              end - start > PRODUCTION_EXPORT_MAX_TRANSFER_BYTES
            ) {
              throw new Error('Not a readable part of this export');
            }
            const reading = (async () => {
              const file = await openExportSource(path, source.size);
              try {
                return await readRange(file, start, end);
              } finally {
                await file.close();
              }
            })();
            reads.add(reading);
            try {
              return await reading;
            } finally {
              reads.delete(reading);
            }
          }),
          [IPC_CHANNELS.productionExportWrite]: whileAlive(async (position, data) => {
            if (
              !isOffset(position) ||
              !(data instanceof Uint8Array) ||
              data.length > PRODUCTION_EXPORT_MAX_TRANSFER_BYTES ||
              !Number.isSafeInteger(position + data.length)
            ) {
              throw new Error('Not a part of the exported file');
            }
            try {
              await writeAt(output, data, position);
            } catch (error) {
              // Rejected here too: the window could only report it as a generic failure.
              reject(error);
              throw error;
            }
          }),
          [IPC_CHANNELS.productionExportProgress]: whileAlive(fraction => {
            if (typeof fraction === 'number' && fraction >= 0 && fraction <= 1) onProgress(fraction);
          }),
          [IPC_CHANNELS.productionExportFinish]: whileAlive(failure => {
            if (failure === undefined) resolve();
            else reject(new LocalExportError(String(failure).slice(0, MAX_FAILURE_CHARS)));
          }),
        });

        const loaded = devUrl ? window.loadURL(new URL(PAGE, devUrl).href) : window.loadFile(join(rendererRoot, PAGE));
        loaded.catch(reject);
      });
      if ((await output.stat()).size === 0) throw new Error('The export window returned an empty file');
    } finally {
      if (contentsId !== undefined) running.delete(contentsId);
      clearTimeout(stall);
      if (onAbort) signal.removeEventListener('abort', onAbort);
      if (window && !window.isDestroyed()) window.destroy();
      if (blocker !== undefined) powerSaveBlocker.stop(blocker);
      await Promise.allSettled(reads);
      await output.close();
    }
  };
}
