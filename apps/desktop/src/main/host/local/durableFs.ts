import { open, rename } from 'node:fs/promises';

/**
 * The flushes that make an install survive a power cut: a rename is only durable once the
 * directory holding it is flushed, and a file renamed into place is only whole once its own data
 * was flushed before the rename. Every install and pointer write goes through one of these, so a
 * test can record their order (LocalInstaller.test.ts).
 */
export type DurableFs = {
  syncFile(path: string): Promise<void>;
  syncDirectory(path: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
};

/**
 * Errors a directory fsync gives on a file system that cannot flush a directory (some network
 * and FUSE mounts): the rename is then as durable as that file system allows, so it is not an
 * install failure. Anything else (EIO above all) is.
 */
const DIRECTORY_SYNC_UNSUPPORTED: ReadonlySet<string> = new Set(['EINVAL', 'ENOTSUP', 'EOPNOTSUPP']);

const errorCode = (error: unknown): string | undefined => (error as NodeJS.ErrnoException | null)?.code;

async function syncPath(path: string): Promise<void> {
  const handle = await open(path, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * Node's fs. Windows cannot open a directory to flush it, and the local daemon does not run there
 * (LOCAL_DAEMON_PLATFORMS), so a directory flush there is skipped by platform, never by error.
 */
export function nodeDurableFs(
  platform: NodeJS.Platform = process.platform,
  log: (message: string) => void = () => undefined
): DurableFs {
  return {
    syncFile: syncPath,
    syncDirectory: async path => {
      if (platform === 'win32') return;
      try {
        await syncPath(path);
      } catch (error) {
        const code = errorCode(error);
        if (code === undefined || !DIRECTORY_SYNC_UNSUPPORTED.has(code)) throw error;
        log(`HOST local: ${path} is on a file system that cannot flush a directory (${code})`);
      }
    },
    rename,
  };
}
