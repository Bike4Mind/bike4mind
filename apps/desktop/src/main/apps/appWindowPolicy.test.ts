import { describe, expect, it, vi } from 'vitest';
import { appWindowPort, type AppPolicyWindow } from './appWindowPolicy';

type Listener = (...args: unknown[]) => unknown;

/** A BrowserWindow that records the listeners the policy installs. */
function recordingWindow() {
  const windowListeners = new Map<string, Listener[]>();
  const contentsListeners = new Map<string, Listener[]>();
  const record = (map: Map<string, Listener[]>) => (event: string, listener: Listener) =>
    map.set(event, [...(map.get(event) ?? []), listener]);
  const contents = {
    id: 7,
    on: vi.fn(record(contentsListeners)),
    setWindowOpenHandler: vi.fn(),
    setWebRTCIPHandlingPolicy: vi.fn(),
    getURL: vi.fn(() => 'b4m-app://app-one/app.html'),
  };
  const fake = {
    webContents: contents,
    on: vi.fn(record(windowListeners)),
    setTitle: vi.fn(),
    loadURL: vi.fn<(url: string) => Promise<void>>(async () => undefined),
    isMinimized: vi.fn(() => false),
    restore: vi.fn(),
    show: vi.fn(),
    focus: vi.fn(),
    isDestroyed: vi.fn(() => false),
    destroy: vi.fn(),
  };
  const fire = (map: Map<string, Listener[]>, event: string, ...args: unknown[]) =>
    (map.get(event) ?? []).forEach(listener => listener(...args));
  return {
    // BrowserWindow's overloaded event typing is not reproducible on a plain object.
    window: fake as unknown as AppPolicyWindow,
    fake,
    contents,
    fireWindow: (event: string, ...args: unknown[]) => fire(windowListeners, event, ...args),
    fireContents: (event: string, ...args: unknown[]) => fire(contentsListeners, event, ...args),
  };
}

const preventable = (extra: object = {}) => ({ ...extra, preventDefault: vi.fn() });

describe('appWindowPort', () => {
  it('limits WebRTC to proxied connections as soon as the window exists', () => {
    const { window, contents } = recordingWindow();
    appWindowPort(window);
    expect(contents.setWebRTCIPHandlingPolicy).toHaveBeenCalledWith('disable_non_proxied_udp');
  });

  it('lets no unload handler keep the window open', () => {
    const { window, fireContents } = recordingWindow();
    appWindowPort(window);
    const event = preventable();
    fireContents('will-prevent-unload', event);
    expect(event.preventDefault).toHaveBeenCalled();
  });

  it('refuses webviews and answers a Bluetooth picker with no device', () => {
    const { window, fireContents } = recordingWindow();
    appWindowPort(window);
    const attach = preventable();
    fireContents('will-attach-webview', attach);
    expect(attach.preventDefault).toHaveBeenCalled();
    const pick = preventable();
    const callback = vi.fn();
    fireContents('select-bluetooth-device', pick, [{ deviceId: 'a' }], callback);
    expect(pick.preventDefault).toHaveBeenCalled();
    expect(callback).toHaveBeenCalledWith('');
  });

  it('denies window.open and guards navigation, redirects and frame navigations', () => {
    const { window, contents, fireContents } = recordingWindow();
    const port = appWindowPort(window);
    port.denyWindowOpen();
    const openHandler = contents.setWindowOpenHandler.mock.calls[0]?.[0] as Listener;
    expect(openHandler({ url: 'b4m-app://app-one/x' })).toEqual({ action: 'deny' });

    port.guardNavigation(url => url.startsWith('b4m-app://app-one/'));
    for (const event of ['will-navigate', 'will-redirect', 'will-frame-navigate']) {
      const away = preventable({ url: 'https://example.com/' });
      const home = preventable({ url: 'b4m-app://app-one/next.html' });
      fireContents(event, away);
      fireContents(event, home);
      expect(away.preventDefault, event).toHaveBeenCalled();
      expect(home.preventDefault, event).not.toHaveBeenCalled();
    }
  });

  it('keeps the title it was given, whatever the page sets', () => {
    const { window, fake, fireWindow } = recordingWindow();
    appWindowPort(window).lockTitle('Notes - Bike4Mind app');
    expect(fake.setTitle).toHaveBeenCalledWith('Notes - Bike4Mind app');
    const update = preventable();
    fireWindow('page-title-updated', update, 'Sign in to your bank');
    expect(update.preventDefault).toHaveBeenCalled();
  });

  it('reports an aborted load as superseded with the committed URL, and rethrows other failures', async () => {
    const { window, fake } = recordingWindow();
    const port = appWindowPort(window);
    expect(await port.loadURL('b4m-app://app-one/index.html')).toEqual({ status: 'loaded' });

    fake.loadURL.mockRejectedValueOnce(
      Object.assign(new Error('ERR_ABORTED (-3)'), { code: 'ERR_ABORTED', errno: -3 })
    );
    expect(await port.loadURL('b4m-app://app-one/index.html')).toEqual({
      status: 'superseded',
      currentUrl: 'b4m-app://app-one/app.html',
    });

    fake.loadURL.mockRejectedValueOnce(Object.assign(new Error('ERR_FAILED (-2)'), { code: 'ERR_FAILED', errno: -2 }));
    await expect(port.loadURL('b4m-app://app-one/index.html')).rejects.toThrow('ERR_FAILED');
  });

  it('destroys rather than closes, once', () => {
    const { window, fake } = recordingWindow();
    const port = appWindowPort(window);
    port.destroy();
    fake.isDestroyed.mockReturnValue(true);
    port.destroy();
    expect(fake.destroy).toHaveBeenCalledTimes(1);
  });
});
