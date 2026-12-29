import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  findByIdAndUserId: vi.fn(),
  findOne: vi.fn(),
  download: vi.fn(),
  getContent: vi.fn(),
  upload: vi.fn(),
  generatedDownload: vi.fn(),
  findSessionIdsByImage: vi.fn(),
  findQuestById: vi.fn(),
  findAllByIds: vi.fn(),
  saveGeneratedAssetToFiles: vi.fn(),
  recordUsage: vi.fn(),
}));

vi.mock('sst', () => ({ Resource: { websocket: { managementEndpoint: 'https://ws.example.test' } } }));
vi.mock('../utils/storage/index', () => ({
  getFilesStorage: () => ({
    download: mocks.download,
    getContent: mocks.getContent,
    upload: mocks.upload,
    getSignedUrl: vi.fn(),
  }),
  getGeneratedImageStorage: () => ({ download: mocks.generatedDownload }),
}));
vi.mock('../utils/sqs', () => ({ sendToQueue: vi.fn() }));
// These read SST config when loaded; usage events and the group completion fan-out are not under test here.
vi.mock('../analytics/featureUsed', () => ({ recordFeatureUsed: vi.fn() }));
vi.mock('./imageGroupPush', () => ({
  imageGroupPushSubscriber: vi.fn(() => ({ name: 'push', wants: () => false, deliver: async () => {} })),
}));
vi.mock('../utils/pushNotifications', () => ({
  appPathDeepLink: (path: string) => path,
  appRootDeepLink: () => '/',
  publishPushNotification: vi.fn(async () => undefined),
}));
vi.mock('@bike4mind/database', async importOriginal => {
  const actual = await importOriginal<typeof import('@bike4mind/database')>();
  return {
    ...actual,
    usageEventRepository: { record: mocks.recordUsage },
    fabFileRepository: { findByIdAndUserId: mocks.findByIdAndUserId, findOne: mocks.findOne },
    questRepository: { findSessionIdsByImage: mocks.findSessionIdsByImage, findById: mocks.findQuestById },
    sessionRepository: { findAllByIds: mocks.findAllByIds },
  };
});
vi.mock('../utils/saveGeneratedAssetToFiles', () => ({
  saveGeneratedAssetToFiles: (...a: unknown[]) => mocks.saveGeneratedAssetToFiles(...a),
}));

import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import { SceneInputError } from '@bike4mind/services/sceneJobs';
import {
  downloadSceneInputFile,
  loadInputImage,
  loadSceneInputFile,
  saveToFiles,
  recordImageUsage,
  toJobUpdate,
} from './wiring';

const FILE_ID = '64b7f1c2a1b2c3d4e5f60718';
const image = { id: FILE_ID, filePath: 'uploads/a.png', mimeType: 'image/png', moderationStatus: 'clean' };

describe('loadInputImage', () => {
  beforeEach(() => vi.resetAllMocks());

  it('returns the bytes and mime type of the owner image', async () => {
    mocks.findByIdAndUserId.mockResolvedValue(image);
    mocks.download.mockResolvedValue(Buffer.from('png'));
    await expect(loadInputImage('user1', { kind: 'file', id: FILE_ID })).resolves.toEqual({
      bytes: Buffer.from('png'),
      mimeType: 'image/png',
    });
    expect(mocks.findByIdAndUserId).toHaveBeenCalledWith(FILE_ID, 'user1');
  });

  it('returns null for a malformed id without querying', async () => {
    await expect(loadInputImage('user1', { kind: 'file', id: 'not-an-id' })).resolves.toBeNull();
    expect(mocks.findByIdAndUserId).not.toHaveBeenCalled();
  });

  it.each([
    ['another user (not found for the owner scope)', null],
    ['a non-image mime type', { ...image, mimeType: 'application/pdf' }],
    ['a file with no filePath', { ...image, filePath: undefined }],
    ['a moderation-blocked image', { ...image, moderationStatus: 'blocked' }],
    ['a soft-deleted file', { ...image, deletedAt: new Date() }],
  ])('returns null for %s', async (_label, fabFile) => {
    mocks.findByIdAndUserId.mockResolvedValue(fabFile);
    await expect(loadInputImage('user1', { kind: 'file', id: FILE_ID })).resolves.toBeNull();
    expect(mocks.download).not.toHaveBeenCalled();
  });
});

