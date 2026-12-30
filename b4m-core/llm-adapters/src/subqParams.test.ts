import { ChatModels, NO_TEMPERATURE_MODELS } from '@bike4mind/common';
import { describe, expect, it } from 'vitest';
import { SubqBackend } from './subqBackend';
import {
  SUBQ_MIN_MAX_TOKENS,
  SUBQ_MODELS,
  isSubqEncryptedReasoning,
  subqMaxTokens,
  subqReasoningParams,
  subqSamplingParams,
  subqStopSequences,
  subqToolChoice,
  toSubqEffort,
} from './subqParams';

const SAVANT = ChatModels.SUBQ_SAVANT_1_5;

describe('SUBQ_MODELS', () => {
  it('matches the adapter table exactly, with no -latest alias', async () => {
    const ids = (await new SubqBackend('k').getModelInfo()).map(m => m.id);
    expect([...SUBQ_MODELS].sort()).toEqual([...ids].sort());
    expect(ids).not.toContain('subq-savant-latest');
  });

  it('pins temperature on every Savant id, since anything but 1 is a 400', () => {
    for (const id of SUBQ_MODELS) expect(NO_TEMPERATURE_MODELS.has(id)).toBe(true);
  });
});

describe('toSubqEffort', () => {
  it.each([
    ['none', 'low'],
    ['minimal', 'low'],
    ['low', 'low'],
    ['medium', 'high'],
    ['high', 'high'],
    ['xhigh', 'max'],
  ] as const)('maps %s to %s', (effort, expected) => {
    expect(toSubqEffort(effort)).toBe(expected);
  });

  it('leaves an unset effort unset', () => {
    expect(toSubqEffort(undefined)).toBeUndefined();
  });
});

describe('subqReasoningParams', () => {
  it('sends the mapped effort', () => {
    expect(subqReasoningParams(SAVANT, { reasoningEffort: 'xhigh' })).toEqual({ reasoning_effort: 'max' });
  });

  it("never sends 'none': reasoning cannot be turned off, so none runs at low", () => {
    expect(subqReasoningParams(SAVANT, { reasoningEffort: 'none' })).toEqual({ reasoning_effort: 'low' });
  });

  it('runs a thinking-off turn at low rather than at the default high', () => {
    expect(subqReasoningParams(SAVANT, { thinking: { enabled: false, budget_tokens: 0 } })).toEqual({
      reasoning_effort: 'low',
    });
  });

  it('lets an explicit effort win over thinking off', () => {
    expect(
      subqReasoningParams(SAVANT, { thinking: { enabled: false, budget_tokens: 0 }, reasoningEffort: 'high' })
    ).toEqual({ reasoning_effort: 'high' });
  });

  it("sends nothing by default, leaving SubQ's high", () => {
    expect(subqReasoningParams(SAVANT, {})).toEqual({});
    expect(subqReasoningParams(SAVANT, { thinking: { enabled: true, budget_tokens: 4000 } })).toEqual({});
  });

  it('sends nothing for a model that is not Savant', () => {
    expect(subqReasoningParams('gpt-6-luna', { reasoningEffort: 'high' })).toEqual({});
  });
});

describe('subqSamplingParams', () => {
  it('never sends temperature or n, and passes top_p and the penalties', () => {
    const params = subqSamplingParams({ topP: 0.9, presencePenalty: 0.1, frequencyPenalty: 0.2 });
    expect(params).toEqual({ top_p: 0.9, presence_penalty: 0.1, frequency_penalty: 0.2 });
    expect(params).not.toHaveProperty('temperature');
    expect(params).not.toHaveProperty('n');
  });
});

describe('subqMaxTokens', () => {
  it('raises a small budget to 16,000, since reasoning and answer share it', () => {
    expect(subqMaxTokens(4096)).toBe(SUBQ_MIN_MAX_TOKENS);
    expect(SUBQ_MIN_MAX_TOKENS).toBe(16_000);
  });

  it('keeps a larger budget and leaves an unset one unset', () => {
    expect(subqMaxTokens(64_000)).toBe(64_000);
    expect(subqMaxTokens(undefined)).toBeUndefined();
  });
});

describe('subqToolChoice', () => {
  it.each([
    ['auto', 'auto'],
    ['none', 'none'],
    ['required', 'auto'],
  ] as const)('maps %s to %s', (choice, expected) => {
    expect(subqToolChoice(choice)).toBe(expected);
  });

  it('degrades a forced named function to auto', () => {
    expect(subqToolChoice({ type: 'function', function: { name: 'lookup' } })).toBe('auto');
  });

  it('leaves an unset choice unset', () => {
    expect(subqToolChoice(undefined)).toBeUndefined();
  });
});

describe('subqStopSequences', () => {
  it('caps the list at four', () => {
    expect(subqStopSequences(['a', 'b', 'c', 'd', 'e'])).toEqual(['a', 'b', 'c', 'd']);
    expect(subqStopSequences('x')).toBe('x');
    expect(subqStopSequences(null)).toBeUndefined();
  });
});

describe('isSubqEncryptedReasoning', () => {
  it('recognizes the rt1. envelope only', () => {
    expect(isSubqEncryptedReasoning('rt1.prd1.abc')).toBe(true);
    expect(isSubqEncryptedReasoning('plain thinking')).toBe(false);
    expect(isSubqEncryptedReasoning(null)).toBe(false);
  });
});
