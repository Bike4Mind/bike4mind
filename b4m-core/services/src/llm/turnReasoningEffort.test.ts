import { describe, expect, it, vi } from 'vitest';
import type { ModelInfo } from '@bike4mind/common';

const efforts = vi.hoisted(() => ({ list: [] as string[] }));
vi.mock('@bike4mind/llm-adapters', () => ({ reasoningEffortsFor: () => efforts.list }));

import { turnReasoningEffort } from './turnReasoningEffort';

const modelInfo = { id: 'm' } as ModelInfo;

describe('turnReasoningEffort', () => {
  it('runs a voice turn at the lowest effort the model honours, over the user preference', () => {
    efforts.list = ['none', 'low', 'medium', 'high'];
    expect(turnReasoningEffort({ inputMode: 'voice', userPreference: 'high', modelInfo })).toBe('none');
  });

  it('falls back to the user preference on a voice turn when the model takes no effort', () => {
    efforts.list = [];
    expect(turnReasoningEffort({ inputMode: 'voice', userPreference: 'medium', modelInfo })).toBe('medium');
  });

  it('keeps the user preference on a typed turn and leaves auto to the classifier', () => {
    efforts.list = ['low', 'medium', 'high'];
    expect(turnReasoningEffort({ inputMode: undefined, userPreference: 'high', modelInfo })).toBe('high');
    expect(turnReasoningEffort({ inputMode: undefined, userPreference: 'auto', modelInfo })).toBeUndefined();
  });
});
