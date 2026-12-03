import { describe, expect, it, vi } from 'vitest';
import { AppIdentityRegistry } from './identity';
import {
  appWindowWebPreferences,
  AppWindowHost,
  appWindowTitle,
  isOwnAppUrl,
  type AppWindowLoad,
  type AppWindowPort,
  type AppWindowSpec,
} from './windowHost';
import { appId } from './__tests__/support';

const APP_ONE = appId('app-one');
const APP_TWO = appId('app-two');

type FakeWindow = AppWindowPort & {
  closedListeners: (() => void)[];
  navigationGuard: ((url: string) => boolean) | null;
  fireClosed(): void;
};

function fakeWindowFactory(onLoad: (window: FakeWindow) => Promise<AppWindowLoad | void> = async () => undefined) {
  let nextId = 100;
  const created: FakeWindow[] = [];
  const createWindow = (_spec: AppWindowSpec<string>): AppWindowPort => {
    const window: FakeWindow = {
      webContentsId: nextId++,
      closedListeners: [],
      navigationGuard: null,
      denyWindowOpen: vi.fn(),
      guardNavigation: vi.fn(allow => {
        window.navigationGuard = allow;
      }),
      lockTitle: vi.fn(),
      loadURL: vi.fn(async () => (await onLoad(window)) ?? { status: 'loaded' as const }),
      focus: vi.fn(),
      // Electron reports a destroyed window closed asynchronously.
      destroy: vi.fn(() => queueMicrotask(() => window.fireClosed())),
      onClosed: listener => window.closedListeners.push(listener),
      fireClosed: () => window.closedListeners.forEach(listener => listener()),
    };
    created.push(window);
    return window;
  };
  return { createWindow, created };
}

function spec(id = APP_ONE): AppWindowSpec<string> {
  return {
    appId: id,
    title: `App ${id}`,
    session: `session-${id}`,
    placement: { bounds: { width: 800, height: 600 }, maximized: false },
    stateSink: { update: async () => undefined },
  };
}

