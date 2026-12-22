import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { localProductionContext } from './localContext';
import { markSceneKeyFrame } from './sceneMark';
import { tinyPng } from './tinyPng.testUtil';
import { isSceneKeyFrame } from './sceneStyle';

const media = vi.hoisted(() => ({
  getFile: vi.fn(),
  fetchGenerated: vi.fn(async (): Promise<{ bytes: Buffer }> => ({ bytes: Buffer.from('png') })),
}));

vi.mock('../../media/MediaApiClient', () => ({
  MediaApiClient: vi.fn(function MediaApiClient() {
    return media;
  }),
}));

const file = (fileName: string) => ({
  id: 'f1',
  file_name: fileName,
  mime_type: 'image/png',
  file_size: 3,
  moderation_status: 'clean',
  download_url: 'https://cdn.example.test/f1',
  download_url_expires_at: null,
  created_at: '2026-01-01T00:00:00.000Z',
});

let workDir: string;

beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'local-context-'));
});

afterEach(async () => {
  await rm(workDir, { recursive: true, force: true });
});

describe('localProductionContext.keyFrame', () => {
  const context = () => localProductionContext({} as never, {} as never, []);

  it('knows a scene key frame by its bytes, under any file name, so the clip step renders the scene', async () => {
    const marked = markSceneKeyFrame(tinyPng());
    media.getFile.mockResolvedValue(file('local_abc.png'));
    media.fetchGenerated.mockResolvedValueOnce({ bytes: marked });
    const { path = '' } = await context().keyFrame('f-1', workDir);
    expect(basename(path)).toBe('scene-keyframe-input-f1.png');
    expect(isSceneKeyFrame(path)).toBe(true);
    expect((await readFile(path)).equals(marked)).toBe(true);
  });

  it('names any other key frame as an outside image', async () => {
    media.getFile.mockResolvedValue(file('upload.png'));
    media.fetchGenerated.mockResolvedValueOnce({ bytes: tinyPng() });
    const { path = '' } = await context().keyFrame('f1', workDir);
    expect(basename(path)).toBe('input-f1.png');
    expect(isSceneKeyFrame(path)).toBe(false);
  });

  it('does not download a scene key frame, even while its scan is pending', async () => {
    media.getFile.mockReset();
    media.fetchGenerated.mockClear();
    media.getFile.mockResolvedValue({
      ...file('scene-keyframe-shot-1.png'),
      moderation_status: 'pending',
      download_url: null,
    });
    expect(await context().keyFrame('f1', workDir)).toEqual({});
    expect(media.getFile).toHaveBeenCalledTimes(1);
    expect(media.fetchGenerated).not.toHaveBeenCalled();
  });

  it('falls back to the scene with a note when an outside image stays not downloadable', async () => {
    vi.useFakeTimers();
    try {
      media.fetchGenerated.mockClear();
      media.getFile.mockResolvedValue({ ...file('upload.png'), moderation_status: 'pending', download_url: null });
      const pending = context().keyFrame('f1', workDir);
      await vi.advanceTimersByTimeAsync(61_000);
      const result = await pending;
      expect(result.path).toBeUndefined();
      expect(result.note).toMatch(/not downloadable yet.*rendered from the shot's words/);
      expect(media.fetchGenerated).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('still refuses a blocked key frame', async () => {
    media.getFile.mockResolvedValue({ ...file('upload.png'), moderation_status: 'blocked', download_url: null });
    await expect(context().keyFrame('f1', workDir)).rejects.toThrow(/blocked/);
  });
});
