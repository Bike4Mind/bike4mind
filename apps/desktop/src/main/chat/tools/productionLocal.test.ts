import { describe, expect, it, vi } from 'vitest';
import type { StudioShot } from '@bike4mind/common';
import type { LocalGenerationRequest, LocalGenerator } from '../productions/localGeneration/LocalGenerator';
import type { LocalProductionContext } from '../productions/localGeneration/localContext';
import { localClip, localTake } from './productionLocal';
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

function setup(
  current: StudioShot,
  keyFrame: LocalProductionContext['keyFrame'] = async () => ({ path: '/tmp/work/in.png' })
) {
  const generate = vi.fn(async (request: LocalGenerationRequest) => ({
    path: `${request.workDir}/k.png`,
    mimeType: 'image/png',
  }));
  const generator: LocalGenerator = { id: 'fake', step: 'images', probe: async () => ({ available: true }), generate };
  const local: LocalProductionContext = {
    modes: { images: 'local' },
    pick: async () => generator,
    makeWorkDir: async () => '/tmp/work',
    removeWorkDir: async () => undefined,
    upload: vi.fn(async () => 'file-1'),
    isStandIn: async () => false,
    keyFrame: vi.fn(keyFrame),
  };
  const composition = {
    shots: [current],
    timeline: { outputs: [{ aspectRatio: '9:16' }] },
  } as unknown as ProductionComposition;
  const updateContent = vi.fn(async () => composition);
  const production: ProductionToolContext & { local: LocalProductionContext } = {
    compositionId: 'p1',
    client: { get: async () => composition, updateContent, runAction: vi.fn() },
    local,
  };
  return { production, composition, generate, updateContent, local };
}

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
      options: { title: 'Hook', description: 'A runner laces up at dawn', intent: 'hook' },
      durationSeconds: 4,
    });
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
    expect(local.keyFrame).toHaveBeenCalledWith(
      'take-1',
      '/tmp/work',
      { productionId: production.compositionId, shotId: current.id },
      expect.anything()
    );
    expect(generate.mock.calls[0][0]).toMatchObject({ step: 'clips', inputPath: '/tmp/work/in.png' });
  });

  it('renders the scene from the words and says so when the take is not downloadable', async () => {
    const current = shot({ chosenFileId: 'take-1', fileIds: ['take-1'] });
    const note = "its key frame is not downloadable yet, so the clip was rendered from the shot's words.";
    const { production, composition, generate, updateContent, local } = setup(current, async () => ({ note }));
    expect(await localClip(production, composition, current, new AbortController().signal)).toBe(note);
    expect(generate.mock.calls[0][0]).not.toHaveProperty('inputPath');
    expect(generate.mock.calls[0][0]).toMatchObject({ step: 'clips', options: { title: 'Hook' } });
    expect(local.upload).toHaveBeenCalledWith(expect.anything(), expect.anything(), { standIn: true });
    expect(updateContent).toHaveBeenCalledTimes(1);
  });

  it('keeps a stand-in clip without rendering while its chosen take is still not downloadable', async () => {
    const current = shot({ chosenFileId: 'take-1', fileIds: ['take-1', 'clip-1'], clipFileId: 'clip-1' });
    const note = 'its chosen image is not downloadable yet.';
    const { production, composition, generate, updateContent } = setup(current, async () => ({ note }));
    expect(await localClip(production, composition, current, new AbortController().signal, true)).toBe(note);
    expect(generate).not.toHaveBeenCalled();
    expect(updateContent).not.toHaveBeenCalled();
  });

  it('replaces a stand-in clip by animating the chosen take once it downloads', async () => {
    const current = shot({ chosenFileId: 'take-1', fileIds: ['take-1', 'clip-1'], clipFileId: 'clip-1' });
    const { production, composition, generate, updateContent, local } = setup(current);
    expect(await localClip(production, composition, current, new AbortController().signal, true)).toBeUndefined();
    expect(generate.mock.calls[0][0]).toMatchObject({ inputPath: '/tmp/work/in.png' });
    expect(local.upload).toHaveBeenCalledWith(expect.anything(), expect.anything(), undefined);
    expect(updateContent).toHaveBeenCalledTimes(1);
  });
});
