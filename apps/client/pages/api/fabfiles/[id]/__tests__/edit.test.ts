import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@bike4mind/server-utils/utils/untrustedCompletionQuota', () => ({
  admitRequestCompletion: vi.fn().mockResolvedValue({ release: async () => {} }),
}));
import type { Request, Response } from 'express';
import { NotFoundError, StorageLimitError } from '@bike4mind/common';

const h = vi.hoisted(() => ({
  file: undefined as Record<string, unknown> | undefined,
  upload: vi.fn(),
  getSignedUrl: vi.fn(),
  deleteObject: vi.fn(),
  assertRewriteFits: vi.fn(),
  commitContentRewrite: vi.fn(),
  markStale: vi.fn(),
  queueRebuild: vi.fn(),
  applyEditedText: vi.fn(),
  extractEditableText: vi.fn(),
  edited: 'edited',
}));

vi.mock('@server/middlewares/baseApi', () => {
  const chain = { use: () => chain, post: (fn: unknown) => fn };
  return { baseApi: () => chain };
});
vi.mock('@server/middlewares/asyncHandler', () => ({ asyncHandler: (fn: unknown) => fn }));
vi.mock('@bike4mind/server-utils/utils/objectId', () => ({ isValidObjectId: () => true }));
vi.mock('@bike4mind/server-utils/utils/storage/index', () => ({
  getFilesStorage: () => ({ upload: h.upload, getSignedUrl: h.getSignedUrl, delete: h.deleteObject }),
}));
vi.mock('@server/files/rebuildPassagesAfterRewrite', () => ({
  commitAndMarkPassagesStale: async (id: string, commit: () => Promise<boolean>) => {
    const committed = await commit();
    return { committed, stale: committed && (await h.markStale(id)) };
  },
  queuePassageRebuild: h.queueRebuild,
}));
vi.mock('@bike4mind/database', () => ({
  organizationRepository: {},
  FabFile: { findById: () => ({ where: () => h.file }) },
  withTransaction: (fn: () => unknown) => fn(),
  apiKeyRepository: {},
  adminSettingsRepository: {},
  fabFileRepository: {},
  userRepository: {},
}));
vi.mock('@bike4mind/services', () => ({
  apiKeyService: { getEffectiveLLMApiKeys: vi.fn(async () => ({})) },
  fabFilesService: { assertRewriteFits: h.assertRewriteFits, commitContentRewrite: h.commitContentRewrite },
}));
vi.mock('@bike4mind/llm-adapters', () => ({
  getAvailableModels: vi.fn(async () => [{ id: 'm', backend: 'test' }]),
  getLlmByModel: () => ({
    complete: async (_id: string, _messages: unknown, _options: unknown, cb: (chunks: string[]) => Promise<void>) =>
      cb([h.edited]),
  }),
}));
vi.mock('@bike4mind/server-utils/services/operationsModelService', () => ({ OperationsModelService: {} }));
vi.mock('@bike4mind/server-utils/billing/meterPlatformCompletion', async () => ({
  ...(await import('@bike4mind/services/billing/completionMeter')),
  createModelAdmission: async () => ({ admits: async () => true, assert: async () => {} }),
  resolveShadowSubstitute: async () => undefined,
  completionRequestCeilingUsd: () => 0,
  reserveCompletionCredits: async () => ({ reservedCredits: 0, refund: async () => {} }),
  latchUsage: () => {},
  completionUsd: () => 0,
  settleCompletion: async () => {},
}));
vi.mock('@bike4mind/utils', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/utils')>()),
  applyEditedText: h.applyEditedText,
  extractEditableText: h.extractEditableText,
}));