describe('loadInputImage for a generated image', () => {
  const KEY = '86cdc650-43d2-416e-aca6-23ff4fe23081.webp';
  beforeEach(() => vi.resetAllMocks());

  it('returns the bytes of an owned key with the mime type of its extension', async () => {
    mocks.findSessionIdsByImage.mockResolvedValue(['s1']);
    mocks.findAllByIds.mockResolvedValue([{ userId: 'user1' }]);
    mocks.generatedDownload.mockResolvedValue(Buffer.from('webp'));
    await expect(loadInputImage('user1', { kind: 'generated', key: KEY })).resolves.toEqual({
      bytes: Buffer.from('webp'),
      mimeType: 'image/webp',
    });
    expect(mocks.findSessionIdsByImage).toHaveBeenCalledWith(KEY);
    expect(mocks.generatedDownload).toHaveBeenCalledWith(KEY);
    expect(mocks.download).not.toHaveBeenCalled();
  });

  it("returns null for a key in another user's session", async () => {
    mocks.findSessionIdsByImage.mockResolvedValue(['s1']);
    mocks.findAllByIds.mockResolvedValue([{ userId: 'someone-else' }]);
    await expect(loadInputImage('user1', { kind: 'generated', key: KEY })).resolves.toBeNull();
    expect(mocks.generatedDownload).not.toHaveBeenCalled();
  });

  it('returns null for a key no quest references', async () => {
    mocks.findSessionIdsByImage.mockResolvedValue([]);
    await expect(loadInputImage('user1', { kind: 'generated', key: KEY })).resolves.toBeNull();
    expect(mocks.generatedDownload).not.toHaveBeenCalled();
  });

  it.each(['../x.png', `generated/${KEY}`, '86cdc650-43d2-416e-aca6-23ff4fe23081.mp4', 'f1'])(
    'returns null for the malformed key %s without querying',
    async key => {
      await expect(loadInputImage('user1', { kind: 'generated', key })).resolves.toBeNull();
      expect(mocks.findSessionIdsByImage).not.toHaveBeenCalled();
      expect(mocks.generatedDownload).not.toHaveBeenCalled();
    }
  );
});

describe('saveToFiles', () => {
  beforeEach(() => vi.resetAllMocks());

  it('delegates to saveGeneratedAssetToFiles with the job params and returns its result', async () => {
    const params = {
      userId: 'user1',
      bytes: Buffer.from('mp4'),
      contentType: 'video/mp4',
      generation: { generator: 'video' as const, provider: 'veo', modelId: 'm', jobId: 'job1', prompt: 'p' },
      signal: new AbortController().signal,
    };
    const result = { saved: true as const, fileId: 'f1', s3Key: 'generated-video/x.mp4', fileName: 'video-job1.mp4' };
    mocks.saveGeneratedAssetToFiles.mockResolvedValue(result);
    await expect(saveToFiles(params)).resolves.toBe(result);
    expect(mocks.saveGeneratedAssetToFiles).toHaveBeenCalledTimes(1);
    expect(mocks.saveGeneratedAssetToFiles).toHaveBeenCalledWith(params, expect.anything());
  });

  it("links a chat job's clip to its quest's notebook", async () => {
    const params = {
      userId: 'u',
      bytes: Buffer.from('v'),
      contentType: 'video/mp4',
      generation: { generator: 'video' as const, provider: 'veo', jobId: 'j', prompt: 'p' },
      questId: 'q1',
      signal: new AbortController().signal,
    };
    mocks.findQuestById.mockResolvedValue({ id: 'q1', sessionId: 's1' });
    mocks.saveGeneratedAssetToFiles.mockResolvedValue({ saved: false, reason: 'error' });
    await saveToFiles(params);
    expect(mocks.findQuestById).toHaveBeenCalledWith('q1');
    expect(mocks.saveGeneratedAssetToFiles).toHaveBeenCalledWith({ ...params, sessionId: 's1' }, expect.anything());
  });

  it('passes a not-saved result through unchanged', async () => {
    mocks.saveGeneratedAssetToFiles.mockResolvedValue({ saved: false, reason: 'storage_limit' });
    await expect(
      saveToFiles({
        userId: 'u',
        bytes: Buffer.from('v'),
        contentType: 'video/mp4',
        generation: { generator: 'video', provider: 'veo', jobId: 'j', prompt: 'p' },
        signal: new AbortController().signal,
      })
    ).resolves.toEqual({ saved: false, reason: 'storage_limit' });
  });
});

