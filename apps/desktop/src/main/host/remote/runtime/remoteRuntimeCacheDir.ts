import { isAbsolute, join } from 'node:path';

export type CacheDirInputs = {
  platform: NodeJS.Platform;
  homeDir: string;
  env: Readonly<Record<string, string | undefined>>;
};

/**
 * Where downloaded remote runtimes live: the OS's local cache folder, not userData, which is
 * Roaming on Windows and would sync tens of megabytes per machine. Same convention as the model
 * import folder (src/main/models/index.ts). This is Desktop's own folder, not the host program's
 * `~/.b4m/host`.
 */
export function defaultRemoteRuntimeCacheDir({ platform, homeDir, env }: CacheDirInputs): string {
  const absolute = (value: string | undefined) => (value && isAbsolute(value) ? value : undefined);
  const cacheRoot =
    platform === 'win32'
      ? (absolute(env.LOCALAPPDATA) ?? join(homeDir, 'AppData', 'Local'))
      : platform === 'darwin'
        ? join(homeDir, 'Library', 'Caches')
        : (absolute(env.XDG_CACHE_HOME) ?? join(homeDir, '.cache'));
  return join(cacheRoot, 'bike4mind-desktop', 'remote-runtime');
}
