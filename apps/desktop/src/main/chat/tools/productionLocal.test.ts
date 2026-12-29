import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { StudioShot } from '@bike4mind/common';
import type {
  LocalGenerationRequest,
  LocalGenerationResult,
  LocalGenerator,
} from '../productions/localGeneration/LocalGenerator';
import type { LocalProductionContext } from '../productions/localGeneration/localContext';
import type { PreparedScene, SceneAuthoring } from '../productions/localGeneration/sceneAuthoring';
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
  const keepVariants = vi.fn(async () => undefined);
  const locate = vi.fn(async () => null);
  const local: LocalProductionContext = {
    modes: { images: 'local', clips: 'local', voiceover: 'local' },
    pick: async () => generator,
    makeWorkDir: async () => '/tmp/work',
    removeWorkDir: async () => undefined,
    upload,
    keep,
    keepVariants,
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
  return { production, composition, generate, updateContent, upload, keep, keepVariants, local };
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

describe('a clip for every selected shape', () => {
  const inShapes = (...ratios: string[]) => {
    const current = shot();
    const made = setup(current);
    (made.composition as unknown as { timeline: object }).timeline = {
      outputs: ratios.map(aspectRatio => ({ aspectRatio })),
    };
    let count = 0;
    made.keep.mockImplementation(async () => `local_${String(++count).repeat(32)}.mp4`);
    return { ...made, current };
  };
  const kept = (n: number) => `local_${String(n).repeat(32)}.mp4`;

  it('renders the template once per shape, each in a folder of its own, and records which file is which', async () => {
    const { production, composition, current, generate, keepVariants, updateContent } = inShapes('16:9', '9:16', '1:1');
    const ratio = vi.fn();
    await localClip(production, composition, current, new AbortController().signal, false, { ratio });
    expect(generate.mock.calls.map(([request]) => request.aspectRatio)).toEqual(['16:9', '9:16', '1:1']);
    expect(new Set(generate.mock.calls.map(([request]) => request.workDir)).size).toBe(3);
    expect(keepVariants).toHaveBeenCalledWith(kept(1), { '16:9': kept(1), '9:16': kept(2), '1:1': kept(3) });
    expect(savedShots(updateContent)[0]).toMatchObject({ clipFileId: kept(1), fileIds: [kept(1)] });
    expect(ratio.mock.calls).toEqual([
      ['16:9', 1, 3],
      ['9:16', 2, 3],
      ['1:1', 3, 3],
    ]);
  });

  it('renders one shape at a time', async () => {
    const { production, composition, current, generate } = inShapes('16:9', '9:16', '1:1');
    let running = 0;
    generate.mockImplementation(async request => {
      expect(++running).toBe(1);
      await new Promise(resolve => setTimeout(resolve, 1));
      running--;
      return { path: `${request.workDir}/out`, mimeType: 'video/mp4' };
    });
    await localClip(production, composition, current, new AbortController().signal);
    expect(generate).toHaveBeenCalledTimes(3);
  });

  it.each(['16:9', '9:16'])('keeps the others and reports it when %s fails', async broken => {
    const { production, composition, current, generate, keepVariants } = inShapes('16:9', '9:16', '1:1');
    generate.mockImplementation(async request => {
      if (request.aspectRatio === broken) throw new Error('render crashed');
      return { path: `${request.workDir}/out`, mimeType: 'video/mp4' };
    });
    const missing = vi.fn();
    await localClip(production, composition, current, new AbortController().signal, false, { missing });
    const rest = ['16:9', '9:16', '1:1'].filter(ratio => ratio !== broken);
    expect(keepVariants).toHaveBeenCalledWith(kept(1), { [rest[0]!]: kept(1), [rest[1]!]: kept(2) });
    expect(missing).toHaveBeenCalledWith(expect.stringContaining(`${broken} (render crashed)`));
    expect(missing).toHaveBeenCalledWith(
      expect.stringMatching(/studio_scene if it was not written for that.*reanimate: true.*Tell the user/)
    );
  });

  it('fails the shot only when every shape fails', async () => {
    const { production, composition, current, generate, keep } = inShapes('16:9', '9:16');
    generate.mockRejectedValue(new Error('render crashed'));
    await expect(localClip(production, composition, current, new AbortController().signal)).rejects.toThrow(
      'render crashed'
    );
    expect(keep).not.toHaveBeenCalled();
  });

  it('stops before the next shape and keeps nothing when the turn is stopped', async () => {
    const { production, composition, current, generate, keep } = inShapes('16:9', '9:16');
    const stop = new AbortController();
    generate.mockImplementation(async request => {
      stop.abort();
      return { path: `${request.workDir}/out`, mimeType: 'video/mp4' };
    });
    await expect(localClip(production, composition, current, stop.signal)).rejects.toThrow();
    expect(generate).toHaveBeenCalledTimes(1);
    expect(keep).not.toHaveBeenCalled();
  });

  it('makes one key frame, in the first shape', async () => {
    const { production, composition, current, generate, keepVariants } = inShapes('9:16', '16:9');
    await localTake(production, composition, current, new AbortController().signal);
    expect(generate.mock.calls.map(([request]) => request.aspectRatio)).toEqual(['9:16']);
    expect(keepVariants).not.toHaveBeenCalled();
  });
});

describe('a shot with a scene the director wrote', () => {
  const authoring = (prepared: Partial<PreparedScene> | { reason: string }) => {
    const prepare = vi.fn(async () => prepared as PreparedScene);
    return { prepare, scenes: { prepare } as unknown as SceneAuthoring };
  };
  const signal = () => new AbortController().signal;

  it('renders the clip from the scene, not from a template', async () => {
    const current = shot();
    const { production, composition, generate, keep, local, upload } = setup(current);
    local.scenes = authoring({ render: async () => '/tmp/work/clip.mp4' }).scenes;
    const onTemplate = vi.fn();
    await localClip(production, composition, current, signal(), false, { template: onTemplate });
    expect(keep).toHaveBeenCalledWith({ path: '/tmp/work/clip.mp4', mimeType: 'video/mp4' }, undefined);
    expect(generate).not.toHaveBeenCalled();
    expect(onTemplate).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
  });

  it('takes the key frame from the scene even when images are set to credits', async () => {
    const current = shot();
    const { production, composition, generate, keep, local, updateContent } = setup(current);
    const dir = await mkdtemp(join(tmpdir(), 'scene-take-'));
    local.modes = { clips: 'local' };
    local.makeWorkDir = async () => dir;
    local.scenes = authoring({ frame: async () => Buffer.from('frame') }).scenes;
    await localTake(production, composition, current, signal());
    const kept = keep.mock.calls[0]![0] as unknown as { path: string };
    expect(await readFile(kept.path, 'utf8')).toBe('frame');
    expect(generate).not.toHaveBeenCalled();
    expect(savedShots(updateContent)[0]).toMatchObject({ chosenFileId: LOCAL_PNG });
    await rm(dir, { recursive: true, force: true });
  });

  it.each([
    ['is missing', { reason: 'no scene was written for this shot.' }, /no scene/],
    [
      'fails to render',
      {
        render: async () => {
          throw new Error('browser crashed');
        },
      },
      /browser crashed/,
    ],
  ])('falls back to a template and says why when the scene %s', async (_what, prepared, reason) => {
    const current = shot();
    const { production, composition, generate, local } = setup(current);
    local.scenes = authoring(prepared).scenes;
    const onTemplate = vi.fn();
    await localClip(production, composition, current, signal(), false, { template: onTemplate });
    expect(generate).toHaveBeenCalledTimes(1);
    expect(onTemplate).toHaveBeenCalledWith(expect.stringMatching(reason));
  });

  it('announces each shape once when the shot has no scene of its own', async () => {
    const current = shot();
    const { production, composition, local } = setup(current);
    local.scenes = authoring({ reason: 'no scene was written for this shot.' }).scenes;
    const ratio = vi.fn();
    await localClip(production, composition, current, signal(), false, { ratio });
    expect(ratio.mock.calls).toEqual([['9:16', 1, 1]]);
  });

  it('says why when scenes are off altogether', async () => {
    const current = shot();
    const { production, composition, local } = setup(current);
    local.scenesOff = 'no project folder is linked.';
    const onTemplate = vi.fn();
    await localClip(production, composition, current, signal(), false, { template: onTemplate });
    expect(onTemplate).toHaveBeenCalledWith('no project folder is linked.');
  });

  it('never falls back to a free template for a step set to credits', async () => {
    const current = shot();
    const { production, composition, generate, local } = setup(current);
    local.modes = { clips: 'local' };
    local.scenes = authoring({ reason: 'gone.' }).scenes;
    await expect(localTake(production, composition, current, signal())).rejects.toThrow('gone.');
    expect(generate).not.toHaveBeenCalled();
  });

  it('still animates a picture the user chose', async () => {
    const current = shot({ chosenFileId: 'take-1', fileIds: ['take-1'] });
    const { production, composition, generate, local } = setup(current);
    const { scenes, prepare } = authoring({ render: async () => '/tmp/work/clip.mp4' });
    local.scenes = scenes;
    await localClip(production, composition, current, signal());
    expect(prepare).not.toHaveBeenCalled();
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it('stops rather than falling back when the turn is stopped', async () => {
    const current = shot();
    const { production, composition, generate, local, updateContent } = setup(current);
    const stop = new AbortController();
    local.scenes = authoring({
      render: async () => {
        stop.abort();
        throw new Error('stopped');
      },
    }).scenes;
    await expect(localClip(production, composition, current, stop.signal)).rejects.toThrow();
    expect(generate).not.toHaveBeenCalled();
    expect(updateContent).not.toHaveBeenCalled();
  });
});
