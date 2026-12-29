import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BadRequestError, NotFoundError } from '@bike4mind/server-utils/utils/errors';

const h = vi.hoisted(() => ({
  baseApi: vi.fn(() => ({ post: (fn: unknown) => fn })),
  resolveReprocessableFabFile: vi.fn(),
  claimVectorizeRetry: vi.fn(),
  restoreVectorizeRetry: vi.fn(),
  consumeFileUploadBudget: vi.fn(),
  sendToQueue: vi.fn(),
}));

vi.mock('@server/middlewares/baseApi', () => ({ baseApi: h.baseApi }));
vi.mock('@server/files/resolveReprocessableFabFile', () => ({
  resolveReprocessableFabFile: h.resolveReprocessableFabFile,
}));
vi.mock('@server/files/fileUploadBudget', () => ({ consumeFileUploadBudget: h.consumeFileUploadBudget }));
vi.mock('@bike4mind/server-utils/utils/sqs', () => ({ sendToQueue: h.sendToQueue }));
vi.mock('@bike4mind/server-utils/utils/dlqRegistry', () => ({ getSourceQueueUrl: () => 'http://sqs/chunk' }));
vi.mock('@bike4mind/database', () => ({
  fabFileRepository: { claimVectorizeRetry: h.claimVectorizeRetry, restoreVectorizeRetry: h.restoreVectorizeRetry },
}));

import handler from '../retry-vectorize';

const file = (over: Record<string, unknown> = {}) => ({
  id: 'f1',
  userId: 'owner-1',
  chunkCount: 4,
  vectorized: false,
  ...over,
});

const run = async () => {
  const json = vi.fn();
  await (handler as unknown as (req: unknown, res: unknown) => Promise<void>)(
    { body: { fabFileId: 'f1' }, user: { id: 'manager-1' } },
    { json }
  );
  return json;
};

describe('retry-vectorize handler', () => {
  beforeEach(() => {
    h.resolveReprocessableFabFile.mockClear();
    h.claimVectorizeRetry.mockClear();
    h.restoreVectorizeRetry.mockClear();
    h.consumeFileUploadBudget.mockClear();
    h.sendToQueue.mockClear();
    h.resolveReprocessableFabFile.mockResolvedValue(file());
    h.claimVectorizeRetry.mockResolvedValue({ vectorizeFailureCause: 'database', vectorizeRepairAttempts: 3 });
    h.sendToQueue.mockResolvedValue('msg-1');
  });

  it('restricts Retry to signed-in sessions', () => {
    expect(h.baseApi).toHaveBeenCalledWith(expect.objectContaining({ auth: 'jwtOnly' }));
  });

  it("queues a free repair under the owner's identity", async () => {
    const json = await run();

    const attemptedAt = h.claimVectorizeRetry.mock.calls[0][1] as Date;
    expect(h.sendToQueue).toHaveBeenCalledWith('http://sqs/chunk', {
      fabFileId: 'f1',
      userId: 'owner-1',
      repair: true,
      enforceSpendWindow: false,
      retryAttemptedAt: attemptedAt.getTime(),
    });
    expect(h.consumeFileUploadBudget).toHaveBeenCalledWith(expect.anything(), 1);
    expect(json).toHaveBeenCalledWith({ messageId: 'msg-1' });
  });

  it('charges only a file that was refused for lack of credits', async () => {
    h.claimVectorizeRetry.mockResolvedValue({ vectorizeFailureCause: 'credits' });

    await run();

    expect(h.sendToQueue).toHaveBeenCalledWith(
      'http://sqs/chunk',
      expect.objectContaining({ repair: false, enforceSpendWindow: false })
    );
  });

  it('retries a file refused for access or a spend limit for free, inside the spend window', async () => {
    h.claimVectorizeRetry.mockResolvedValue({ vectorizeFailureCause: 'access' });

    await run();

    expect(h.sendToQueue).toHaveBeenCalledWith(
      'http://sqs/chunk',
      expect.objectContaining({ repair: true, enforceSpendWindow: true })
    );
  });

  it('refuses a caller with no access without spending budget', async () => {
    h.resolveReprocessableFabFile.mockResolvedValue(null);

    await expect(run()).rejects.toThrow(NotFoundError);
    expect(h.consumeFileUploadBudget).not.toHaveBeenCalled();
  });

  it.each([{ vectorized: true }, { chunkCount: 0 }, { isChunking: true }])('refuses %o', async over => {
    h.resolveReprocessableFabFile.mockResolvedValue(file(over));

    await expect(run()).rejects.toThrow(BadRequestError);
    expect(h.claimVectorizeRetry).not.toHaveBeenCalled();
  });

  it('sends nothing when a retry is already running', async () => {
    h.claimVectorizeRetry.mockResolvedValue(null);

    await expect(run()).rejects.toThrow(BadRequestError);
    expect(h.sendToQueue).not.toHaveBeenCalled();
    expect(h.consumeFileUploadBudget).not.toHaveBeenCalled();
  });

  it('restores the failure state when the hourly budget is spent', async () => {
    h.consumeFileUploadBudget.mockRejectedValueOnce(new Error('limit reached'));

    await expect(run()).rejects.toThrow('limit reached');
    expect(h.sendToQueue).not.toHaveBeenCalled();
    expect(h.restoreVectorizeRetry).toHaveBeenCalledWith(
      'f1',
      h.claimVectorizeRetry.mock.calls[0][1],
      expect.objectContaining({ vectorizeRepairAttempts: 3 })
    );
  });

  it('restores the failure state when the send fails', async () => {
    h.sendToQueue.mockRejectedValue(new Error('sqs down'));

    await expect(run()).rejects.toThrow('sqs down');
    expect(h.restoreVectorizeRetry).toHaveBeenCalledWith(
      'f1',
      h.claimVectorizeRetry.mock.calls[0][1],
      expect.objectContaining({ vectorizeRepairAttempts: 3 })
    );
  });
});
