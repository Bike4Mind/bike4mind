import { beforeEach, describe, expect, it, vi } from 'vitest';

const electron = vi.hoisted(() => ({ fromPartition: vi.fn() }));
vi.mock('electron', () => ({ session: { fromPartition: electron.fromPartition } }));
vi.mock('./cookies/chromeCookieSource', () => ({ listChromeProfiles: vi.fn(async () => []) }));

import { createCookieJar, hardenSession } from './hardenedSession';

function fakeSession() {
  const handlers = {
    permissionRequest: undefined as ((...args: unknown[]) => void) | undefined,
    permissionCheck: undefined as (() => boolean) | undefined,
    download: undefined as ((event: { preventDefault(): void }) => void) | undefined,
  };
  const session = {
    setPermissionRequestHandler: vi.fn((handler: typeof handlers.permissionRequest) => {
      handlers.permissionRequest = handler;
    }),
    setPermissionCheckHandler: vi.fn((handler: typeof handlers.permissionCheck) => {
      handlers.permissionCheck = handler;
    }),
    on: vi.fn((_event: string, handler: typeof handlers.download) => {
      handlers.download = handler;
    }),
    clearStorageData: vi.fn(async () => undefined),
    clearAuthCache: vi.fn(async () => undefined),
    clearCache: vi.fn(async () => undefined),
  };
  return { session, handlers };
}

beforeEach(() => {
  electron.fromPartition.mockReset();
});

describe('hardenSession', () => {
  it('denies every permission request and check, and blocks downloads', () => {
    const { session, handlers } = fakeSession();
    expect(hardenSession(session as never)).toBe(session);

    const callback = vi.fn();
    handlers.permissionRequest?.({}, 'geolocation', callback);
    expect(callback).toHaveBeenCalledWith(false);
    expect(handlers.permissionCheck?.()).toBe(false);

    const event = { preventDefault: vi.fn() };
    expect(session.on).toHaveBeenCalledWith('will-download', expect.any(Function));
    handlers.download?.(event);
    expect(event.preventDefault).toHaveBeenCalled();
  });
});

describe('createCookieJar', () => {
  it('does not open its partition until first use, and opens it once', async () => {
    const { session } = fakeSession();
    electron.fromPartition.mockReturnValue(session);
    const jar = createCookieJar('bob-signed-in');
    await jar.clearOnQuit();
    expect(electron.fromPartition).not.toHaveBeenCalled();

    await jar.clear();
    await jar.clear();
    expect(electron.fromPartition).toHaveBeenCalledTimes(1);
    expect(electron.fromPartition).toHaveBeenCalledWith('bob-signed-in');
    expect(session.setPermissionRequestHandler).toHaveBeenCalledTimes(1);
  });

  it('keeps jars on different partitions in separate sessions', async () => {
    const first = fakeSession();
    const second = fakeSession();
    electron.fromPartition.mockImplementation((partition: string) =>
      partition === 'one' ? first.session : second.session
    );
    await createCookieJar('one').clear();
    expect(first.session.clearStorageData).toHaveBeenCalledTimes(1);
    expect(second.session.clearStorageData).not.toHaveBeenCalled();

    await createCookieJar('two').clear();
    expect(electron.fromPartition.mock.calls).toEqual([['one'], ['two']]);
    expect(second.session.clearStorageData).toHaveBeenCalledTimes(1);
    expect(first.session.clearStorageData).toHaveBeenCalledTimes(1);
  });
});
