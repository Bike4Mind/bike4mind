// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { TUTORIAL_MARKER_TYPE } from '@bike4mind/common';
import { promptTurnState } from './promptTurn';
import type { TutorialQuest } from './types';

const step = { turn: 1, prompt: 'Make it firmer.' };
const marked = (status: string, turn = 1): TutorialQuest => ({
  id: `m${turn}`,
  prompt: step.prompt,
  status,
  uiSideEffects: [{ type: TUTORIAL_MARKER_TYPE, payload: { moduleId: 'demo', turn } }],
});

describe('promptTurnState', () => {
  it('reads unsent with no copy of the prompt', () => {
    expect(promptTurnState(step, [])).toBe('unsent');
  });

  it('reads sending while a copy is in flight', () => {
    expect(promptTurnState(step, [{ id: 'q', prompt: 'make it  FIRMER.', status: 'running' }])).toBe('sending');
    expect(promptTurnState(step, [{ id: 'q', prompt: step.prompt }])).toBe('sending');
    expect(promptTurnState(step, [marked('running')])).toBe('sending');
  });

  it('reads answered once the recorded reply lands', () => {
    expect(promptTurnState(step, [marked('done')])).toBe('answered');
  });

  it('reads failed when a refused send settled as an error bubble', () => {
    const refused = { id: 'optimistic-quest-s1', prompt: step.prompt, status: 'done', _optimistic: true };
    expect(promptTurnState(step, [refused])).toBe('failed');
  });

  it('reads sending when the prompt is sent again after a failure', () => {
    const failed = { id: 'a', prompt: step.prompt, status: 'stopped' };
    expect(promptTurnState(step, [failed, { id: 'b', prompt: step.prompt, status: 'running' }])).toBe('sending');
  });

  it('ignores the recorded reply of another turn', () => {
    expect(promptTurnState(step, [marked('done', 0)])).toBe('unsent');
  });
});