describe('AppWindowHost', () => {
  it('maps identity before loading, locks the window down, and loads the entry on its own origin', async () => {
    const identity = new AppIdentityRegistry();
    let mappedAtLoad: string | null = null;
    const { createWindow, created } = fakeWindowFactory(async window => {
      mappedAtLoad = identity.appOf(window.webContentsId);
    });
    const host = new AppWindowHost({ createWindow, identity, onClosed: vi.fn() });

    expect(await host.open(spec(), 'index.html')).toEqual({ status: 'opened' });

    const [window] = created;
    expect(mappedAtLoad).toBe(APP_ONE);
    expect(window.loadURL).toHaveBeenCalledWith('b4m-app://app-one/index.html');
    expect(window.denyWindowOpen).toHaveBeenCalled();
    expect(window.lockTitle).toHaveBeenCalledWith(appWindowTitle('App app-one'));
    expect(appWindowTitle('App app-one')).toBe('App app-one - Bike4Mind app');
    expect(window.navigationGuard?.('b4m-app://app-one/other.html')).toBe(true);
    expect(window.navigationGuard?.('b4m-app://app-two/index.html')).toBe(false);
    expect(window.navigationGuard?.('https://example.com/')).toBe(false);
  });

  it('focuses the running window instead of opening a second one', async () => {
    const { createWindow, created } = fakeWindowFactory();
    const host = new AppWindowHost({ createWindow, identity: new AppIdentityRegistry(), onClosed: vi.fn() });
    await host.open(spec(), 'index.html');
    await host.open(spec(), 'index.html');
    expect(created).toHaveLength(1);
    expect(created[0].focus).toHaveBeenCalledTimes(1);
  });

  it('forgets identity and reports the app closed when its window closes, leaving others alone', async () => {
    const identity = new AppIdentityRegistry();
    const onClosed = vi.fn();
    const { createWindow, created } = fakeWindowFactory();
    const host = new AppWindowHost({ createWindow, identity, onClosed });
    await host.open(spec(APP_ONE), 'index.html');
    await host.open(spec(APP_TWO), 'index.html');
    const [one, two] = created;

    one.fireClosed();

    expect(identity.appOf(one.webContentsId)).toBeNull();
    expect(identity.appOf(two.webContentsId)).toBe(APP_TWO);
    expect(host.isOpen(APP_ONE)).toBe(false);
    expect(host.isOpen(APP_TWO)).toBe(true);
    expect(onClosed).toHaveBeenCalledWith(APP_ONE);
  });

  it('closes the window and reports failure when the entry does not load', async () => {
    const identity = new AppIdentityRegistry();
    const { createWindow, created } = fakeWindowFactory(async () => {
      throw new Error('ERR_FAILED (-2) loading');
    });
    const host = new AppWindowHost({ createWindow, identity, onClosed: vi.fn() });

    expect(await host.open(spec(), 'index.html')).toEqual({ status: 'failed', message: 'ERR_FAILED (-2) loading' });
    expect(created[0].destroy).toHaveBeenCalled();
    expect(identity.appOf(created[0].webContentsId)).toBeNull();
    expect(host.isOpen(APP_ONE)).toBe(false);
  });

  it('counts the app open when the page itself supersedes the entry load within its origin', async () => {
    const { createWindow, created } = fakeWindowFactory(async () => ({
      status: 'superseded',
      currentUrl: 'b4m-app://app-one/app.html',
    }));
    const host = new AppWindowHost({ createWindow, identity: new AppIdentityRegistry(), onClosed: vi.fn() });

    expect(await host.open(spec(), 'index.html')).toEqual({ status: 'opened' });
    expect(created[0].destroy).not.toHaveBeenCalled();
    expect(host.isOpen(APP_ONE)).toBe(true);
  });

  it('fails a superseded load that did not leave the window on the app', async () => {
    const { createWindow, created } = fakeWindowFactory(async () => ({ status: 'superseded', currentUrl: '' }));
    const host = new AppWindowHost({ createWindow, identity: new AppIdentityRegistry(), onClosed: vi.fn() });

    expect((await host.open(spec(), 'index.html')).status).toBe('failed');
    expect(created[0].destroy).toHaveBeenCalled();
    expect(host.isOpen(APP_ONE)).toBe(false);
  });

  it('does not close a newer window for the app when an older load fails late', async () => {
    let failFirstLoad: (error: Error) => void = () => undefined;
    const firstLoad = new Promise<never>((_resolve, reject) => {
      failFirstLoad = reject;
    });
    const { createWindow, created } = fakeWindowFactory(async window =>
      window === created[0] ? firstLoad : undefined
    );
    const host = new AppWindowHost({ createWindow, identity: new AppIdentityRegistry(), onClosed: vi.fn() });

    const opening = host.open(spec(), 'index.html');
    host.destroy(APP_ONE);
    expect(await host.open(spec(), 'index.html')).toEqual({ status: 'opened' });
    failFirstLoad(new Error('ERR_ABORTED'));

    expect((await opening).status).toBe('failed');
    expect(created[1].destroy).not.toHaveBeenCalled();
    expect(host.isOpen(APP_ONE)).toBe(true);
  });

  it('unmaps a window it destroys at once, before Electron reports it closed', async () => {
    const identity = new AppIdentityRegistry();
    const onClosed = vi.fn();
    const { createWindow, created } = fakeWindowFactory();
    const host = new AppWindowHost({ createWindow, identity, onClosed });
    await host.open(spec(APP_ONE), 'index.html');
    await host.open(spec(APP_TWO), 'index.html');

    host.destroyAll();

    for (const window of created) expect(window.destroy).toHaveBeenCalledTimes(1);
    expect(host.openAppIds()).toEqual([]);
    expect(identity.appOf(created[0].webContentsId)).toBeNull();
    expect(onClosed).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(onClosed.mock.calls).toEqual([[APP_ONE], [APP_TWO]]);
  });
});

describe('appWindowWebPreferences', () => {
  it('is sandboxed and isolated, with no Node and no webview', () => {
    expect(appWindowWebPreferences('/preload.js')).toMatchObject({
      preload: '/preload.js',
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      webviewTag: false,
      webSecurity: true,
    });
  });
});

describe('isOwnAppUrl', () => {
  it('compares protocol and host, never URL.origin', () => {
    expect(isOwnAppUrl(APP_ONE, 'b4m-app://app-one/a/b.html')).toBe(true);
    expect(isOwnAppUrl(APP_ONE, 'b4m-app://app-one:8080/')).toBe(false);
    expect(isOwnAppUrl(APP_ONE, 'b4m-artifact://app-one/')).toBe(false);
    expect(isOwnAppUrl(APP_ONE, 'not a url')).toBe(false);
  });
});
