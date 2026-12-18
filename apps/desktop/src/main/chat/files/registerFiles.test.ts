import { describe, expect, it, vi } from 'vitest';
import type { IpcMain } from 'electron';
import { IPC_CHANNELS } from '@shared/ipc';
import { registerFiles } from './registerFiles';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp' },
  BrowserWindow: { fromWebContents: () => null },
  dialog: {},
  net: { fetch: vi.fn() },
  shell: { openPath: vi.fn(), showItemInFolder: vi.fn() },
}));

function setup() {
  const handlers = new Map<string, (event: unknown, raw: unknown) => unknown>();
  const ipc = { handle: (channel: string, fn: (event: unknown, raw: unknown) => unknown) => handlers.set(channel, fn) };
  registerFiles({
    ipc: ipc as unknown as IpcMain,
    userData: '/tmp/files-test',
    sessions: { scopeKey: () => null } as never,
    media: { clearReusableBucket: async () => {} } as never,
    auth: { getSessionBoundApiClient: () => null } as never,
    send: vi.fn(),
  });
  return (channel: string, raw: unknown) => {
    const handler = handlers.get(channel);
    if (!handler) throw new Error(`no handler for ${channel}`);
    return handler({ sender: {} }, raw);
  };
}

describe('registerFiles', () => {
  it('rejects malformed renderer input before the service sees it', () => {
    const call = setup();
    expect(() => call(IPC_CHANNELS.accountFilesList, { search: '   ' })).toThrow();
    expect(() => call(IPC_CHANNELS.accountFilesList, { search: 'x'.repeat(201) })).toThrow();
    expect(() => call(IPC_CHANNELS.accountFilesList, { extra: true })).toThrow();
    expect(() => call(IPC_CHANNELS.accountFilesBulkDelete, [])).toThrow();
    expect(() =>
      call(
        IPC_CHANNELS.accountFilesBulkDelete,
        Array.from({ length: 101 }, (_, i) => `id${i}`)
      )
    ).toThrow();
    expect(() => call(IPC_CHANNELS.accountFilesBulkDelete, 'id1')).toThrow();
    expect(() => call(IPC_CHANNELS.accountFilesGet, '../etc')).toThrow();
    expect(() => call(IPC_CHANNELS.accountFilesRename, { id: 'a', fileName: '  ' })).toThrow();
    expect(() => call(IPC_CHANNELS.accountFilesUpload, { source: 'path', path: '/a' })).toThrow();
    expect(() => call(IPC_CHANNELS.accountFilesUpload, [{ source: 'path', path: 'notes.txt' }])).toThrow();
    expect(() => call(IPC_CHANNELS.accountFilesUpload, [{ source: 'path', path: '../notes.txt' }])).toThrow();
    expect(() => call(IPC_CHANNELS.accountFilesCancelUpload, 'not-a-uuid')).toThrow();
  });

  it('passes valid input through, answering signed-out as a value', async () => {
    const call = setup();
    await expect(call(IPC_CHANNELS.accountFilesList, { search: ' report ' })).resolves.toEqual({
      ok: false,
      reason: 'signed-out',
    });
    await expect(call(IPC_CHANNELS.accountFilesBulkDelete, ['a', 'b'])).resolves.toEqual({
      ok: false,
      reason: 'signed-out',
    });
    for (const path of ['/Users/me/a.txt', 'C:\\Users\\me\\a.txt', '\\\\server\\share\\a.txt']) {
      await expect(call(IPC_CHANNELS.accountFilesUpload, [{ source: 'path', path }])).resolves.toEqual({
        ok: false,
        reason: 'signed-out',
      });
    }
  });
});
