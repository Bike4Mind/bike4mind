import { describe, expect, it, vi } from 'vitest';
import { DIRECTOR_TOOLS, type ProductionAction, type StudioShot } from '@bike4mind/common';
import {
  PRODUCTION_TOOLS,
  actionRunId,
  productionAddAudioTool,
  productionAssembleTool,
  productionGenerateShotTool,
  productionStoryboardTool,
  type ProductionComposition,
  type ProductionToolContext,
} from './productionTools';
import { findTool, toolsForRequest } from './registry';
import type { ToolContext } from './types';
import type { LocalProductionContext } from '../productions/localGeneration/localContext';
import type { LocalGenerationRequest, LocalGenerator } from '../productions/localGeneration/LocalGenerator';
import type { DirectStepModes } from '@shared/directSteps';

function fakeLocal(modes: DirectStepModes, fail: (request: LocalGenerationRequest) => boolean = () => false) {
  const requests: LocalGenerationRequest[] = [];
  const standIns = new Set<string>();
  let uploads = 0;
  const generator = (step: LocalGenerator['step']): LocalGenerator => ({
    id: `fake-${step}`,
    step,
    probe: async () => ({ available: true }),
    generate: async request => {
      requests.push(request);
      if (fail(request)) throw new Error('render crashed');
      return {
        path: `${request.workDir}/${request.step}-${request.shotId ?? 'cut'}`,
        mimeType: request.step === 'images' ? 'image/png' : request.step === 'clips' ? 'video/mp4' : 'audio/wav',
        durationSeconds: request.step === 'voiceover' ? 2 : undefined,
      };
    },
  });
  const local: LocalProductionContext = {
    modes,
    pick: async step => generator(step),
    makeWorkDir: vi.fn(async () => '/tmp/work'),
    removeWorkDir: vi.fn(async () => undefined),
    upload: vi.fn(async () => (++uploads).toString(16).padStart(24, '0')),
    keep: vi.fn(async ({ mimeType }, options?: { standIn?: boolean }) => {
      const extension = mimeType === 'image/png' ? 'png' : mimeType === 'video/mp4' ? 'mp4' : 'wav';
      const id = `local_${(++uploads).toString(16).padStart(32, '0')}.${extension}`;
      if (options?.standIn) standIns.add(id);
      return id;
    }),
    keepVariants: vi.fn(async () => undefined),
    locate: vi.fn(async (fileId: string) => `/data/production-media/${fileId}`),
    isStandIn: vi.fn(async (fileId: string) => standIns.has(fileId)),
    keyFrame: vi.fn(async (fileId: string): Promise<{ path?: string; note?: string }> => ({
      path: fileId.startsWith('local_') ? `/data/production-media/${fileId}` : `/tmp/work/input-${fileId}`,
    })),
  };
  return { local, requests };
}

const ID = 'a'.repeat(24);
const TAKE = 'b'.repeat(24);
const CLIP = 'c'.repeat(24);

function composition(overrides: Partial<ProductionComposition> = {}): ProductionComposition {
  return {
    supportsLocalMedia: true,
    id: ID,
    title: 'Launch',
    template: 'ad_campaign',
    brief: { summary: 'A shoe ad' },
    brandKit: { colors: [], productFileIds: [], characters: [] },
    shots: [],
    timeline: { durationMs: 15_000, outputs: [], tracks: [] },
    ...overrides,
  } as unknown as ProductionComposition;
}

function harness(initial: ProductionComposition, actions: Array<'done' | 'pending'> = []) {
  let current = initial;
  const queue = [...actions];
  const client = {
    get: vi.fn(async () => current),
    updateContent: vi.fn(async (_id: string, patch: Partial<ProductionComposition>) => {
      current = { ...current, ...patch } as ProductionComposition;
      return current;
    }),
    runAction: vi.fn(async (_id: string, _request: { action: ProductionAction; runId: string }) => ({
      status: queue.shift() ?? ('done' as const),
    })),
  };
  const production: ProductionToolContext = { compositionId: ID, client, waitMs: 0, pollMs: 0 };
  const context = {
    roots: [],
    signal: new AbortController().signal,
    sessionId: 's1',
    production,
  } as ToolContext;
  return { client, context, current: () => current };
}

const shot = (overrides: Partial<StudioShot> = {}): StudioShot => ({
  id: 'shot-1',
  title: 'Hook',
  prompt: 'a runner at dawn',
  durationMs: 4000,
  fileIds: [],
  ...overrides,
});

