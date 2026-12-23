import { describe, expect, it } from 'vitest';
import { PRODUCTION_ACTION_SFX_MAX, PRODUCTION_ACTION_TAKES, type StudioShot } from '@bike4mind/common';
import { ProductionActionRefusal, UNEXPECTED_FAULT_MESSAGE, readToolResult, toolCallFor } from './productionActions';

const ID = 'c'.repeat(24);
const TAKE = 'a'.repeat(24);

const shot = (overrides: Partial<StudioShot> = {}): StudioShot => ({
  id: 'shot-1',
  title: 'Hook',
  fileIds: [],
  prompt: 'A bottle on a table',
  ...overrides,
});

const composition = (shots: StudioShot[], brief = {}) => ({ id: ID, brief, shots });

describe('toolCallFor', () => {
  it('regenerates only the named shot, keeping its pick', () => {
    const call = toolCallFor({ kind: 'regenerate_shot', shotId: 'shot-1' }, composition([shot()]));
    expect(call).toEqual({
      tool: 'production_generate_shot',
      args: {
        compositionId: ID,
        shotIds: ['shot-1'],
        retake: true,
        takesPerShot: PRODUCTION_ACTION_TAKES,
        animate: false,
      },
    });
  });

  it('refuses to regenerate a shot with no prompt or a shot that is gone', () => {
    expect(() =>
      toolCallFor({ kind: 'regenerate_shot', shotId: 'shot-1' }, composition([shot({ prompt: undefined })]))
    ).toThrow(ProductionActionRefusal);
    expect(() => toolCallFor({ kind: 'regenerate_shot', shotId: 'gone' }, composition([shot()]))).toThrow(
      ProductionActionRefusal
    );
  });

  it('animates the chosen take again without re-picking it, so the old clip stays until the new one lands', () => {
    const animated = composition([shot({ fileIds: [TAKE], chosenFileId: TAKE })]);
    const call = toolCallFor({ kind: 'animate_shot', shotId: 'shot-1' }, animated);
    expect(call.args).toEqual({ compositionId: ID, shotIds: ['shot-1'], animate: true, reanimate: true });
  });

  it('refuses to animate a take kept only on the desktop that made it', () => {
    const local = `local_${'1'.repeat(32)}.png`;
    const animated = composition([shot({ fileIds: [local], chosenFileId: local })]);
    expect(() => toolCallFor({ kind: 'animate_shot', shotId: 'shot-1' }, animated)).toThrow(
      'only on the computer that made it'
    );
  });

  it('refuses to animate a shot with no chosen take', () => {
    expect(() => toolCallFor({ kind: 'animate_shot', shotId: 'shot-1' }, composition([shot()]))).toThrow(
      'Choose a take'
    );
  });

  it('replaces only the voiceover, and refuses when no shot has a line', () => {
    const call = toolCallFor({ kind: 'regenerate_voiceover' }, composition([shot({ voiceLine: 'Hi.' })]));
    expect(call).toEqual({
      tool: 'production_add_audio',
      args: { compositionId: ID, voiceover: true, replace: ['voiceover'] },
    });
    expect(() => toolCallFor({ kind: 'regenerate_voiceover' }, composition([shot()]))).toThrow(ProductionActionRefusal);
  });

  it('makes a music prompt from the brief and replaces only the music', () => {
    const call = toolCallFor(
      { kind: 'change_music' },
      composition([shot()], { tone: 'wistful', summary: 'a spring sale' })
    );
    expect(call.args).toMatchObject({ voiceover: false, replace: ['music'] });
    expect((call.args.music as { prompt: string }).prompt).toContain('wistful');
    expect((call.args.music as { prompt: string }).prompt).toContain('a spring sale');
  });

  it('asks for one sound effect per shot, up to the tool cap', () => {
    const shots = Array.from({ length: PRODUCTION_ACTION_SFX_MAX + 3 }, (_, index) => shot({ id: `shot-${index}` }));
    const call = toolCallFor({ kind: 'add_sound_effects' }, composition(shots));
    expect(call.args).toMatchObject({ voiceover: false, replace: ['soundEffects'] });
    expect(call.args.soundEffects).toHaveLength(PRODUCTION_ACTION_SFX_MAX);
  });

  it('refuses audio for a production with no shots', () => {
    expect(() => toolCallFor({ kind: 'change_music' }, composition([]))).toThrow(ProductionActionRefusal);
  });
});

describe('readToolResult', () => {
  it('reads pending, done and the problems worth showing', () => {
    expect(readToolResult(JSON.stringify({ pending: true }))).toEqual({ status: 'pending' });
    expect(readToolResult(JSON.stringify({ shots: [{ id: 'shot-1' }] }))).toEqual({ status: 'done' });
    expect(readToolResult(JSON.stringify({ shots: [{ problem: 'takes failed' }], notes: ['music failed'] }))).toEqual({
      status: 'done',
      message: 'takes failed music failed',
    });
  });

  it('turns a tool error string into a refusal', () => {
    expect(() => readToolResult('Error: the production has no shots')).toThrow('the production has no shots');
  });

  it('hides the internal detail and model instruction of an unexpected fault', () => {
    const raw =
      'Error: this step failed unexpectedly (connection reset by db-7). Tell the user what this step was and that it failed.';
    expect(() => readToolResult(raw)).toThrow(UNEXPECTED_FAULT_MESSAGE);
    expect(() => readToolResult(raw)).not.toThrow(/db-7|Tell the user/);
  });
});
