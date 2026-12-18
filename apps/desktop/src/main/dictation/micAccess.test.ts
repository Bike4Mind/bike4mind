import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => ({
  status: vi.fn(),
  ask: vi.fn(),
  openExternal: vi.fn(),
}));
vi.mock('electron', () => ({
  systemPreferences: { getMediaAccessStatus: harness.status, askForMediaAccess: harness.ask },
  shell: { openExternal: harness.openExternal },
}));

import { openMicSettings, requestMicAccess } from './micAccess';

const realPlatform = process.platform;
function platform(value: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value });
}

beforeEach(() => vi.resetAllMocks());
afterEach(() => platform(realPlatform));

describe('requestMicAccess', () => {
  it('asks on macOS only when the user has not been asked yet', async () => {
    platform('darwin');
    harness.status.mockReturnValueOnce('granted');
    expect(await requestMicAccess()).toBe('granted');
    expect(harness.ask).not.toHaveBeenCalled();

    harness.status.mockReturnValueOnce('not-determined');
    harness.ask.mockResolvedValueOnce(true);
    expect(await requestMicAccess()).toBe('granted');

    harness.status.mockReturnValueOnce('not-determined');
    harness.ask.mockResolvedValueOnce(false);
    expect(await requestMicAccess()).toBe('denied');
  });

  it('does not prompt again after the user refused or the device is restricted', async () => {
    platform('darwin');
    for (const status of ['denied', 'restricted']) {
      harness.status.mockReturnValueOnce(status);
      expect(await requestMicAccess()).toBe('denied');
    }
    expect(harness.ask).not.toHaveBeenCalled();
  });

  it('reports only a switch the user turned off on Windows, and never gates Linux', async () => {
    platform('win32');
    harness.status.mockReturnValueOnce('denied');
    expect(await requestMicAccess()).toBe('denied');
    harness.status.mockReturnValueOnce('granted');
    expect(await requestMicAccess()).toBe('granted');
    platform('linux');
    expect(await requestMicAccess()).toBe('granted');
  });

  it('answers denied rather than throwing when the OS call fails', async () => {
    platform('darwin');
    harness.status.mockImplementationOnce(() => {
      throw new Error('boom');
    });
    expect(await requestMicAccess()).toBe('denied');
  });
});

describe('openMicSettings', () => {
  it('opens the microphone page of each OS and is a no-op elsewhere', async () => {
    platform('darwin');
    await openMicSettings();
    expect(harness.openExternal).toHaveBeenLastCalledWith(
      'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone'
    );
    platform('win32');
    await openMicSettings();
    expect(harness.openExternal).toHaveBeenLastCalledWith('ms-settings:privacy-microphone');
    harness.openExternal.mockClear();
    platform('linux');
    await openMicSettings();
    expect(harness.openExternal).not.toHaveBeenCalled();
  });

  it('swallows a failure to open', async () => {
    platform('darwin');
    harness.openExternal.mockRejectedValueOnce(new Error('no handler'));
    await expect(openMicSettings()).resolves.toBeUndefined();
  });
});
