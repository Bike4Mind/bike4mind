import { describe, expect, it, vi } from 'vitest';
import type { StudioShot } from '@bike4mind/common';
import type {
  LocalGenerationRequest,
  LocalGenerationResult,
  LocalGenerator,
} from '../productions/localGeneration/LocalGenerator';
import type { LocalProductionContext } from '../productions/localGeneration/localContext';
import { localAudio, localClip, localTake } from './productionLocal';
import type { ProductionComposition, ProductionToolContext } from './productionTools';

const shot = (overrides: Partial<StudioShot> = {}): StudioShot => ({
  id: 'shot-1',
  title: 'Hook',
  description: 'A runner laces up at dawn',
  intent: 'hook',
  voiceLine: 'Every mile starts here.',
  prompt: 'cinematic wide shot of a runner at dawn, 35mm',
  durationMs: 4000,
  fileIds: [],
  ...overrides,
});

const LOCAL_PNG = `local_${'1'.repeat(32)}.png`;
const LOCAL_MP4 = `local_${'2'.repeat(32)}.mp4`;
const LOCAL_WAV = `local_${'3'.repeat(32)}.wav`;
const KEPT: Record<string, string> = { 'image/png': LOCAL_PNG, 'video/mp4': LOCAL_MP4, 'audio/wav': LOCAL_WAV };
const MIME: Record<string, string> = { images: 'image/png', clips: 'video/mp4' };

function setup(
  current: StudioShot,
  keyFrame: LocalProductionContext['keyFrame'] = async () => ({ path: '/tmp/work/in.png' })
) {
  const generate = vi.fn(async (request: LocalGenerationRequest): Promise<LocalGenerationResult> => ({
    path: `${request.workDir}/out`,
    mimeType: MIME[request.step] ?? 'audio/wav',
    durationSeconds: request.step === 'voiceover' ? 1 : undefined,
  }));
  const generator: LocalGenerator = { id: 'fake', step: 'images', probe: async () => ({ available: true }), generate };
  const upload = vi.fn(async () => 'f'.repeat(24));
  const keep = vi.fn(async ({ mimeType }: { mimeType: string }, _options?: { standIn?: boolean }) => KEPT[mimeType]);
  const locate = vi.fn(async () => null);
  const local: LocalProductionContext = {
    modes: { images: 'local', clips: 'local', voiceover: 'local' },
    pick: async () => generator,
    makeWorkDir: async () => '/tmp/work',
    removeWorkDir: async () => undefined,
    upload,
    keep,
    locate,
    isStandIn: async () => false,
    keyFrame: vi.fn(keyFrame),
  };
  const composition = {
    supportsLocalMedia: true,
    brandKit: { colors: [], productFileIds: [], characters: [] },
    shots: [current],
    timeline: { outputs: [{ aspectRatio: '9:16' }] },
  } as unknown as ProductionComposition;
  const updateContent = vi.fn(async () => composition);
  const production: ProductionToolContext & { local: LocalProductionContext } = {
    compositionId: 'p1',
    client: { get: async () => composition, updateContent, runAction: vi.fn() },
    local,
  };
  return { production, composition, generate, updateContent, upload, keep, local };
}

const savedShots = (updateContent: ReturnType<typeof vi.fn>) =>
  (updateContent.mock.calls.at(-1) as unknown as [string, { shots: StudioShot[] }])[1].shots;

const origin = { productionId: 'p1', shotId: 'shot-1' };

