import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { localProductionContext } from './localContext';
import { markSceneKeyFrame } from './sceneMark';
import { tinyPng } from './tinyPng.testUtil';

const media = vi.hoisted(() => ({
  getFile: vi.fn(),
  fetchGenerated: vi.fn(async (): Promise<{ bytes: Buffer }> => ({ bytes: Buffer.from('png') })),
  uploadFile: vi.fn(async () => ({ id: 'f1' })),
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
  vi.clearAllMocks();
  workDir = await mkdtemp(join(tmpdir(), 'local-context-'));
});

afterEach(async () => {
  await rm(workDir, { recursive: true, force: true });
});

describe('localProductionContext.keyFrame', () => {
  const context = () => localProductionContext({} as never, {} as never, []);
  const origin = { productionId: 'p1', shotId: 'shot-1' };
  const uploadScene = async (local: ReturnType<typeof context>) => {
    const path = join(workDir, 'scene-keyframe-shot-1.png');
    await writeFile(path, markSceneKeyFrame(tinyPng(), origin));
    return local.upload({ path, mimeType: 'image/png' }, origin);
  };

  it('preserves the PNG and its scene marker for the clip generator', async () => {
    const marked = markSceneKeyFrame(tinyPng(), origin);
    media.getFile.mockResolvedValue(file('local_abc.png'));
    media.fetchGenerated.mockResolvedValueOnce({ bytes: marked });
    const { path = '' } = await context().keyFrame('f-1', workDir, origin);
    expect(basename(path)).toBe('input-f1.png');
    expect((await readFile(path)).equals(marked)).toBe(true);
  });

  it('downloads an imported image even when its name resembles a rendered key frame', async () => {
    media.getFile.mockResolvedValue(file('scene-keyframe-shot-1.png'));
    media.fetchGenerated.mockResolvedValueOnce({ bytes: tinyPng() });
    const { path = '' } = await context().keyFrame('f1', workDir, origin);
    expect(basename(path)).toBe('input-f1.png');
    expect(await readFile(path)).toEqual(tinyPng());
  });

  it('does not wait for a scene key frame uploaded for this shot during this run', async () => {
    const local = context();
    const fileId = await uploadScene(local);
    media.getFile.mockResolvedValue({
      ...file('scene-keyframe-shot-1.png'),
      moderation_status: 'pending',
      download_url: null,
    });
    expect(await local.keyFrame(fileId, workDir, origin)).toEqual({});
    expect(media.getFile).toHaveBeenCalledTimes(1);
    expect(media.fetchGenerated).not.toHaveBeenCalled();
  });

  it('downloads a recently uploaded still reused for another shot', async () => {
    const local = context();
    const fileId = await uploadScene(local);
    const bytes = markSceneKeyFrame(tinyPng(), origin);
    media.getFile.mockResolvedValue(file('scene-keyframe-shot-1.png'));
    media.fetchGenerated.mockResolvedValueOnce({ bytes });
    const { path = '' } = await local.keyFrame(fileId, workDir, { ...origin, shotId: 'shot-2' });
    expect(await readFile(path)).toEqual(bytes);
  });

  it('falls back to the scene with a note when an outside image stays not downloadable', async () => {
    vi.useFakeTimers();
    try {
      media.getFile.mockResolvedValue({ ...file('upload.png'), moderation_status: 'pending', download_url: null });
      const pending = context().keyFrame('f1', workDir, origin);
      await vi.advanceTimersByTimeAsync(61_000);
      const result = await pending;
      expect(result.path).toBeUndefined();
      expect(result.note).toMatch(/not downloadable yet.*rendered from the shot's words.*again later/);
      expect(media.fetchGenerated).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('names a stand-in clip upload so a later run can recognise it', async () => {
    const local = context();
    const path = join(workDir, 'clip.mp4');
    await writeFile(path, 'mp4');
    await local.upload({ path, mimeType: 'video/mp4' }, origin, { standIn: true });
    expect(media.uploadFile).toHaveBeenLastCalledWith('standin-clip-clip.mp4', 'video/mp4', expect.anything());
    media.getFile.mockResolvedValueOnce(file('standin-clip-clip.mp4'));
    expect(await local.isStandIn('f1')).toBe(true);
    media.getFile.mockResolvedValueOnce(file('clip.mp4'));
    expect(await local.isStandIn('f1')).toBe(false);
    media.getFile.mockRejectedValueOnce(new Error('gone'));
    expect(await local.isStandIn('f1')).toBe(false);
  });

  it('still refuses a blocked key frame when uploaded for this shot in this run', async () => {
    const local = context();
    const fileId = await uploadScene(local);
    media.getFile.mockResolvedValue({
      ...file('scene-keyframe-shot-1.png'),
      moderation_status: 'blocked',
      download_url: null,
    });
    await expect(local.keyFrame(fileId, workDir, origin)).rejects.toThrow(/blocked/);
    expect(media.fetchGenerated).not.toHaveBeenCalled();
  });
});
