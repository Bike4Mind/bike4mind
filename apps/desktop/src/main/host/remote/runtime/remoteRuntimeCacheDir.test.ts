import { describe, expect, it } from 'vitest';
import { defaultRemoteRuntimeCacheDir } from './remoteRuntimeCacheDir';

const dir = (platform: NodeJS.Platform, homeDir: string, env: Record<string, string | undefined> = {}) =>
  defaultRemoteRuntimeCacheDir({ platform, homeDir, env }).replaceAll('\\', '/');

describe('defaultRemoteRuntimeCacheDir', () => {
  it('uses the OS cache folder, never the host program folder', () => {
    expect(dir('darwin', '/Users/x')).toBe('/Users/x/Library/Caches/bike4mind-desktop/remote-runtime');
    expect(dir('linux', '/home/x')).toBe('/home/x/.cache/bike4mind-desktop/remote-runtime');
    expect(dir('win32', '/home/x')).toBe('/home/x/AppData/Local/bike4mind-desktop/remote-runtime');
  });

  it('honours an absolute XDG_CACHE_HOME or LOCALAPPDATA and ignores a relative one', () => {
    expect(dir('linux', '/home/x', { XDG_CACHE_HOME: '/var/cache/x' })).toBe(
      '/var/cache/x/bike4mind-desktop/remote-runtime'
    );
    expect(dir('linux', '/home/x', { XDG_CACHE_HOME: 'relative' })).toBe(
      '/home/x/.cache/bike4mind-desktop/remote-runtime'
    );
    expect(dir('win32', '/home/x', { LOCALAPPDATA: '/d/Local' })).toBe('/d/Local/bike4mind-desktop/remote-runtime');
  });
});