const handler = (await import('../edit')).default as unknown as (req: Request, res: Response) => Promise<unknown>;

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const user = { id: 'u1' };
const makeFile = (mimeType: string) => ({
  _id: 'ff1',
  id: 'ff1',
  userId: 'u1',
  fileName: 'doc',
  filePath: 'files/u1/doc',
  fileSize: 10,
  mimeType,
  moderationStatus: 'clean',
  versions: [],
});
const call = () =>
  handler(
    {
      query: { id: 'ff1' },
      user,
      body: { instruction: 'edit it', applyImmediately: true, model: 'm' },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as unknown as Request,
    { json: vi.fn() } as unknown as Response
  );
const QUOTA = 'File size exceeds storage limit';
const quotaError = () =>
  new StorageLimitError(QUOTA, {
    errorCode: 'storage_limit_exceeded',
    used_bytes: 900,
    limit_bytes: 1000,
    requested_bytes: 200,
    owner: 'user',
  });

describe('POST /api/fabfiles/[id]/edit (applyImmediately) storage accounting', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h.assertRewriteFits.mockResolvedValue(undefined);
    h.commitContentRewrite.mockResolvedValue(true);
    h.markStale.mockResolvedValue(true);
    h.getSignedUrl.mockResolvedValue('https://s3/signed');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, text: async () => 'old', arrayBuffer: async () => new ArrayBuffer(4) }))
    );
  });

  describe('text branch', () => {
    beforeEach(() => {
      h.file = makeFile('text/plain');
      h.edited = 'a much longer body';
    });

    it('marks the stored passages stale and queues one rebuild', async () => {
      await call();

      expect(h.queueRebuild).toHaveBeenCalledExactlyOnceWith({ id: 'ff1', userId: 'u1' }, expect.anything());
      expect(h.markStale).toHaveBeenCalledExactlyOnceWith('ff1');
    });

    it('queues nothing for a file without passages', async () => {
      h.markStale.mockResolvedValue(false);

      await call();

      expect(h.queueRebuild).not.toHaveBeenCalled();
    });

    it('fails the edit and queues nothing when the passages cannot be marked stale', async () => {
      h.markStale.mockRejectedValue(new Error('db down'));

      await expect(call()).rejects.toThrow('db down');
      expect(h.queueRebuild).not.toHaveBeenCalled();
    });

    it('charges the rewrite through the helper with the new byte size', async () => {
      await call();

      expect(h.assertRewriteFits).toHaveBeenCalledWith(h.file, 18, expect.anything(), user);
      expect(h.commitContentRewrite).toHaveBeenCalledWith(
        expect.objectContaining({ fabFileId: 'ff1', newSize: 18 }),
        expect.anything()
      );
    });

    it('refuses growth past the quota with the standard message before uploading', async () => {
      h.assertRewriteFits.mockRejectedValue(quotaError());

      // Rethrown as-is so the client still gets the used/limit numbers.
      await expect(call()).rejects.toMatchObject({ message: QUOTA, info: { used_bytes: 900 } });
      expect(h.queueRebuild).not.toHaveBeenCalled();
      expect(h.upload).not.toHaveBeenCalled();
      expect(h.commitContentRewrite).not.toHaveBeenCalled();
    });

    it('uploads to a new key and repoints the row in the commit that marks it stale', async () => {
      await call();

      const [content, key] = h.upload.mock.calls[0];
      expect(content).toBe('a much longer body');
      expect(key).toMatch(/^files\/u1\/ff1\/v1_.+_doc$/);
      const [args] = h.commitContentRewrite.mock.calls[0];
      expect(args).toMatchObject({ filter: { filePath: 'files/u1/doc' }, set: { filePath: key } });
    });

    it('leaves the live object alone when the reset fails after the upload', async () => {
      h.markStale.mockRejectedValue(new Error('db down'));

      await expect(call()).rejects.toThrow('db down');

      expect(h.upload.mock.calls.map(([content]) => content)).toContain('a much longer body');
      expect(h.upload.mock.calls.map(([, key]) => key)).not.toContain('files/u1/doc');
      expect(h.deleteObject).not.toHaveBeenCalled();
      expect(h.queueRebuild).not.toHaveBeenCalled();
    });

    it('deletes the replaced object only once the commit is done', async () => {
      h.markStale.mockImplementation(async () => {
        expect(h.deleteObject).not.toHaveBeenCalled();
        return true;
      });

      await call();

      expect(h.deleteObject).toHaveBeenCalledExactlyOnceWith('files/u1/doc');
    });

    it('keeps the replaced object when the version history still lists it', async () => {
      h.file = { ...h.file, versions: [{ version: 1, filePath: 'files/u1/doc' }] };

      await call();

      expect(h.queueRebuild).toHaveBeenCalledOnce();
      expect(h.deleteObject).not.toHaveBeenCalled();
    });

    it('still succeeds when the replaced object cannot be deleted', async () => {
      h.deleteObject.mockRejectedValueOnce(new Error('S3 down'));

      await call();

      expect(h.deleteObject).toHaveBeenCalledOnce();
      expect(h.queueRebuild).toHaveBeenCalledOnce();
    });

    it('reports a lost race and deletes nothing', async () => {
      h.commitContentRewrite.mockResolvedValue(false);

      await expect(call()).rejects.toThrow('modified by another edit');
      expect(h.deleteObject).not.toHaveBeenCalled();
      expect(h.queueRebuild).not.toHaveBeenCalled();
    });

    it('leaves the stored passages alone when the upload fails', async () => {
      h.upload.mockRejectedValueOnce(new Error('S3 down'));

      await expect(call()).rejects.toThrow('S3 down');
      expect(h.queueRebuild).not.toHaveBeenCalled();
    });

    it('propagates a missing owner as a 404 rather than rewrapping it as a 400', async () => {
      h.assertRewriteFits.mockRejectedValue(new NotFoundError('File owner not found'));

      await expect(call()).rejects.toMatchObject({ statusCode: 404 });
      expect(h.upload).not.toHaveBeenCalled();
    });
  });

  describe('Office branch', () => {
    beforeEach(() => {
      h.file = makeFile(DOCX);
      h.edited = '[1] edited';
      h.extractEditableText.mockResolvedValue('[1] old');
      h.applyEditedText.mockResolvedValue(Buffer.alloc(30));
    });

    it('marks the stored passages stale and queues one rebuild', async () => {
      await call();

      expect(h.queueRebuild).toHaveBeenCalledExactlyOnceWith({ id: 'ff1', userId: 'u1' }, expect.anything());
      expect(h.markStale).toHaveBeenCalledExactlyOnceWith('ff1');
    });

    it('queues nothing for a file without passages', async () => {
      h.markStale.mockResolvedValue(false);

      await call();

      expect(h.queueRebuild).not.toHaveBeenCalled();
    });

    it('fails the edit and queues nothing when the passages cannot be marked stale', async () => {
      h.markStale.mockRejectedValue(new Error('db down'));

      await expect(call()).rejects.toThrow('db down');
      expect(h.queueRebuild).not.toHaveBeenCalled();
    });

    it('repoints and charges in one helper call, guarded on the edited filePath', async () => {
      await call();

      expect(h.assertRewriteFits).toHaveBeenCalledWith(h.file, 30, expect.anything(), user);
      const [args] = h.commitContentRewrite.mock.calls[0];
      expect(args).toMatchObject({ fabFileId: 'ff1', newSize: 30, filter: { filePath: 'files/u1/doc' } });
      expect(args.set.filePath).toEqual(h.upload.mock.calls[0][1]);
      expect(args.set).not.toHaveProperty('fileUrl');
      expect(args.set).not.toHaveProperty('fileUrlExpireAt');
    });

    it('refuses growth past the quota before uploading the new version', async () => {
      h.assertRewriteFits.mockRejectedValue(new Error(QUOTA));

      await expect(call()).rejects.toThrow(QUOTA);
      expect(h.upload).not.toHaveBeenCalled();
    });

    it('reports a lost repoint race (the helper charged nothing)', async () => {
      h.commitContentRewrite.mockResolvedValue(false);

      await expect(call()).rejects.toThrow('modified by another edit');
      expect(h.queueRebuild).not.toHaveBeenCalled();
    });
  });
});
