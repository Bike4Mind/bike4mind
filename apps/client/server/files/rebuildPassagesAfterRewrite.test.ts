import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ reset: vi.fn(), send: vi.fn() }));

vi.mock('@bike4mind/database/models/content/FabFileModel', () => ({
  fabFileRepository: { resetChunkStateByIds: h.reset },
}));
vi.mock('@bike4mind/server-utils/utils/dlqRegistry', () => ({ getSourceQueueUrl: (name: string) => `url:${name}` }));
vi.mock('@bike4mind/server-utils/utils/sqs', () => ({ sendToQueue: h.send }));

import { rebuildPassagesAfterRewrite } from './rebuildPassagesAfterRewrite';

const logger = { error: vi.fn() };
const run = () => rebuildPassagesAfterRewrite({ id: 'f1', userId: 'owner' }, logger);

describe('rebuildPassagesAfterRewrite', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.reset.mockResolvedValue(['f1']);
    h.send.mockResolvedValue('m1');
  });

  it('resets over a running worker, then queues one rebuild as the file owner', async () => {
    await run();

    expect(h.reset).toHaveBeenCalledExactlyOnceWith(['f1'], { supersedeRunning: true });
    expect(h.send).toHaveBeenCalledExactlyOnceWith('url:fabFileChunkQueue', { fabFileId: 'f1', userId: 'owner' });
  });

  it('queues nothing when the file has no passages to rebuild', async () => {
    h.reset.mockResolvedValue([]);

    await run();

    expect(h.send).not.toHaveBeenCalled();
  });

  it.each([
    ['reset', h.reset],
    ['queue send', h.send],
  ])('logs a failed %s without throwing, since the edit is already saved', async (_name, step) => {
    step.mockRejectedValue(new Error('down'));

    await expect(run()).resolves.toBeUndefined();
    expect(logger.error).toHaveBeenCalledOnce();
  });
});