describe('local results are kept on disk, not uploaded', () => {
  it('waits for server support before it generates or keeps a file', async () => {
    const current = shot();
    const { production, composition, generate, keep, upload, updateContent } = setup(current);
    const legacy = { ...composition, supportsLocalMedia: undefined };
    await expect(localTake(production, legacy, current, new AbortController().signal)).rejects.toThrow(
      /server cannot save local production media/
    );
    expect(generate).not.toHaveBeenCalled();
    expect(keep).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
    expect(updateContent).not.toHaveBeenCalled();
  });

  it('keeps a local key frame image and chooses it', async () => {
    const current = shot();
    const { production, composition, updateContent, upload, keep } = setup(current);
    await localTake(production, composition, current, new AbortController().signal);
    expect(upload).not.toHaveBeenCalled();
    expect(keep).toHaveBeenCalledWith(expect.objectContaining({ mimeType: 'image/png' }), undefined);
    expect(savedShots(updateContent)[0]).toMatchObject({ fileIds: [LOCAL_PNG], chosenFileId: LOCAL_PNG });
  });

  it('keeps a local video clip and reads its local key frame from the store', async () => {
    const current = shot({ fileIds: [LOCAL_PNG], chosenFileId: LOCAL_PNG });
    const { production, composition, generate, updateContent, upload, keep, local } = setup(current, async () => ({
      path: '/data/production-media/p1/key.png',
    }));
    await localClip(production, composition, current, new AbortController().signal);
    expect(local.keyFrame).toHaveBeenCalledWith(LOCAL_PNG, '/tmp/work', origin, expect.anything());
    expect(generate.mock.calls[0][0]).toMatchObject({ step: 'clips', inputPath: '/data/production-media/p1/key.png' });
    expect(upload).not.toHaveBeenCalled();
    expect(keep).toHaveBeenCalledWith(expect.objectContaining({ mimeType: 'video/mp4' }), undefined);
    expect(savedShots(updateContent)[0]).toMatchObject({ clipFileId: LOCAL_MP4 });
  });

  it('refuses to animate a local key frame that is not on this computer', async () => {
    const current = shot({ fileIds: [LOCAL_PNG], chosenFileId: LOCAL_PNG });
    const { production, composition, updateContent } = setup(current, async () => {
      throw new Error('the key frame is only on the computer that made it.');
    });
    await expect(localClip(production, composition, current, new AbortController().signal)).rejects.toThrow(
      /only on the computer that made it/
    );
    expect(updateContent).not.toHaveBeenCalled();
  });

  it('keeps local voiceover audio and places it on the timeline', async () => {
    const current = shot();
    const { production, composition, updateContent, upload, keep } = setup(current);
    (composition as unknown as { timeline: object }).timeline = {
      version: 1,
      durationMs: 4000,
      fps: 30,
      backgroundColor: '#000000',
      outputs: [{ id: 'o', aspectRatio: '9:16', width: 1080, height: 1920 }],
      tracks: [],
    };
    await localAudio('voiceover', production, composition, {}, new AbortController().signal);
    expect(upload).not.toHaveBeenCalled();
    expect(keep).toHaveBeenCalledWith(expect.objectContaining({ mimeType: 'audio/wav' }), undefined);
    const timeline = (
      updateContent.mock.calls.at(-1) as unknown as [
        string,
        { timeline: { tracks: { clips: { fileId: string }[] }[] } },
      ]
    )[1].timeline;
    expect(timeline.tracks.flatMap(track => track.clips.map(clip => clip.fileId))).toContain(LOCAL_WAV);
  });
});

describe('local sound effects', () => {
  const place = async (seconds: number, shotMs = 4000, tracks: object[] = []) => {
    const shots = ['shot-1', 'shot-2'].map(id => shot({ id, durationMs: shotMs }));
    const { production, composition, generate, updateContent } = setup(shots[0]);
    Object.assign(composition, {
      shots,
      timeline: { durationMs: shotMs * 2, outputs: [{ aspectRatio: '9:16' }], tracks },
    });
    generate.mockImplementation(async request => ({
      path: `${request.workDir}/out`,
      mimeType: 'audio/wav',
      durationSeconds: Math.min(seconds, request.durationSeconds),
      assetId: `asset-${request.shotId}`,
    }));
    const soundEffects = shots.map(({ id }) => ({ shotId: id, prompt: 'a soft whoosh' }));
    await localAudio('soundEffects', production, composition, { soundEffects }, new AbortController().signal);
    const [, saved] = updateContent.mock.calls.at(-1) as unknown as [
      string,
      { timeline: { tracks: { id: string; clips: { startMs: number; durationMs: number; volume: number }[] }[] } },
    ];
    return { generate, clips: saved.timeline.tracks.find(track => track.id === 'director-sfx')?.clips };
  };

  it('plays an effect at its own length from the start of its shot', async () => {
    const { clips } = await place(0.4);
    expect(clips).toMatchObject([
      { startMs: 0, durationMs: 400 },
      { startMs: 4000, durationMs: 400 },
    ]);
  });

  it('never lets a long effect fill its shot', async () => {
    expect((await place(9, 10_000)).clips?.[0].durationMs).toBe(2000);
    expect((await place(9, 2000)).clips?.[0].durationMs).toBe(1000);
  });

  it('tells the generator which effects the production already uses', async () => {
    const { generate } = await place(0.4);
    expect(generate.mock.calls.map(([request]) => request.options)).toEqual([
      { usedAssetIds: [] },
      { usedAssetIds: ['asset-shot-1'] },
    ]);
  });

  it('lowers effects under a voiceover', async () => {
    const voice = { id: 'director-voice', kind: 'voice', enabled: true, clips: [{ startMs: 0, durationMs: 900 }] };
    const alone = (await place(0.4)).clips?.[0].volume ?? 0;
    expect((await place(0.4, 4000, [voice])).clips?.[0].volume).toBeLessThan(alone);
  });
});

