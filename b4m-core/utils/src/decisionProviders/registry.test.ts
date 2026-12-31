import { describe, expect, it } from 'vitest';
import { OpenAiDecisionProvider } from './openaiDecisions/OpenAiDecisionProvider';
import { createDecisionProviderRegistry } from './registry';
import { SystemOneDecisionProvider } from './systemOne/SystemOneDecisionProvider';
import { TestDecisionProvider } from './test/TestDecisionProvider';
import type { DecisionProvider } from './types';

describe('createDecisionProviderRegistry', () => {
  it('routes each catalog model to the adapter for its protocol', () => {
    const registry = createDecisionProviderRegistry([new TestDecisionProvider(), new OpenAiDecisionProvider()]);
    expect(registry.forModel('gpt-6-luna')?.id).toBe('openaiDecisions');
    expect(registry.forModel('test-decisions')?.id).toBe('test');
  });

  it('routes both Jev models and both SubQ Snap models to the one systemOne adapter', () => {
    const registry = createDecisionProviderRegistry([new SystemOneDecisionProvider({})]);
    for (const model of ['jev-1.13.0', 'jev-latest', 'subq-snap-1.3', 'subq-snap-latest'] as const) {
      expect(registry.forModel(model)?.id).toBe('systemOne');
    }
  });

  it('leaves the models of a disabled systemOne vendor unserved and keeps the other vendor', () => {
    const registry = createDecisionProviderRegistry([new SystemOneDecisionProvider({ typesafe: null })]);
    expect(registry.forModel('jev-1.13.0')).toBeUndefined();
    expect(registry.forModel('jev-latest')).toBeUndefined();
    expect(registry.forModel('subq-snap-latest')?.id).toBe('systemOne');
    expect(registry.models()).toEqual(['subq-snap-1.3', 'subq-snap-latest']);
  });

  it('rejects an adapter that disables a model it also serves, or one another protocol owns', () => {
    const both: DecisionProvider = {
      id: 'systemOne',
      models: ['jev-1.13.0', 'jev-latest', 'subq-snap-1.3', 'subq-snap-latest'],
      disabledModels: ['jev-latest'],
      decide: async () => ({}) as never,
    };
    const foreign: DecisionProvider = {
      id: 'systemOne',
      models: ['jev-1.13.0', 'jev-latest', 'subq-snap-1.3', 'subq-snap-latest'],
      disabledModels: ['gpt-6-luna'],
      decide: async () => ({}) as never,
    };
    expect(() => createDecisionProviderRegistry([both])).toThrow(/both served and disabled/);
    expect(() => createDecisionProviderRegistry([foreign])).toThrow(/assigns elsewhere/);
  });

  it('leaves a model unserved when its adapter is not registered', () => {
    expect(createDecisionProviderRegistry([new OpenAiDecisionProvider()]).forModel('test-decisions')).toBeUndefined();
  });

  it('rejects a duplicate adapter', () => {
    expect(() => createDecisionProviderRegistry([new OpenAiDecisionProvider(), new OpenAiDecisionProvider()])).toThrow(
      /duplicate/
    );
  });

  it('rejects an adapter that claims a model the catalog assigns elsewhere, or drops one of its own', () => {
    const claimsOther: DecisionProvider = {
      id: 'test',
      models: ['test-decisions', 'gpt-6-luna'],
      decide: async () => ({}) as never,
    };
    const dropsOwn: DecisionProvider = { id: 'openaiDecisions', models: [], decide: async () => ({}) as never };
    expect(() => createDecisionProviderRegistry([claimsOther])).toThrow(/catalog assigns/);
    expect(() => createDecisionProviderRegistry([dropsOwn])).toThrow(/does not list/);
  });
});
