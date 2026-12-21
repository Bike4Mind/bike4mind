import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { APP_SESSION_PROXY } from '../../apps/appSessionPolicy';
import { captureProjectPage, captureRequestAllowed, captureViewport, resolveCapturePage } from './projectCapture';

const electron = vi.hoisted(() => ({ BrowserWindow: vi.fn(), session: { fromPartition: vi.fn() } }));
vi.mock('electron', () => electron);

function fakeSession() {
  return {
    webRequest: { onBeforeRequest: vi.fn() },
    setPermissionRequestHandler: vi.fn(),
    setPermissionCheckHandler: vi.fn(),
    setDevicePermissionHandler: vi.fn(),
    setDisplayMediaRequestHandler: vi.fn(),
    on: vi.fn(),
    setProxy: vi.fn(async () => undefined),
  };
}

function fakeWindow(script: (code: string) => Promise<unknown>, load: () => Promise<void> = async () => undefined) {
  return {
    loadURL: vi.fn(load),
    destroy: vi.fn(),
    webContents: {
      setWebRTCIPHandlingPolicy: vi.fn(),
      setWindowOpenHandler: vi.fn(),
      on: vi.fn(),
      executeJavaScript: vi.fn(script),
      capturePage: vi.fn(async () => ({ isEmpty: () => false, toPNG: () => Buffer.from('png') })),
    },
  };
}

function install(windows: ReturnType<typeof fakeWindow>[]) {
  const fake = fakeSession();
  electron.session.fromPartition.mockReturnValue(fake);
  electron.BrowserWindow.mockImplementation(function () {
    return windows.shift();
  });
  return fake;
}

const shortPage = async (code: string) => (code.includes('scrollHeight') ? 100 : undefined);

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
    await mkdir(`${root}-other`);
    await writeFile(join(`${root}-other`, 'a.css'), 'body{}');
    expect(await captureRequestAllowed(root, pathToFileURL(join(`${root}-other`, 'a.css')).toString())).toBe(false);
    expect(await captureRequestAllowed(root, `${pathToFileURL(root).toString()}/%2e%2e/secret/key.txt`)).toBe(false);
    expect(await captureRequestAllowed(root, `file://localhost${join(outside, 'key.txt')}`)).toBe(false);
    expect(await captureRequestAllowed(root, `file://localhost${join(root, 'app.css')}`)).toBe(true);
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

  it('locks the session down and cancels requests that leave the folder', async () => {
    const { root } = await folders();
    const window = fakeWindow(shortPage);
    const fake = install([window]);
    const stills = await captureProjectPage({
      folder: root,
      pagePath: join(root, 'index.html'),
      aspectRatio: '16:9',
      settleMs: 0,
    });
    expect(stills).toHaveLength(1);
    expect(fake.setProxy).toHaveBeenCalledWith(APP_SESSION_PROXY);
    expect(fake.setPermissionCheckHandler).toHaveBeenCalled();
    expect(fake.setDevicePermissionHandler).toHaveBeenCalled();
    expect(window.webContents.setWebRTCIPHandlingPolicy).toHaveBeenCalledWith('disable_non_proxied_udp');
    const filter = fake.webRequest.onBeforeRequest.mock.calls[0]![0] as (
      details: { url: string },
      callback: (response: { cancel: boolean }) => void
    ) => void;
    const cancels = (url: string) => new Promise<boolean>(resolve => filter({ url }, answer => resolve(answer.cancel)));
    expect(await cancels('https://example.com/a.js')).toBe(true);
    expect(await cancels(pathToFileURL(join(root, 'app.css')).toString())).toBe(false);
    expect(window.destroy).toHaveBeenCalled();
    expect(fake.webRequest.onBeforeRequest).toHaveBeenLastCalledWith(null);
  });

  it('destroys the window when the load fails', async () => {
    const { root } = await folders();
    const window = fakeWindow(shortPage, async () => {
      throw new Error('boom');
    });
    install([window]);
    await expect(
      captureProjectPage({ folder: root, pagePath: join(root, 'index.html'), aspectRatio: '16:9', settleMs: 0 })
    ).rejects.toThrow('boom');
    expect(window.destroy).toHaveBeenCalled();
  });

  it('frees the queue when a page hangs after load', async () => {
    const { root } = await folders();
    const hung = fakeWindow(() => new Promise(() => undefined));
    install([hung, fakeWindow(shortPage)]);
    const pagePath = join(root, 'index.html');
    await expect(
      captureProjectPage({ folder: root, pagePath, aspectRatio: '16:9', timeoutMs: 50, settleMs: 0 })
    ).rejects.toThrow('took too long to capture');
    expect(hung.destroy).toHaveBeenCalled();
    await expect(
      captureProjectPage({ folder: root, pagePath, aspectRatio: '16:9', settleMs: 0 })
    ).resolves.toHaveLength(1);
  });

  it('sizes the window to the production aspect ratio', () => {
    expect(captureViewport('16:9')).toEqual({ width: 1280, height: 720 });
    expect(captureViewport('9:16')).toEqual({ width: 720, height: 1280 });
  });
});
