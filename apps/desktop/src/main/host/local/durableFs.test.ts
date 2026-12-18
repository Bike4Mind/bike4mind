import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const failWith = vi.hoisted(() => ({ code: null as string | null }));
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      if (failWith.code === null) return handle;
      const code = failWith.code;
      return Object.assign(Object.create(handle) as typeof handle, {
        sync: async () => {
          throw Object.assign(new Error(`sync failed: ${code}`), { code });
        },
        close: () => handle.close(),
      });
    },
  };
});

const { nodeDurableFs } = await import('./durableFs');

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'b4m-durable-'));
  failWith.code = null;
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

describe('nodeDurableFs', () => {
  it('flushes a directory where the file system can', async () => {
    await expect(nodeDurableFs('darwin').syncDirectory(directory)).resolves.toBeUndefined();
  });

  it.each(['EINVAL', 'ENOTSUP', 'EOPNOTSUPP'])(
    'logs, and does not fail, a file system that cannot flush a directory (%s)',
    async code => {
      failWith.code = code;
      const log = vi.fn();
      await expect(nodeDurableFs('linux', log).syncDirectory(directory)).resolves.toBeUndefined();
      expect(log).toHaveBeenCalledWith(expect.stringContaining(code));
    }
  );

  it('fails on any other error, a file flush included', async () => {
    failWith.code = 'EIO';
    await expect(nodeDurableFs('linux').syncDirectory(directory)).rejects.toMatchObject({ code: 'EIO' });
    failWith.code = 'EINVAL';
    await expect(nodeDurableFs('linux').syncFile(directory)).rejects.toMatchObject({ code: 'EINVAL' });
  });

  it('skips a directory flush only on Windows, by platform', async () => {
    failWith.code = 'EIO';
    await expect(nodeDurableFs('win32').syncDirectory(directory)).resolves.toBeUndefined();
  });
});