describe('localTake', () => {
  it("passes the shot's words for a rendered frame alongside its image prompt", async () => {
    const current = shot();
    const { production, composition, generate } = setup(current);
    await localTake(production, composition, current, new AbortController().signal);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(generate.mock.calls[0][0]).toMatchObject({
      step: 'images',
      shotId: 'shot-1',
      productionId: 'p1',
      aspectRatio: '9:16',
      prompt: 'cinematic wide shot of a runner at dawn, 35mm',
      line: 'Every mile starts here.',
      options: {
        title: 'Hook',
        description: 'A runner laces up at dawn',
        intent: 'hook',
        storyboard: [{ title: 'Hook', intent: 'hook', line: 'Every mile starts here.' }],
      },
      durationSeconds: 4,
    });
  });

  it('says whether captions are on, so the scene does not print the voice line twice', async () => {
    const current = shot();
    const { production, composition, generate } = setup(current);
    await localTake(
      production,
      { ...composition, directorSteps: { captions: false } } as never,
      current,
      new AbortController().signal
    );
    expect(generate.mock.calls[0][0].options).toMatchObject({ captions: false, shotIndex: 0, shotCount: 1 });
    await localTake(production, composition, current, new AbortController().signal);
    expect(generate.mock.calls[1][0].options).toMatchObject({ captions: true });
  });

  it('sends the title even when the shot has no prompt or line', async () => {
    const current = shot({ prompt: undefined, voiceLine: undefined, description: undefined, intent: undefined });
    const { production, composition, generate, updateContent } = setup(current);
    await localTake(production, composition, current, new AbortController().signal);
    const request = generate.mock.calls[0][0];
    expect(request).not.toHaveProperty('line');
    expect(request.options).toMatchObject({ title: 'Hook' });
    expect(updateContent).toHaveBeenCalledTimes(1);
  });
});

describe('localClip', () => {
  it('animates the chosen take when it downloads', async () => {
    const current = shot({ chosenFileId: 'take-1', fileIds: ['take-1'] });
    const { production, composition, generate, local } = setup(current);
    expect(await localClip(production, composition, current, new AbortController().signal)).toBeUndefined();
    expect(local.keyFrame).toHaveBeenCalledWith('take-1', '/tmp/work', origin, expect.anything());
    expect(generate.mock.calls[0][0]).toMatchObject({ step: 'clips', inputPath: '/tmp/work/in.png' });
  });

  it('renders the scene from the words and keeps it as a stand-in when the take is not downloadable', async () => {
    const current = shot({ chosenFileId: 'take-1', fileIds: ['take-1'] });
    const note = 'its chosen image is not downloadable yet.';
    const { production, composition, generate, updateContent, keep } = setup(current, async () => ({ note }));
    expect(await localClip(production, composition, current, new AbortController().signal)).toBe(note);
    expect(generate.mock.calls[0][0]).not.toHaveProperty('inputPath');
    expect(generate.mock.calls[0][0]).toMatchObject({ step: 'clips', options: { title: 'Hook' } });
    expect(keep).toHaveBeenCalledWith(expect.anything(), { standIn: true });
    expect(updateContent).toHaveBeenCalledTimes(1);
  });

  it('keeps a stand-in clip without rendering while its chosen take is still not downloadable', async () => {
    const current = shot({ chosenFileId: 'take-1', fileIds: ['take-1', LOCAL_MP4], clipFileId: LOCAL_MP4 });
    const note = 'its chosen image is not downloadable yet.';
    const { production, composition, generate, updateContent } = setup(current, async () => ({ note }));
    expect(await localClip(production, composition, current, new AbortController().signal, true)).toBe(note);
    expect(generate).not.toHaveBeenCalled();
    expect(updateContent).not.toHaveBeenCalled();
  });

  it('replaces a stand-in clip by animating the chosen take once it downloads', async () => {
    const current = shot({ chosenFileId: 'take-1', fileIds: ['take-1', LOCAL_MP4], clipFileId: LOCAL_MP4 });
    const { production, composition, generate, updateContent, keep } = setup(current);
    expect(await localClip(production, composition, current, new AbortController().signal, true)).toBeUndefined();
    expect(generate.mock.calls[0][0]).toMatchObject({ inputPath: '/tmp/work/in.png' });
    expect(keep).toHaveBeenCalledWith(expect.anything(), undefined);
    expect(updateContent).toHaveBeenCalledTimes(1);
  });
});
