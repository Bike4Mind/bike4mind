import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import type { IpcMain } from 'electron';
import { describe, expect, it, vi } from 'vitest';
import {
  handleFromUntrustedRenderer,
  installIpcSenderGate,
  trustRendererWindow,
  UNTRUSTED_CHANNELS,
  UntrustedSenderError,
} from './ipcGate';

type Listener = (event: FakeEvent, ...args: unknown[]) => unknown;
type FakeEvent = { sender: { id: number }; senderFrame: { parent: unknown } | null; returnValue?: unknown };

/** An ipcMain that records what is registered on it, so a call can be dispatched as Electron would. */
function fakeIpcMain() {
  const handlers = new Map<string, Listener>();
  const listeners = new Map<string, Listener[]>();
  const ipc = {
    handle: vi.fn((channel: string, listener: Listener) => handlers.set(channel, listener)),
    handleOnce: vi.fn((channel: string, listener: Listener) => handlers.set(channel, listener)),
    on: vi.fn((channel: string, listener: Listener) =>
      listeners.set(channel, [...(listeners.get(channel) ?? []), listener])
    ),
    once: vi.fn((channel: string, listener: Listener) =>
      listeners.set(channel, [...(listeners.get(channel) ?? []), listener])
    ),
    addListener: vi.fn(),
    prependListener: vi.fn((channel: string, listener: Listener) =>
      listeners.set(channel, [listener, ...(listeners.get(channel) ?? [])])
    ),
    prependOnceListener: vi.fn((channel: string, listener: Listener) =>
      listeners.set(channel, [listener, ...(listeners.get(channel) ?? [])])
    ),
    removeListener: vi.fn((channel: string, listener: Listener) =>
      listeners.set(
        channel,
        (listeners.get(channel) ?? []).filter(candidate => candidate !== listener)
      )
    ),
    off: vi.fn(),
  };
  return {
    // Only the registration methods the gate wraps; IpcMain's full surface is not needed here.
    ipcMain: ipc as unknown as IpcMain,
    invoke: (channel: string, event: FakeEvent, ...args: unknown[]) => handlers.get(channel)?.(event, ...args),
    send: (channel: string, event: FakeEvent, ...args: unknown[]) =>
      (listeners.get(channel) ?? []).forEach(listener => listener(event, ...args)),
    listenerCount: (channel: string) => (listeners.get(channel) ?? []).length,
  };
}

let nextWebContentsId = 1000;

function trustedWindow(channels?: readonly string[]) {
  const destroyed: (() => void)[] = [];
  const window = {
    webContents: {
      id: nextWebContentsId++,
      once: (_event: 'destroyed', listener: () => void) => destroyed.push(listener),
    },
  };
  trustRendererWindow(window, channels);
  return { id: window.webContents.id, destroy: () => destroyed.forEach(listener => listener()) };
}

const mainFrame = (id: number): FakeEvent => ({ sender: { id }, senderFrame: { parent: null } });
const subFrame = (id: number): FakeEvent => ({ sender: { id }, senderFrame: { parent: {} } });

