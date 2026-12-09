import { describe, expect, it, vi } from 'vitest';
import { APP_SESSION_PROXY, applyAppSessionPolicy, type AppPolicySession } from './appSessionPolicy';
import { appId } from './__tests__/support';

type Listener = (...args: unknown[]) => unknown;

/** A Session that records what the policy installs, so each handler can be called as Chromium would. */
function recordingSession() {
  const listeners = new Map<string, Listener>();
  const handlers: Record<string, Listener | undefined> = {};
  const fake = {
    protocol: { handle: vi.fn() },
    webRequest: { onBeforeRequest: vi.fn((listener: Listener) => (handlers.beforeRequest = listener)) },
    setPermissionRequestHandler: vi.fn((handler: Listener) => (handlers.permissionRequest = handler)),
    setPermissionCheckHandler: vi.fn((handler: Listener) => (handlers.permissionCheck = handler)),
    setDevicePermissionHandler: vi.fn((handler: Listener) => (handlers.devicePermission = handler)),
    setDisplayMediaRequestHandler: vi.fn((handler: Listener) => (handlers.displayMedia = handler)),
    setProxy: vi.fn(async () => undefined),
    on: vi.fn((event: string, listener: Listener) => listeners.set(event, listener)),
  };
  // The fake implements only what the policy calls; Session's overloaded event typing is not
  // reproducible on a plain object.
  return { session: fake as unknown as AppPolicySession, fake, listeners, handlers };
}

const preventable = () => ({ preventDefault: vi.fn() });

describe('applyAppSessionPolicy', () => {
  it("serves the session's own scheme with the app's handler", async () => {
    const { session, fake } = recordingSession();
    const handler = async () => new Response('');
    await applyAppSessionPolicy(session, appId('app-one'), handler);
    expect(fake.protocol.handle).toHaveBeenCalledWith('b4m-app', handler);
  });

  it('denies every permission request, check, device and screen capture', async () => {
    const { session, handlers } = recordingSession();
    await applyAppSessionPolicy(session, appId('app-one'), async () => new Response(''));

    const permission = vi.fn();
    handlers.permissionRequest?.({}, 'notifications', permission);
    expect(permission).toHaveBeenCalledWith(false);
    expect(handlers.permissionCheck?.({}, 'media')).toBe(false);
    expect(handlers.devicePermission?.({ deviceType: 'usb' })).toBe(false);
    const capture = vi.fn();
    handlers.displayMedia?.({}, capture);
    expect(capture).toHaveBeenCalledWith({});
  });

  it('answers every device picker with no device, and cancels every download', async () => {
    const { session, listeners } = recordingSession();
    await applyAppSessionPolicy(session, appId('app-one'), async () => new Response(''));

    for (const [event, args, expected] of [
      ['select-hid-device', [{}], []],
      ['select-usb-device', [{}], []],
      ['select-serial-port', [[], {}], ['']],
    ] as const) {
      const domEvent = preventable();
      const callback = vi.fn();
      listeners.get(event)?.(domEvent, ...args, callback);
      expect(domEvent.preventDefault, event).toHaveBeenCalled();
      expect(callback, event).toHaveBeenCalledWith(...expected);
    }
    const download = preventable();
    listeners.get('will-download')?.(download, {}, {});
    expect(download.preventDefault).toHaveBeenCalled();
  });

  it('cancels every request outside the app origin, before it leaves the session', async () => {
    const { session, handlers } = recordingSession();
    await applyAppSessionPolicy(session, appId('app-one'), async () => new Response(''));

    const decide = (url: string) => {
      const callback = vi.fn();
      handlers.beforeRequest?.({ url }, callback);
      return callback.mock.calls[0]?.[0];
    };
    expect(decide('b4m-app://app-one/index.html')).toEqual({ cancel: false });
    expect(decide('data:text/plain,hi')).toEqual({ cancel: false });
    expect(decide('b4m-app://app-two/index.html')).toEqual({ cancel: true });
    expect(decide('https://example.com/')).toEqual({ cancel: true });
    expect(decide('ws://127.0.0.1:8080/')).toEqual({ cancel: true });
  });

  it('sends anything else to the closed proxy, loopback included, and waits for it', async () => {
    const { session, fake } = recordingSession();
    let proxySet = () => {};
    fake.setProxy.mockImplementation(() => new Promise<undefined>(resolve => (proxySet = () => resolve(undefined))));
    let applied = false;
    const applying = applyAppSessionPolicy(session, appId('app-one'), async () => new Response('')).then(
      () => (applied = true)
    );
    await Promise.resolve();
    expect(applied).toBe(false);
    proxySet();
    await applying;

    expect(fake.setProxy).toHaveBeenCalledWith(APP_SESSION_PROXY);
    expect(APP_SESSION_PROXY.proxyBypassRules).toBe('<-loopback>');
    expect(APP_SESSION_PROXY.proxyRules).toMatch(/^socks5:\/\/127\.0\.0\.1:\d+$/);
  });
});
