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

const LOCAL_PNG = `local_${'1'.repeat(32)}.png`;
const PRODUCTION = 'a'.repeat(24);

let workDir: string;

beforeEach(async () => {
  vi.clearAllMocks();
  workDir = await mkdtemp(join(tmpdir(), 'local-context-'));
});

afterEach(async () => {
  await rm(workDir, { recursive: true, force: true });
});

describe('localProductionContext', () => {
  const origin = { productionId: PRODUCTION, shotId: 'shot-1' };
  const keptAt = (path: string | null) => ({
    keep: vi.fn(async () => LOCAL_PNG),
    locate: vi.fn(async () => (path ? { path, size: 3, mimeType: 'image/png' } : null)),
    isStandIn: vi.fn(async () => true),
  });
  const context = (store?: ReturnType<typeof keptAt>) =>
    localProductionContext(
      {} as never,
      {} as never,
      [],
      undefined,
      store ? { store, productionId: PRODUCTION } : undefined
    );
  const localTake = async (bytes: Buffer) => {
    const path = join(workDir, LOCAL_PNG);
    await writeFile(path, bytes);
    return path;
  };

  it('reads a kept local take in place without the Files API', async () => {
    const path = await localTake(tinyPng());
    expect(await context(keptAt(path)).keyFrame(LOCAL_PNG, workDir, origin)).toEqual({ path });
    expect(media.getFile).not.toHaveBeenCalled();
  });

  it("renders this shot's scene again from a kept scene key frame", async () => {
    const path = await localTake(markSceneKeyFrame(tinyPng(), origin));
    expect(await context(keptAt(path)).keyFrame(LOCAL_PNG, workDir, origin)).toEqual({});
  });

  it('animates a kept scene still reused for another shot', async () => {
    const path = await localTake(markSceneKeyFrame(tinyPng(), origin));
    expect(await context(keptAt(path)).keyFrame(LOCAL_PNG, workDir, { ...origin, shotId: 'shot-2' })).toEqual({
      path,
    });
  });

  it('refuses a local take that is not on this computer', async () => {
    await expect(context(keptAt(null)).keyFrame(LOCAL_PNG, workDir, origin)).rejects.toThrow(
      /only on the computer that made it/
    );
  });

  it('downloads a Library image, keeping its bytes', async () => {
    const marked = markSceneKeyFrame(tinyPng(), origin);
    media.getFile.mockResolvedValue(file('upload.png'));
    media.fetchGenerated.mockResolvedValueOnce({ bytes: marked });
    const { path = '' } = await context().keyFrame('f-1', workDir, origin);
    expect(basename(path)).toBe('input-f1.png');
    expect((await readFile(path)).equals(marked)).toBe(true);
  });

  it('falls back to the scene with a note when a Library image stays not downloadable', async () => {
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

  it('refuses a blocked Library image', async () => {
    media.getFile.mockResolvedValue({ ...file('upload.png'), moderation_status: 'blocked', download_url: null });
    await expect(context().keyFrame('f1', workDir, origin)).rejects.toThrow(/blocked/);
    expect(media.fetchGenerated).not.toHaveBeenCalled();
  });

  it('keeps a stand-in through the store and asks the store about it later', async () => {
    const store = keptAt(null);
    const local = context(store);
    const result = { path: join(workDir, 'clip.mp4'), mimeType: 'video/mp4' };
    await local.keep(result, { standIn: true });
    expect(store.keep).toHaveBeenCalledWith(PRODUCTION, result.path, 'video/mp4', { standIn: true });
    expect(await local.isStandIn(LOCAL_PNG)).toBe(true);
    expect(store.isStandIn).toHaveBeenCalledWith(PRODUCTION, LOCAL_PNG);
    expect(await context().isStandIn(LOCAL_PNG)).toBe(false);
    expect(media.uploadFile).not.toHaveBeenCalled();
  });
});
