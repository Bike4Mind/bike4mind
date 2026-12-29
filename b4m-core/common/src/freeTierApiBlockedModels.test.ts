import { describe, expect, it } from 'vitest';
import {
  FreeTierApiBlockedModelsSchema,
  isFreeTierApiBlockedModel,
  matchesBlockedModelEntry,
} from './freeTierApiBlockedModels';
import { ChatModels } from './models';
import { settingsMap } from './schemas/settings';

const { defaultValue, schema } = settingsMap.freeTierApiBlockedModels;

describe('the default blocked list', () => {
  it.each([
    ChatModels.CLAUDE_FABLE_5,
    ChatModels.CLAUDE_FABLE_5_1,
    ChatModels.CLAUDE_FABLE_5_2,
    ChatModels.CLAUDE_FABLE_5_BEDROCK,
    ChatModels.CLAUDE_FABLE_5_1_BEDROCK,
    ChatModels.GPT6_2_ASTRA,
    'us.anthropic.claude-fable-5',
    'anthropic.claude-fable-5',
    'claude-fable-9',
    'claude-mythos-6-20270101',
    'gpt-7-astra',
    'gpt-7-astra-2027-01-01',
  ])('blocks %s', id => {
    expect(isFreeTierApiBlockedModel(id, defaultValue ?? [])).toBe(true);
  });

  it('blocks only the named families among current models', () => {
    const blocked = Object.values(ChatModels).filter(id => isFreeTierApiBlockedModel(id, defaultValue ?? []));
    expect(blocked.filter(id => !/fable|mythos|astra/.test(id))).toEqual([]);
    expect(blocked).toHaveLength(Object.values(ChatModels).filter(id => /fable|mythos|astra/.test(id)).length);
  });
});

describe('matchesBlockedModelEntry', () => {
  it.each([
    ['claude-opus-5', 'claude-opus-*', true],
    ['global.anthropic.claude-opus-5', 'claude-opus-*', true],
    ['global.anthropic.claude-opus-5', 'global.anthropic.claude-opus-5', true],
    ['claude-opus-5', 'global.anthropic.claude-opus-5', false],
    ['CLAUDE-Opus-5', 'claude-OPUS-*', true],
    ['GLOBAL.Anthropic.claude-opus-5', 'claude-opus-*', true],
    ['claude-opus', 'claude-opus-*', false],
    ['my-claude-opus-5', 'claude-opus-*', false],
    ['gpt-6-astra-mini', 'gpt-*-astra', false],
    ['gpt-6-astra-mini', 'gpt-*-astra*', true],
    ['gpt-astra', 'gpt-*-astra', false],
    ['a-b-b-c', 'a*b*b*c', true],
    ['a-b-c', 'a*b*b*c', false],
    ['aba', 'aba*aba', false],
    ['x-mini', '*-mini', true],
    ['gpt-6.2-sol', 'gpt-6.2-sol', true],
    ['gpt-6x2-sol', 'gpt-6.2-sol', false],
    ['gpt-6.2-sol', 'gpt-6.2', false],
    ['gpt-(6)+', 'gpt-(6)+', true],
    ['claude-opus-5', '', false],
  ])('%s against %s: %s', (id, entry, expected) => {
    expect(matchesBlockedModelEntry(id, entry)).toBe(expected);
  });
});

describe('FreeTierApiBlockedModelsSchema', () => {
  it('trims, and drops blanks and duplicates in any case', () => {
    expect(FreeTierApiBlockedModelsSchema.parse([' claude-opus-* ', '', '  ', 'Claude-Opus-*', 'gpt-7'])).toEqual([
      'claude-opus-*',
      'gpt-7',
    ]);
  });

  it.each(['*', '**', ' * ', 'claude opus', 'a\tb'])('refuses %j', entry => {
    expect(FreeTierApiBlockedModelsSchema.safeParse([entry]).success).toBe(false);
  });

  it('accepts an empty list and a value stored as a JSON string', () => {
    expect(schema.parse('[]')).toEqual([]);
    expect(schema.parse('["gpt-7"]')).toEqual(['gpt-7']);
  });
});
