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

const ID = 'a'.repeat(24);
const TAKE = 'b'.repeat(24);
const CLIP = 'c'.repeat(24);

function composition(overrides: Partial<ProductionComposition> = {}): ProductionComposition {
  return {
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
