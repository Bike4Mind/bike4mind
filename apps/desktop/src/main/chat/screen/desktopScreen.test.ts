import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const electron = vi.hoisted(() => ({
  getSources: vi.fn(),
  getMediaAccessStatus: vi.fn(),
  getFocusedWindow: vi.fn(),
  getDisplayMatching: vi.fn(),
  createFromBuffer: vi.fn(),
}));

vi.mock('electron', () => ({
  desktopCapturer: { getSources: electron.getSources },
  systemPreferences: { getMediaAccessStatus: electron.getMediaAccessStatus },
  BrowserWindow: { getFocusedWindow: electron.getFocusedWindow },
  screen: { getDisplayMatching: electron.getDisplayMatching },
  nativeImage: { createFromBuffer: electron.createFromBuffer },
}));

import { desktopScreen } from './desktopScreen';

const capturer = desktopScreen();

function setPlatform(platform: NodeJS.Platform) {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
}

describe('desktopScreen', () => {
  const realPlatform = process.platform;
  const realEnv = { session: process.env.XDG_SESSION_TYPE, display: process.env.WAYLAND_DISPLAY };

  beforeEach(() => {
    electron.getSources.mockReset();
    electron.getMediaAccessStatus.mockReset();
    delete process.env.XDG_SESSION_TYPE;
    delete process.env.WAYLAND_DISPLAY;
  });

  afterEach(() => {
    setPlatform(realPlatform);
    for (const [key, value] of [
      ['XDG_SESSION_TYPE', realEnv.session],
      ['WAYLAND_DISPLAY', realEnv.display],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  describe('access', () => {
    it('maps the macOS Screen Recording status', () => {
      setPlatform('darwin');
      electron.getMediaAccessStatus.mockReturnValue('granted');
      expect(capturer.access()).toBe('granted');
      electron.getMediaAccessStatus.mockReturnValue('not-determined');
      expect(capturer.access()).toBe('not-determined');
    });

    it.each(['denied', 'restricted'])('reports a %s macOS status as denied', status => {
      setPlatform('darwin');
      electron.getMediaAccessStatus.mockReturnValue(status);
      expect(capturer.access()).toBe('denied');
    });

    it('is unsupported under Wayland and granted under X11 or Windows', () => {
      setPlatform('linux');
      process.env.XDG_SESSION_TYPE = 'wayland';
      expect(capturer.access()).toBe('unsupported');
      delete process.env.XDG_SESSION_TYPE;
      process.env.WAYLAND_DISPLAY = 'wayland-0';
      expect(capturer.access()).toBe('unsupported');
      delete process.env.WAYLAND_DISPLAY;
      expect(capturer.access()).toBe('granted');
      setPlatform('win32');
      expect(capturer.access()).toBe('granted');
    });
  });

  describe('list', () => {
    it('asks for no thumbnails and maps ids to kinds', async () => {
      electron.getSources.mockResolvedValue([
        { id: 'screen:1:0', name: 'Entire Screen' },
        { id: 'window:42:0', name: 'Notes' },
      ]);
      await expect(capturer.list()).resolves.toEqual([
        { id: 'screen:1:0', kind: 'screen', name: 'Entire Screen' },
        { id: 'window:42:0', kind: 'window', name: 'Notes' },
      ]);
      expect(electron.getSources).toHaveBeenCalledWith({
        types: ['window', 'screen'],
        thumbnailSize: { width: 0, height: 0 },
      });
    });
  });

  describe('capture', () => {
    const thumbnail = (empty: boolean) => ({ isEmpty: () => empty, toPNG: () => Buffer.from('png') });

    it('asks only for the id type and returns that source as PNG', async () => {
      electron.getSources.mockResolvedValue([
        { id: 'window:1:0', thumbnail: thumbnail(false) },
        { id: 'window:2:0', thumbnail: thumbnail(false) },
      ]);
      await expect(capturer.capture('window:2:0', 1568)).resolves.toEqual(Buffer.from('png'));
      expect(electron.getSources).toHaveBeenCalledWith({
        types: ['window'],
        thumbnailSize: { width: 1568, height: 1568 },
      });

      electron.getSources.mockResolvedValue([{ id: 'screen:1:0', thumbnail: thumbnail(false) }]);
      await capturer.capture('screen:1:0', 1568);
      expect(electron.getSources).toHaveBeenLastCalledWith(expect.objectContaining({ types: ['screen'] }));
    });

    it('returns null for a missing source or an empty thumbnail', async () => {
      electron.getSources.mockResolvedValue([{ id: 'window:1:0', thumbnail: thumbnail(true) }]);
      await expect(capturer.capture('window:1:0', 1568)).resolves.toBeNull();
      await expect(capturer.capture('window:9:0', 1568)).resolves.toBeNull();
    });
  });

  describe('focusedScreenId', () => {
    const sources = [
      { id: 'screen:1:0', display_id: '10' },
      { id: 'screen:2:0', display_id: '20' },
    ];

    it('is the screen the focused window is on', async () => {
      electron.getSources.mockResolvedValue(sources);
      electron.getFocusedWindow.mockReturnValue({ getBounds: () => ({}) });
      electron.getDisplayMatching.mockReturnValue({ id: 20 });
      await expect(capturer.focusedScreenId()).resolves.toBe('screen:2:0');
    });

    it('is the first screen with no focused window, and null with no screen', async () => {
      electron.getSources.mockResolvedValue(sources);
      electron.getFocusedWindow.mockReturnValue(null);
      await expect(capturer.focusedScreenId()).resolves.toBe('screen:1:0');
      electron.getSources.mockResolvedValue([]);
      await expect(capturer.focusedScreenId()).resolves.toBeNull();
    });
  });

  describe('scale', () => {
    it('resizes to the share of the width and re-encodes as PNG', () => {
      const resized = { toPNG: () => Buffer.from('small') };
      const resize = vi.fn(() => resized);
      electron.createFromBuffer.mockReturnValue({ getSize: () => ({ width: 1000, height: 500 }), resize });
      expect(capturer.scale(Buffer.from('big'), 0.75)).toEqual(Buffer.from('small'));
      expect(resize).toHaveBeenCalledWith({ width: 750 });
    });
  });
});
