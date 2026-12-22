import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { localProductionContext } from './localContext';
import { isSceneKeyFrame } from './sceneStyle';

const media = vi.hoisted(() => ({
  getFile: vi.fn(),
  fetchGenerated: vi.fn(async () => ({ bytes: Buffer.from('png') })),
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

describe('localProductionContext.download', () => {
  const context = () => localProductionContext({} as never, {} as never, []);

  it('keeps the scene key frame marker so the clip step renders the scene', async () => {
    media.getFile.mockResolvedValue(file('scene-keyframe-shot-1.png'));
    const path = await context().download('f-1', workDir);
    expect(basename(path)).toBe('scene-keyframe-input-f1.png');
    expect(isSceneKeyFrame(path)).toBe(true);
    expect(await readFile(path, 'utf8')).toBe('png');
  });

  it('names any other key frame as an outside image', async () => {
    media.getFile.mockResolvedValue(file('upload.png'));
    const path = await context().download('f1', workDir);
    expect(basename(path)).toBe('input-f1.png');
    expect(isSceneKeyFrame(path)).toBe(false);
  });
});
