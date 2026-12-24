import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ txnOpen: false, reset: vi.fn(), send: vi.fn() }));

vi.mock('@bike4mind/database/models/content/FabFileModel', () => ({
  fabFileRepository: { resetChunkStateByIds: h.reset },
}));
vi.mock('@bike4mind/db-core', () => ({
  withTransaction: async (fn: () => unknown) => {
    h.txnOpen = true;
    try {
      return await fn();
    } finally {
      h.txnOpen = false;
    }
  },
}));
vi.mock('@bike4mind/server-utils/utils/dlqRegistry', () => ({ getSourceQueueUrl: (name: string) => `url:${name}` }));
vi.mock('@bike4mind/server-utils/utils/sqs', () => ({ sendToQueue: h.send }));

import { commitAndMarkPassagesStale, queuePassageRebuild } from './rebuildPassagesAfterRewrite';

beforeEach(() => {
  vi.clearAllMocks();
  h.reset.mockResolvedValue(['f1']);
  h.send.mockResolvedValue('m1');
});

describe('commitAndMarkPassagesStale', () => {
  it('commits the content and marks the passages stale in one transaction', async () => {
    const open: boolean[] = [];
    h.reset.mockImplementation(async () => {
      open.push(h.txnOpen);
      return ['f1'];
    });
    const commit = async () => {
      open.push(h.txnOpen);
      return true;
    };

    expect(await commitAndMarkPassagesStale('f1', commit)).toEqual({ committed: true, stale: true });
    expect(open).toEqual([true, true]);
    expect(h.reset).toHaveBeenCalledExactlyOnceWith(['f1'], { supersedeRunning: true });
  });

  it('fails the whole edit when the passages cannot be marked stale', async () => {
    h.reset.mockRejectedValue(new Error('db down'));

    await expect(commitAndMarkPassagesStale('f1', async () => true)).rejects.toThrow('db down');
  });

  it('marks nothing when the commit lost its claim', async () => {
    expect(await commitAndMarkPassagesStale('f1', async () => false)).toEqual({ committed: false, stale: false });
    expect(h.reset).not.toHaveBeenCalled();
  });

  it('reports nothing to rebuild for a file without passages', async () => {
    h.reset.mockResolvedValue([]);

    expect(await commitAndMarkPassagesStale('f1', async () => true)).toEqual({ committed: true, stale: false });
  });
});

describe('queuePassageRebuild', () => {
  const logger = { error: vi.fn() };

  it('queues one rebuild as the file owner', async () => {
    await queuePassageRebuild({ id: 'f1', userId: 'owner' }, logger);

    expect(h.send).toHaveBeenCalledExactlyOnceWith('url:fabFileChunkQueue', { fabFileId: 'f1', userId: 'owner' });
  });

  it('logs a failed send without throwing, since the edit is already saved', async () => {
    h.send.mockRejectedValue(new Error('down'));

    await expect(queuePassageRebuild({ id: 'f1', userId: 'owner' }, logger)).resolves.toBeUndefined();
    expect(logger.error).toHaveBeenCalledOnce();
  });
});