describe('production tools', () => {
  it('mirrors the web director tools by name and order', () => {
    expect(PRODUCTION_TOOLS.map(tool => tool.schema.name)).toEqual([...DIRECTOR_TOOLS]);
    for (const name of DIRECTOR_TOOLS) expect(findTool(name)).toBeDefined();
  });

  it('gates only the two credit-spending tools', () => {
    expect(productionGenerateShotTool.approval).toBeTypeOf('function');
    expect(productionAddAudioTool.approval).toBeTypeOf('function');
    expect(productionStoryboardTool.approval).toBeUndefined();
    expect(productionAssembleTool.approval).toBeUndefined();
  });

  it('is offered only to a directed session', () => {
    const names = (production: boolean) =>
      toolsForRequest({ roots: [], media: true, host: false, production }).map(tool => tool.toolSchema.name);
    expect(names(false).filter(name => name.startsWith('production_'))).toEqual([]);
    expect(names(true).filter(name => name.startsWith('production_'))).toEqual([...DIRECTOR_TOOLS]);
  });

  it('refuses outside a directed session and for another production', async () => {
    const { context } = harness(composition());
    const undirected = { ...context, production: undefined };
    await expect(productionAssembleTool.run({ compositionId: ID }, undirected)).resolves.toMatch(/only available/);
    await expect(productionAssembleTool.run({ compositionId: 'd'.repeat(24) }, context)).resolves.toMatch(
      /use that id/
    );
  });

  it('writes a storyboard and keeps the takes of a kept shot', async () => {
    const { client, context, current } = harness(
      composition({ shots: [shot({ fileIds: [TAKE], chosenFileId: TAKE, voiceLine: 'Run free' })] })
    );
    const result = JSON.parse(
      await productionStoryboardTool.run(
        {
          compositionId: ID,
          shots: [{ keep: 'shot-1' }, { title: 'Reveal', prompt: 'the shoe on a rock', durationSeconds: 3 }],
        },
        context
      )
    );
    expect(client.updateContent).toHaveBeenCalledTimes(1);
    expect(current().shots.map(entry => entry.id)).toEqual(['shot-1', 'shot-2']);
    expect(current().shots[0]).toMatchObject({ chosenFileId: TAKE, voiceLine: 'Run free' });
    expect(result.shots[0].takesKept).toBe(true);
    expect(result.totalSeconds).toBe(7);
  });

  it('records a brief the director saves as the one its shots belong to', async () => {
    const { context } = harness(composition({ shots: [] }));
    const briefSaved = vi.fn(async () => undefined);
    context.production!.briefSaved = briefSaved;
    await productionStoryboardTool.run(
      { compositionId: ID, brief: 'Trail shoe', shots: [{ title: 'Hook', prompt: 'a runner', durationSeconds: 4 }] },
      context
    );
    expect(briefSaved).toHaveBeenCalledWith('Trail shoe');
  });

  it('associates a storyboard without a brief override with the saved summary', async () => {
    const { context } = harness(composition({ brief: { summary: 'Trail shoe' }, shots: [] }));
    const briefSaved = vi.fn(async () => undefined);
    context.production!.briefSaved = briefSaved;
    await productionStoryboardTool.run(
      { compositionId: ID, shots: [{ title: 'Hook', prompt: 'a runner', durationSeconds: 4 }] },
      context
    );
    expect(briefSaved).toHaveBeenCalledWith('Trail shoe');
  });

  it('refuses to drop a voice line without rewriteLines', async () => {
    const { client, context } = harness(composition({ shots: [shot({ voiceLine: 'Run free' })] }));
    const result = await productionStoryboardTool.run(
      { compositionId: ID, shots: [{ title: 'New', prompt: 'a new frame here', durationSeconds: 4 }] },
      context
    );
    expect(result).toMatch(/^Error: .*rewriteLines/);
    expect(client.updateContent).not.toHaveBeenCalled();
  });

  it('makes takes and clips through the actions route and reports pending work', async () => {
    const { client, context } = harness(composition({ shots: [shot()] }), ['pending']);
    const result = JSON.parse(await productionGenerateShotTool.run({ compositionId: ID }, context));
    expect(client.runAction).toHaveBeenCalledWith(ID, {
      action: { kind: 'regenerate_shot', shotId: 'shot-1' },
      runId: expect.any(String),
    });
    expect(result.pending).toBe(true);
  });

  it('keys a re-call to the same run id so nothing is paid twice', () => {
    const action = { kind: 'animate_shot', shotId: 'shot-1' } as const;
    expect(actionRunId('s', ID, action, 'x')).toBe(actionRunId('s', ID, action, 'x'));
    expect(actionRunId('s', ID, action, 'x')).not.toBe(actionRunId('s', ID, action, 'y'));
    expect(actionRunId('s', ID, action)).toMatch(/^[a-f0-9]{40}$/);
  });

  it('describes the spend on its approval card', async () => {
    const { context } = harness(composition({ shots: [shot()] }));
    const prompt = await productionGenerateShotTool.approval?.({ compositionId: ID }, context);
    expect(prompt?.detail).toMatch(/spends credits/);
    expect(prompt?.askInAuto).toBe(true);
    const audio = await productionAddAudioTool.approval?.({ compositionId: ID }, context);
    expect(audio?.askInAuto).toBe(true);
  });

  it('waits on a re-call without making a finished clip again', async () => {
    const fresh = 'e'.repeat(24);
    const { client, context, current } = harness(
      composition({
        shots: [
          shot({ fileIds: [TAKE], chosenFileId: TAKE, clipFileId: CLIP }),
          shot({ id: 'shot-2', fileIds: [TAKE], chosenFileId: TAKE, clipFileId: CLIP }),
        ],
      })
    );
    client.runAction.mockImplementation(async (_id, { action }) => {
      if (action.kind === 'animate_shot' && action.shotId === 'shot-1') {
        await client.updateContent(ID, {
          shots: current().shots.map(entry => (entry.id === 'shot-1' ? { ...entry, clipFileId: fresh } : entry)),
        });
        return { status: 'done' as const };
      }
      return { status: 'pending' as const };
    });
    const input = { compositionId: ID, reanimate: true };
    expect(JSON.parse(await productionGenerateShotTool.run(input, context)).pending).toBe(true);
    const first = client.runAction.mock.calls.map(([, request]) => request);
    client.runAction.mockClear();
    await productionGenerateShotTool.run({ reanimate: true, compositionId: ID }, context);
    const second = client.runAction.mock.calls.map(([, request]) => request);
    expect(second.map(request => request.action)).toEqual([{ kind: 'animate_shot', shotId: 'shot-2' }]);
    expect(second[0]?.runId).toBe(first[1]?.runId);
  });

  it('makes takes again on a re-call after a storyboard rewrote the shots', async () => {
    const { client, context } = harness(composition({ shots: [shot(), shot({ id: 'shot-2', prompt: 'a road' })] }));
    client.runAction.mockImplementation(async (_id, { action }) => ({
      status:
        action.kind === 'regenerate_shot' && action.shotId === 'shot-1' ? ('done' as const) : ('pending' as const),
    }));
    const input = { compositionId: ID, animate: false };
    await productionGenerateShotTool.run(input, context);
    client.runAction.mockClear();
    await productionGenerateShotTool.run(input, context);
    expect(client.runAction.mock.calls.map(([, request]) => request.action)).toEqual([
      { kind: 'regenerate_shot', shotId: 'shot-2' },
    ]);
    await productionStoryboardTool.run(
      {
        compositionId: ID,
        replace: true,
        rewriteLines: true,
        shots: [
          { title: 'New', prompt: 'a new frame here', durationSeconds: 4 },
          { title: 'Road', prompt: 'a road', durationSeconds: 4 },
        ],
      },
      context
    );
    client.runAction.mockClear();
    await productionGenerateShotTool.run(input, context);
    expect(client.runAction.mock.calls.map(([, request]) => request.action)).toContainEqual({
      kind: 'regenerate_shot',
      shotId: 'shot-1',
    });
  });

  it('waits on an add_audio re-call without making a finished part again', async () => {
    const { client, context } = harness(composition({ shots: [shot()] }));
    client.runAction.mockImplementation(async (_id, { action }) => ({
      status: action.kind === 'change_music' ? ('done' as const) : ('pending' as const),
    }));
    const input = {
      compositionId: ID,
      voiceover: false,
      music: { prompt: 'synth' },
      soundEffects: [{ shotId: 'shot-1', prompt: 'whoosh' }],
      replace: ['music', 'soundEffects'],
    };
    await productionAddAudioTool.run(input, context);
    const first = client.runAction.mock.calls.map(([, request]) => request);
    client.runAction.mockClear();
    await productionAddAudioTool.run(input, context);
    const second = client.runAction.mock.calls.map(([, request]) => request);
    expect(second.map(request => request.action.kind)).toEqual(['add_sound_effects']);
    expect(second[0]?.runId).toBe(first.find(request => request.action.kind === 'add_sound_effects')?.runId);
  });

  it('asks for voiceover and music through the actions route', async () => {
    const { client, context } = harness(composition({ shots: [shot({ voiceLine: 'Run free' })] }));
    const result = JSON.parse(
      await productionAddAudioTool.run({ compositionId: ID, music: { prompt: 'upbeat synth' } }, context)
    );
    expect(client.runAction.mock.calls.map(([, request]) => request.action.kind)).toEqual([
      'regenerate_voiceover',
      'change_music',
    ]);
    expect(result.added).toEqual({ voiceover: true, music: true });
  });

  it('starts a new music job for a replace after an earlier one finished', async () => {
    const runIdFor = async (musicFileId: string) => {
      const timeline = {
        durationMs: 4000,
        outputs: [],
        tracks: [
          {
            id: 'director-music',
            kind: 'music',
            enabled: true,
            clips: [{ id: 'music-bed', fileId: musicFileId, startMs: 0, durationMs: 4000 }],
          },
        ],
      };
      const { client, context } = harness(composition({ shots: [shot()], timeline } as never));
      await productionAddAudioTool.run(
        { compositionId: ID, voiceover: false, music: { prompt: 'synth' }, replace: ['music'] },
        context
      );
      return client.runAction.mock.calls[0]?.[1].runId;
    };
    expect(await runIdFor(TAKE)).not.toBe(await runIdFor(CLIP));
  });

  it('skips the steps turned off in the Direct dialog', async () => {
    const steps = { clips: false, music: false, captions: false };
    const { client, context } = harness(
      composition({ directorSteps: steps, shots: [shot({ voiceLine: 'Run free' })] } as never)
    );
    await productionGenerateShotTool.run({ compositionId: ID }, context);
    expect(client.runAction.mock.calls.map(([, request]) => request.action.kind)).toEqual(['regenerate_shot']);
    client.runAction.mockClear();
    const audio = JSON.parse(
      await productionAddAudioTool.run({ compositionId: ID, music: { prompt: 'synth' } }, context)
    );
    expect(client.runAction.mock.calls.map(([, request]) => request.action.kind)).toEqual(['regenerate_voiceover']);
    expect(audio.notes.join(' ')).toMatch(/music is turned off/);
  });

  it('runs storyboard to assemble in one pass, waiting out pending jobs with the turn clock paused', async () => {
    const steps = { music: false, soundEffects: false };
    const { client, context, current } = harness(composition({ directorSteps: steps } as never));
    const pending = new Map<string, number>([['animate_shot', 2]]);
    client.runAction.mockImplementation(async (_id, { action }) => {
      const left = pending.get(action.kind) ?? 0;
      if (left > 0) {
        pending.set(action.kind, left - 1);
        return { status: 'pending' as const };
      }
      if (action.kind === 'regenerate_shot') {
        const shots = current().shots.map(entry => ({ ...entry, fileIds: [TAKE], chosenFileId: TAKE }));
        await client.updateContent(ID, { shots } as never);
      }
      if (action.kind === 'animate_shot') {
        const shots = current().shots.map(entry => ({ ...entry, fileIds: [TAKE, CLIP], clipFileId: CLIP }));
        await client.updateContent(ID, { shots } as never);
      }
      return { status: 'done' as const };
    });
    const resume = vi.fn();
    const pauseTurnClock = vi.fn(() => resume);
    const ctx = { ...context, pauseTurnClock, production: { ...context.production!, waitMs: 60_000 } } as ToolContext;

    await productionStoryboardTool.run(
      {
        compositionId: ID,
        shots: [{ title: 'Hook', prompt: 'a runner at dawn', durationSeconds: 4, voiceLine: 'Go' }],
      },
      ctx
    );
    const shots = JSON.parse(await productionGenerateShotTool.run({ compositionId: ID }, ctx));
    expect(shots.pending).toBeUndefined();
    const audio = JSON.parse(await productionAddAudioTool.run({ compositionId: ID, music: { prompt: 'synth' } }, ctx));
    expect(audio.pending).toBeUndefined();
    const cut = JSON.parse(await productionAssembleTool.run({ compositionId: ID }, ctx));

    expect(client.runAction.mock.calls.map(([, request]) => request.action.kind)).toEqual([
      'regenerate_shot',
      'animate_shot',
      'animate_shot',
      'animate_shot',
      'regenerate_voiceover',
    ]);
    expect(cut).toMatchObject({ clips: 1, captions: 1 });
    expect(pauseTurnClock).toHaveBeenCalledTimes(2);
    expect(resume).toHaveBeenCalledTimes(2);
  });

  describe('local steps', () => {
    const withLocal = (
      initial: ProductionComposition,
      modes: DirectStepModes,
      fail?: (r: LocalGenerationRequest) => boolean
    ) => {
      const h = harness(initial);
      const fake = fakeLocal(modes, fail);
      const context = { ...h.context, production: { ...h.context.production!, local: fake.local } } as ToolContext;
      return { ...h, ...fake, context };
    };

    it('makes takes and clips locally with no runAction call and no approval card', async () => {
      const { client, context, current, requests, local } = withLocal(
        composition({ shots: [shot({ voiceLine: 'Go' })] }),
        { images: 'local', clips: 'local' }
      );
      expect(await productionGenerateShotTool.needsApproval?.({ compositionId: ID }, context)).toBe(false);
      const result = JSON.parse(await productionGenerateShotTool.run({ compositionId: ID }, context));
      expect(client.runAction).not.toHaveBeenCalled();
      expect(requests.map(request => request.step)).toEqual(['images', 'clips']);
      expect(requests[1]).toMatchObject({
        shotId: 'shot-1',
        // The take was kept locally, so the clip reads it from the store rather than downloading it.
        inputPath: expect.stringContaining('production-media'),
        durationSeconds: 4,
      });
      expect(local.keyFrame).toHaveBeenCalledWith(
        current().shots[0]!.chosenFileId,
        '/tmp/work',
        expect.anything(),
        expect.anything()
      );
      expect(local.upload).not.toHaveBeenCalled();
      expect(requests[0]?.signal).toBe(context.signal);
      expect(local.removeWorkDir).toHaveBeenCalledTimes(2);
      const made = current().shots[0]!;
      expect(made.chosenFileId).toBeDefined();
      expect(made.clipFileId).toBeDefined();
      expect(made.fileIds).toEqual([made.chosenFileId, made.clipFileId]);
      expect(result.pending).toBeUndefined();
      const cut = JSON.parse(await productionAssembleTool.run({ compositionId: ID }, context));
      expect(cut).toMatchObject({ clips: 1 });
      const video = current().timeline.tracks.find(track => track.id === 'director-video');
      expect(video?.clips[0]).toMatchObject({ fileId: made.clipFileId });
    });

    it('renders a local clip from the words for a shot with no chosen take', async () => {
      const { client, context, current, requests } = withLocal(
        composition({ shots: [shot({ prompt: undefined, voiceLine: 'Go' })] }),
        { clips: 'local' }
      );
      const result = JSON.parse(await productionGenerateShotTool.run({ compositionId: ID }, context));
      expect(result.shots[0].problem).toBeUndefined();
      expect(client.runAction).not.toHaveBeenCalled();
      expect(requests.map(request => request.step)).toEqual(['clips']);
      expect(requests[0]).not.toHaveProperty('inputPath');
      expect(requests[0]).toMatchObject({ line: 'Go', options: { shotIndex: 0, shotCount: 1, captions: true } });
      expect(current().shots[0]?.clipFileId).toBeDefined();
    });

    it('replaces a stand-in clip on a later call once the chosen image downloads', async () => {
      const { context, current, requests, local } = withLocal(
        composition({ shots: [shot({ fileIds: [TAKE], chosenFileId: TAKE })] }),
        { clips: 'local' }
      );
      const note = 'its chosen image is not downloadable yet.';
      vi.mocked(local.keyFrame).mockResolvedValueOnce({ note });
      const first = JSON.parse(await productionGenerateShotTool.run({ compositionId: ID }, context));
      expect(first.shots[0].problem).toBe(note);
      const standIn = current().shots[0]!.clipFileId;
      expect(standIn).toBeDefined();

      vi.mocked(local.keyFrame).mockResolvedValueOnce({ note });
      await productionGenerateShotTool.run({ compositionId: ID }, context);
      expect(requests).toHaveLength(1);
      expect(current().shots[0]!.clipFileId).toBe(standIn);

      const third = JSON.parse(await productionGenerateShotTool.run({ compositionId: ID }, context));
      expect(third.shots[0].problem).toBeUndefined();
      expect(requests).toHaveLength(2);
      expect(requests[1]).toMatchObject({ inputPath: `/tmp/work/input-${TAKE}` });
      const replaced = current().shots[0]!.clipFileId;
      expect(replaced).not.toBe(standIn);

      await productionGenerateShotTool.run({ compositionId: ID }, context);
      expect(requests).toHaveLength(2);
      expect(current().shots[0]!.clipFileId).toBe(replaced);
    });

    it('retries a stand-in while another shot keeps the same Director call pending', async () => {
      const { client, context, current, local, requests } = withLocal(
        composition({
          shots: [shot({ fileIds: [TAKE], chosenFileId: TAKE }), shot({ id: 'shot-2' })],
        }),
        { clips: 'local' }
      );
      const active = { ...context, sessionId: 'stand-in-with-pending-take' };
      const input = { compositionId: ID };
      const note = 'its chosen image is not downloadable yet.';
      vi.mocked(local.keyFrame).mockResolvedValueOnce({ note }).mockResolvedValueOnce({ note });
      client.runAction.mockResolvedValueOnce({ status: 'pending' }).mockResolvedValueOnce({ status: 'pending' });

      expect(JSON.parse(await productionGenerateShotTool.run(input, active)).pending).toBe(true);
      const standIn = current().shots[0]!.clipFileId;
      expect(standIn).toBeDefined();
      expect(JSON.parse(await productionGenerateShotTool.run(input, active)).pending).toBe(true);
      expect(current().shots[0]!.clipFileId).toBe(standIn);

      await productionGenerateShotTool.run(input, active);
      expect(current().shots[0]!.clipFileId).not.toBe(standIn);
      expect(requests.filter(request => request.shotId === 'shot-1')).toMatchObject([
        { shotId: 'shot-1' },
        { inputPath: `/tmp/work/input-${TAKE}` },
      ]);
    });

    it('still asks for the steps left on the cloud, and names only those', async () => {
      const { client, context } = withLocal(composition({ shots: [shot()] }), { clips: 'local' });
      expect(await productionGenerateShotTool.needsApproval?.({ compositionId: ID }, context)).toBe(true);
      const prompt = await productionGenerateShotTool.approval?.({ compositionId: ID }, context);
      expect(prompt?.detail).toMatch(/^Make takes for 1 shot\(s\) for this production/);
      await productionGenerateShotTool.run({ compositionId: ID }, context);
      expect(client.runAction.mock.calls.map(([, request]) => request.action.kind)).toEqual(['regenerate_shot']);
    });

    it('makes takes locally but never sends a local take to the server to animate with credits', async () => {
      const { client, context, current } = withLocal(composition({ shots: [shot()] }), { images: 'local' });
      expect(await productionGenerateShotTool.needsApproval?.({ compositionId: ID }, context)).toBe(false);
      const result = JSON.parse(await productionGenerateShotTool.run({ compositionId: ID }, context));
      expect(client.runAction).not.toHaveBeenCalled();
      expect(current().shots[0]?.chosenFileId).toMatch(/^local_/);
      expect(result.shots[0].problem).toMatch(/cannot be animated with credits/);
    });

    it('keeps a free Direct call free after a concurrent edit', async () => {
      const localTake = `local_${'1'.repeat(32)}.png`;
      const { client, context } = withLocal(
        composition({ shots: [shot({ fileIds: [localTake], chosenFileId: localTake })] }),
        { images: 'local' }
      );
      const input = { compositionId: ID };
      expect(await productionGenerateShotTool.needsApproval?.(input, context)).toBe(false);
      client.get.mockResolvedValue(composition({ shots: [shot({ fileIds: [TAKE], chosenFileId: TAKE })] }));
      const result = JSON.parse(await productionGenerateShotTool.run(input, context));
      expect(client.runAction).not.toHaveBeenCalled();
      expect(result.shots[0].problem).toMatch(/Run this step again to approve credits/);
    });

    it('asks before animating a credits take picked over a local one', async () => {
      const localTake = `local_${'1'.repeat(32)}.png`;
      const { client, context } = withLocal(
        composition({ shots: [shot({ fileIds: [localTake, TAKE], chosenFileId: localTake })] }),
        { images: 'local' }
      );
      const input = { compositionId: ID, chosenTakes: [{ shotId: 'shot-1', fileId: TAKE }] };
      expect(await productionGenerateShotTool.needsApproval?.(input, context)).toBe(true);
      await productionGenerateShotTool.run(input, context);
      expect(client.runAction.mock.calls.map(([, request]) => request.action.kind)).toEqual(['animate_shot']);
    });

    it('asks before a local retake, since a failed one leaves the credits take to animate', async () => {
      const { client, context } = withLocal(
        composition({ shots: [shot({ fileIds: [TAKE], chosenFileId: TAKE })] }),
        { images: 'local' },
        request => request.step === 'images'
      );
      const input = { compositionId: ID, retake: true };
      expect(await productionGenerateShotTool.needsApproval?.(input, context)).toBe(true);
      await productionGenerateShotTool.run(input, context);
      expect(client.runAction.mock.calls.map(([, request]) => request.action.kind)).toEqual(['animate_shot']);
    });

    it('reports a failed local shot and carries on with the others', async () => {
      const { context, current } = withLocal(
        composition({ shots: [shot(), shot({ id: 'shot-2', prompt: 'a road at dusk' })] }),
        { images: 'local' },
        request => request.shotId === 'shot-1'
      );
      const result = JSON.parse(await productionGenerateShotTool.run({ compositionId: ID, animate: false }, context));
      expect(result.shots[0].problem).toMatch(/take failed: render crashed/);
      expect(current().shots[1]?.chosenFileId).toBeDefined();
    });

    it('places local voiceover under its shot with no runAction call', async () => {
      const { client, context, current, requests } = withLocal(
        composition({ shots: [shot({ voiceLine: 'Run free' }), shot({ id: 'shot-2', prompt: 'a road at dusk' })] }),
        { voiceover: 'local' }
      );
      expect(await productionAddAudioTool.needsApproval?.({ compositionId: ID }, context)).toBe(false);
      const result = JSON.parse(await productionAddAudioTool.run({ compositionId: ID }, context));
      expect(client.runAction).not.toHaveBeenCalled();
      expect(requests).toEqual([expect.objectContaining({ step: 'voiceover', shotId: 'shot-1', line: 'Run free' })]);
      expect(result.added).toEqual({ voiceover: true });
      const voice = current().timeline.tracks.find(track => track.id === 'director-voice');
      expect(voice?.clips).toEqual([expect.objectContaining({ id: 'shot-1-voice', startMs: 200, durationMs: 2000 })]);
    });

    it('passes the chosen Kokoro voice to the local voiceover request', async () => {
      const { context, requests, local } = withLocal(composition({ shots: [shot({ voiceLine: 'Run free' })] }), {
        voiceover: 'local',
      });
      local.voice = 'bf_emma';
      await productionAddAudioTool.run({ compositionId: ID }, context);
      expect(requests[0]?.options).toEqual({ voice: 'bf_emma' });
    });

    it('sends no voice option when none was chosen', async () => {
      const { context, requests } = withLocal(composition({ shots: [shot({ voiceLine: 'Run free' })] }), {
        voiceover: 'local',
      });
      await productionAddAudioTool.run({ compositionId: ID }, context);
      expect(requests[0]?.options).toBeUndefined();
    });

    it('asks for credits when a new pick drops a clip that the cloud animates again', async () => {
      const other = 'd'.repeat(24);
      const { context } = withLocal(
        composition({ shots: [shot({ fileIds: [TAKE, other, CLIP], chosenFileId: TAKE, clipFileId: CLIP })] }),
        { music: 'local' }
      );
      const input = { compositionId: ID, chosenTakes: [{ shotId: 'shot-1', fileId: other }] };
      expect(await productionGenerateShotTool.needsApproval?.(input, context)).toBe(true);
      const prompt = await productionGenerateShotTool.approval?.(input, context);
      expect(prompt?.detail).toMatch(/animate up to 1 clip/);
    });

    it('lays a local music bed alone at the fuller level, and under a local voiceover at the lower one', async () => {
      const alone = withLocal(composition({ shots: [shot()] }), { music: 'local' });
      await productionAddAudioTool.run({ compositionId: ID, music: { prompt: 'calm' } }, alone.context);
      const bed = alone.current().timeline.tracks.find(track => track.id === 'director-music');
      expect(bed?.clips).toEqual([
        expect.objectContaining({
          id: 'music-bed',
          startMs: 0,
          durationMs: 4000,
          volume: 0.8,
          fadeInMs: 300,
          fadeOutMs: 1000,
        }),
      ]);
      const voiced = withLocal(composition({ shots: [shot({ voiceLine: 'Go' })] }), {
        music: 'local',
        voiceover: 'local',
      });
      await productionAddAudioTool.run({ compositionId: ID, music: { prompt: 'calm' } }, voiced.context);
      const under = voiced.current().timeline.tracks.find(track => track.id === 'director-music');
      expect(under?.clips).toEqual([expect.objectContaining({ id: 'music-bed', volume: 0.35 })]);
    });

    it('places a local sound effect at its shot start as a short accent', async () => {
      const { context, current, requests } = withLocal(composition({ shots: [shot({ durationMs: 8000 })] }), {
        soundEffects: 'local',
      });
      await productionAddAudioTool.run(
        { compositionId: ID, voiceover: false, soundEffects: [{ shotId: 'shot-1', prompt: 'whoosh' }] },
        context
      );
      expect(requests).toEqual([expect.objectContaining({ step: 'soundEffects', durationSeconds: 2 })]);
      const sfx = current().timeline.tracks.find(track => track.id === 'director-sfx');
      expect(sfx?.clips).toEqual([expect.objectContaining({ id: 'shot-1-sfx', startMs: 0, durationMs: 2000 })]);
    });

    it('asks for credits only for the audio left on the cloud, and runs only that in the cloud', async () => {
      const { client, context, requests } = withLocal(composition({ shots: [shot({ voiceLine: 'Go' })] }), {
        voiceover: 'local',
      });
      const input = { compositionId: ID, music: { prompt: 'calm' } };
      expect(await productionAddAudioTool.needsApproval?.(input, context)).toBe(true);
      const prompt = await productionAddAudioTool.approval?.(input, context);
      expect(prompt?.detail).toMatch(/^Make music for this production/);
      await productionAddAudioTool.run(input, context);
      expect(client.runAction.mock.calls.map(([, request]) => request.action.kind)).toEqual(['change_music']);
      expect(requests.map(request => request.step)).toEqual(['voiceover']);
    });

    it('rethrows when the turn is stopped mid-render', async () => {
      const controller = new AbortController();
      const { context } = withLocal(composition({ shots: [shot()] }), { images: 'local' }, () => {
        controller.abort();
        return true;
      });
      const stopped = { ...context, signal: controller.signal } as ToolContext;
      await expect(productionGenerateShotTool.run({ compositionId: ID, animate: false }, stopped)).rejects.toThrow();
    });

    it.each([
      ['take', { images: 'local' }, productionGenerateShotTool, { compositionId: ID, animate: false }],
      ['voiceover', { voiceover: 'local' }, productionAddAudioTool, { compositionId: ID }],
    ] as const)(
      'leaves the production untouched when Stop lands while the %s is being kept',
      async (_label, modes, tool, input) => {
        const controller = new AbortController();
        const { client, context, local } = withLocal(composition({ shots: [shot({ voiceLine: 'Go' })] }), modes);
        let finishUpload: (id: string) => void = () => undefined;
        vi.mocked(local.keep).mockImplementationOnce(() => new Promise<string>(resolve => (finishUpload = resolve)));
        const stopped = { ...context, signal: controller.signal } as ToolContext;
        const run = tool.run(input, stopped);
        await vi.waitFor(() => expect(local.keep).toHaveBeenCalled());
        controller.abort();
        finishUpload(TAKE);
        await expect(run).rejects.toThrow();
        expect(client.updateContent).not.toHaveBeenCalled();
      }
    );
  });

  it('lays out the cut from each shot picture with captions', async () => {
    const { current, context } = harness(
      composition({ shots: [shot({ fileIds: [TAKE, CLIP], chosenFileId: TAKE, clipFileId: CLIP, voiceLine: 'Go' })] })
    );
    const result = JSON.parse(await productionAssembleTool.run({ compositionId: ID }, context));
    expect(result).toMatchObject({ clips: 1, captions: 1, stills: [] });
    const video = current().timeline.tracks.find(track => track.id === 'director-video');
    expect(video?.clips[0]).toMatchObject({ fileId: CLIP, startMs: 0, durationMs: 4000 });
  });
});