describe('the IPC sender gate', () => {
  it("runs a handler only for a trusted window's main frame", async () => {
    const fake = fakeIpcMain();
    installIpcSenderGate(fake.ipcMain);
    const listener = vi.fn(() => 'ok');
    fake.ipcMain.handle('settings:get', listener);
    const trusted = trustedWindow();

    expect(fake.invoke('settings:get', mainFrame(trusted.id), 'a')).toBe('ok');
    expect(listener).toHaveBeenCalledWith(mainFrame(trusted.id), 'a');

    for (const event of [
      mainFrame(trusted.id + 5000),
      subFrame(trusted.id),
      { sender: { id: trusted.id }, senderFrame: null },
    ]) {
      expect(() => fake.invoke('settings:get', event)).toThrow(UntrustedSenderError);
    }
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('allows a restricted window to invoke only its bridge channels', () => {
    const fake = fakeIpcMain();
    installIpcSenderGate(fake.ipcMain);
    const trusted = trustedWindow(['worker:result']);
    const settings = vi.fn();
    fake.ipcMain.handle('worker:result', () => 'ok');
    fake.ipcMain.handle('settings:get', settings);

    expect(fake.invoke('worker:result', mainFrame(trusted.id))).toBe('ok');
    expect(() => fake.invoke('settings:get', mainFrame(trusted.id))).toThrow(UntrustedSenderError);
    expect(settings).not.toHaveBeenCalled();
  });

  it('forgets a window once its renderer is destroyed', () => {
    const fake = fakeIpcMain();
    installIpcSenderGate(fake.ipcMain);
    fake.ipcMain.handleOnce('auth:state', () => 'ok');
    const trusted = trustedWindow();
    trusted.destroy();
    expect(() => fake.invoke('auth:state', mainFrame(trusted.id))).toThrow(UntrustedSenderError);
  });

  it('drops an event from an untrusted sender, answering a sendSync with null', () => {
    const fake = fakeIpcMain();
    installIpcSenderGate(fake.ipcMain);
    const listener = vi.fn();
    fake.ipcMain.on('log:write', listener);
    const trusted = trustedWindow();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const refused: FakeEvent = mainFrame(trusted.id + 5000);
    fake.send('log:write', refused);
    expect(listener).not.toHaveBeenCalled();
    expect(refused.returnValue).toBeNull();

    fake.send('log:write', mainFrame(trusted.id));
    expect(listener).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('gates every listener alias, not only on and once', () => {
    const fake = fakeIpcMain();
    installIpcSenderGate(fake.ipcMain);
    const listener = vi.fn();
    fake.ipcMain.addListener('log:write', listener);
    fake.ipcMain.prependListener('log:write', listener);
    fake.ipcMain.prependOnceListener('log:write', listener);
    const trusted = trustedWindow();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    fake.send('log:write', mainFrame(trusted.id + 5000));
    expect(listener).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(3);

    fake.send('log:write', mainFrame(trusted.id));
    expect(listener).toHaveBeenCalledTimes(3);
    warn.mockRestore();
  });

  it('removes a gated listener by the function it was registered with', () => {
    const fake = fakeIpcMain();
    installIpcSenderGate(fake.ipcMain);
    const listener = vi.fn();
    fake.ipcMain.on('log:write', listener);
    fake.ipcMain.removeListener('log:write', listener);
    expect(fake.listenerCount('log:write')).toBe(0);
  });

  it('lets only a listed channel past the gate, and only once the gate is installed', () => {
    const before = fakeIpcMain();
    expect(() => handleFromUntrustedRenderer(before.ipcMain, 'installedapp:bridge-request', vi.fn())).toThrow(
      /installIpcSenderGate/
    );

    const fake = fakeIpcMain();
    installIpcSenderGate(fake.ipcMain);
    expect(() => handleFromUntrustedRenderer(fake.ipcMain, 'settings:get', vi.fn())).toThrow(/not an untrusted/);

    const bridge = vi.fn(() => 'answered');
    handleFromUntrustedRenderer(fake.ipcMain, 'installedapp:bridge-request', bridge);
    expect(fake.invoke('installedapp:bridge-request', mainFrame(424242))).toBe('answered');
    expect([...UNTRUSTED_CHANNELS]).toEqual(['installedapp:bridge-request']);
  });
});

describe('where the gate is installed', () => {
  const mainDirectory = __dirname;

  it('is the second import of the main entry, right after the identity bootstrap', async () => {
    const source = await readFile(join(mainDirectory, 'index.ts'), 'utf8');
    const imports = [...source.matchAll(/^import\s[^;]*?['"]([^'"]+)['"];?$/gms)].map(match => match[1]);
    expect(imports.slice(0, 2)).toEqual(['./bootstrapIdentity', './installIpcGate']);
  });

  it('is the only way main registers IPC, and only the installed-app bridge passes it', async () => {
    const files = await sourceFiles(mainDirectory);
    const bypassing: string[] = [];
    const untrusted: string[] = [];
    for (const file of files) {
      const source = await readFile(file, 'utf8');
      const name = relative(mainDirectory, file);
      // Per-webContents IPC (`webContents.ipc`) does not go through ipcMain, so the gate never sees it.
      if (/\b(webContents|contents|sender|frame)\.ipc\b/.test(source)) bypassing.push(name);
      if (/handleFromUntrustedRenderer\(/.test(source) && name !== 'ipcGate.ts') untrusted.push(name);
    }
    expect(bypassing).toEqual([]);
    expect(untrusted.sort()).toEqual(['apps/index.ts', 'apps/ipc.ts']);
  });
});

async function sourceFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true, recursive: true });
  return entries
    .filter(entry => entry.isFile() && /\.ts$/.test(entry.name) && !/\.test\.ts$/.test(entry.name))
    .filter(entry => !entry.parentPath.includes('__tests__'))
    .map(entry => join(entry.parentPath, entry.name));
}
