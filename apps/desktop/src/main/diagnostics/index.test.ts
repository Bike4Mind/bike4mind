import { EventEmitter } from 'node:events';
import { homedir } from 'node:os';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthenticatedApiClient } from '@bike4mind/client-auth';
import { IPC_CHANNELS } from '@shared/ipc';

const ipc = vi.hoisted(() => ({ handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>() }));

vi.mock('electron', () => ({
  app: { isPackaged: true, getVersion: () => '1.8.0', getPath: () => '/unused', on: vi.fn() },
  ipcMain: {
    handle: (channel: string, handler: () => unknown) => ipc.handlers.set(channel, handler),
    on: (channel: string, handler: () => unknown) => ipc.handlers.set(channel, handler),
  },
  shell: {},
  BrowserWindow: { getAllWindows: () => [] },
  clipboard: {},
}));

const { registerDiagnostics } = await import('.');
const { registerDevLog } = await import('../devlog');
const { registerRendererErrorLog } = await import('../rendererErrors');
const { registerAccount } = await import('../account');

const sender = (id: number) => Object.assign(new EventEmitter(), { id, getURL: () => 'app://index.html#/' });
const call = (channel: string, from: { id: number }, ...args: unknown[]) =>
  ipc.handlers.get(channel)?.({ sender: from }, ...args);

const post = vi.fn(async () => ({}));
const auth = {
  getState: () => ({ status: 'signed-in', user: { id: 'u1' }, environment: { url: 'https://b4m.example.com' } }),
  getApiClient: () => ({ post }) as unknown as AuthenticatedApiClient,
};

process.getSystemVersion ??= () => '15.2';
registerAccount(auth as never);
registerDevLog();
registerRendererErrorLog();
registerDiagnostics({ summary: () => ({ model: 'gpt-5-5' }), hostedEngine: async () => 'openai' });

const bug = { content: '', type: 'Bug', bugReason: 'slow', includeDiagnostics: true, sessionId: 's1' };

describe('diagnostics over IPC', () => {
  beforeEach(() => post.mockClear());

  it('sends exactly what the window previewed, with errors from every renderer channel', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const window = sender(1);
    call(IPC_CHANNELS.devLogReportError, window, { kind: 'unhandledrejection', message: `lost ${homedir()}/p` });
    call(IPC_CHANNELS.rendererReportError, window, { message: 'render broke' });
    call(IPC_CHANNELS.diagnosticsReportShown, window, { kind: 'app_error', message: 'no worktree', source: 'spawn' });

    const preview = await call(IPC_CHANNELS.diagnosticsCollect, window, { sessionId: 's1' });
    expect(preview).toMatchObject([
      { kind: 'unhandled_rejection', message: 'lost ~/p' },
      { kind: 'app_error', message: 'render broke' },
      { kind: 'app_error', message: 'spawn error: no worktree' },
      { message: 'app_version: 1.8.0' },
      { message: 'channel: stable' },
      { message: expect.stringMatching(/^os: \S+ \S+ \S+$/) },
      { message: 'model: gpt-5-5' },
      { message: 'engine: openai' },
    ]);

    call(IPC_CHANNELS.diagnosticsReportShown, window, { kind: 'app_error', message: 'later', source: 'send' });
    await expect(call(IPC_CHANNELS.accountSendFeedback, window, bug)).resolves.toEqual({ ok: true });
    expect(post).toHaveBeenCalledWith('/api/feedback', expect.objectContaining({ diagnostics: preview }));

    // Sent, so the next report without a new preview is collected afresh.
    await call(IPC_CHANNELS.accountSendFeedback, window, bug);
    expect(JSON.stringify(post.mock.calls[1])).toContain('later');
  });

  it('keeps the preview for a retry after a failed send, and drops it with the window', async () => {
    const window = sender(2);
    const preview = await call(IPC_CHANNELS.diagnosticsCollect, window, { sessionId: 's1' });
    call(IPC_CHANNELS.diagnosticsReportShown, window, { kind: 'app_error', message: 'even later', source: 'send' });
    post.mockRejectedValueOnce(new Error('offline'));
    await expect(call(IPC_CHANNELS.accountSendFeedback, window, bug)).resolves.toMatchObject({ ok: false });
    await call(IPC_CHANNELS.accountSendFeedback, window, bug);
    expect(post).toHaveBeenLastCalledWith('/api/feedback', expect.objectContaining({ diagnostics: preview }));

    await call(IPC_CHANNELS.diagnosticsCollect, window, { sessionId: 's1' });
    call(IPC_CHANNELS.diagnosticsReportShown, window, { kind: 'app_error', message: 'after close', source: 'send' });
    window.emit('destroyed');
    await call(IPC_CHANNELS.accountSendFeedback, window, bug);
    expect(JSON.stringify(post.mock.lastCall)).toContain('after close');
  });

  it('posts no diagnostics when they are turned off', async () => {
    const window = sender(3);
    await call(IPC_CHANNELS.diagnosticsCollect, window, { sessionId: 's1' });
    await call(IPC_CHANNELS.accountSendFeedback, window, { ...bug, includeDiagnostics: false });
    expect(JSON.stringify(post.mock.calls)).not.toContain('diagnostics');
  });
});