describe('production_generate_shot with scenes the director wrote', () => {
  const authored = (has: boolean) => {
    const { local } = fakeLocal({ clips: 'local' });
    const { context, client } = harness(composition({ shots: [shot()] }));
    local.scenes = {
      has: async () => has,
      prepare: async () => ({ reason: 'no scene was written for this shot.' }),
    } as unknown as LocalProductionContext['scenes'];
    return { client, context: { ...context, production: { ...context.production!, local } } as ToolContext };
  };

  it('asks for credits only for a shot that has no scene', async () => {
    expect(await productionGenerateShotTool.needsApproval!({ compositionId: ID }, authored(true).context)).toBe(false);
    expect(await productionGenerateShotTool.needsApproval!({ compositionId: ID }, authored(false).context)).toBe(true);
  });

  it('reports a plain layout clip and asks the director to tell the user', async () => {
    const { local } = fakeLocal({ images: 'local', clips: 'local' });
    const { context } = harness(composition({ shots: [shot()] }));
    local.keyFrame = vi.fn(async () => ({}));
    local.scenesOff = 'no project folder is linked.';
    const said = JSON.parse(
      await productionGenerateShotTool.run({ compositionId: ID }, {
        ...context,
        production: { ...context.production!, local },
      } as ToolContext)
    ) as { shots: { template?: string }[]; next: string };
    expect(said.shots[0]!.template).toMatch(/plain layout: no project folder is linked/);
    expect(said.next).toMatch(/Tell the user/);
  });
});