describe('loadSceneInputFile', () => {
  beforeEach(() => vi.resetAllMocks());

  const audio = { ...image, filePath: 'uploads/song.mp3', mimeType: 'audio/mpeg', fileSize: 4096 };

  it('returns the stored key, mime type and size of the owner file without downloading it', async () => {
    mocks.findByIdAndUserId.mockResolvedValue(audio);
    await expect(loadSceneInputFile('user1', FILE_ID)).resolves.toEqual({
      s3Key: 'uploads/song.mp3',
      mimeType: 'audio/mpeg',
      bytes: 4096,
    });
    expect(mocks.findByIdAndUserId).toHaveBeenCalledWith(FILE_ID, 'user1');
    expect(mocks.download).not.toHaveBeenCalled();
  });

  it('returns null for a malformed id without querying', async () => {
    await expect(loadSceneInputFile('user1', 'not-an-id')).resolves.toBeNull();
    expect(mocks.findByIdAndUserId).not.toHaveBeenCalled();
  });

  it.each([
    ['another user (not found for the owner scope)', null],
    ['a file with no filePath', { ...audio, filePath: undefined }],
    ['a file with no mime type', { ...audio, mimeType: undefined }],
    ['a moderation-blocked file', { ...audio, moderationStatus: 'blocked' }],
    ['a moderation-pending file', { ...audio, moderationStatus: 'pending' }],
    ['a file still being scanned', { ...audio, moderationStatus: 'scanning' }],
    ['a file with no moderation status', { ...audio, moderationStatus: undefined }],
    ['a soft-deleted file', { ...audio, deletedAt: new Date() }],
    ['a file with no recorded size', { ...audio, fileSize: undefined }],
    ['a file with a null size', { ...audio, fileSize: null }],
    ['a file with a negative size', { ...audio, fileSize: -1 }],
  ])('returns null for %s', async (_label, fabFile) => {
    mocks.findByIdAndUserId.mockResolvedValue(fabFile);
    await expect(loadSceneInputFile('user1', FILE_ID)).resolves.toBeNull();
  });
});

describe('downloadSceneInputFile', () => {
  beforeEach(() => vi.resetAllMocks());

  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(`${tmpdir()}/scene-download-test-`);
    return () => rm(dir, { recursive: true, force: true });
  });
  const download = (maxBytes: number) =>
    downloadSceneInputFile({
      s3Key: 'uploads/song.mp3',
      destinationPath: `${dir}/audio`,
      maxBytes,
      signal: new AbortController().signal,
    });

  it('writes the stream and reports the bytes written', async () => {
    mocks.getContent.mockResolvedValue(Readable.from([Buffer.alloc(6), Buffer.alloc(4)]));
    await expect(download(10)).resolves.toEqual({ bytes: 10 });
    expect((await readFile(`${dir}/audio`)).byteLength).toBe(10);
  });

  it('rejects with an unsupported_input SceneInputError once the stream passes the budget', async () => {
    mocks.getContent.mockResolvedValue(Readable.from([Buffer.alloc(6), Buffer.alloc(5)]));
    const error = await download(10).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SceneInputError);
    expect(error).toMatchObject({ code: 'unsupported_input' });
  });
});

describe('private image usage projection', () => {
  it('records private observations without exposing them in either public job DTO', async () => {
    const { observeImageProviderUsage } = await import('@bike4mind/common');
    const { toStudioImageJob } = await import('./studioImageJobResponse');
    const imageProviderUsage = observeImageProviderUsage(
      { usage: { input_tokens: 2, output_tokens: 3, total_tokens: 5 } },
      'generate',
      'attempt-1',
      'gpt-image-2'
    );
    const job = {
      id: 'job-1',
      kind: 'image',
      state: 'succeeded',
      requestedBy: 'user-1',
      ownerId: 'user-1',
      ownerType: 'User',
      createdAt: new Date(),
      payload: {
        request: { mode: 'generate', model: 'gpt-image-2', prompt: 'a bicycle' },
        providerId: 'openai',
        imageProviderUsage,
      },
    } as never;
    mocks.recordUsage.mockResolvedValue(null);
    await recordImageUsage({ job, creditsCharged: 40, costUsd: 0.02, status: 'ok' });
    expect(mocks.recordUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        imageProviderUsage,
        inputTokens: 0,
        outputTokens: 0,
        units: 1,
        creditsCharged: 40,
        costUsd: 0.02,
      })
    );
    expect(JSON.stringify(toStudioImageJob(job))).not.toContain('imageProviderUsage');
    expect(JSON.stringify(toJobUpdate(job))).not.toContain('imageProviderUsage');
  });
});
