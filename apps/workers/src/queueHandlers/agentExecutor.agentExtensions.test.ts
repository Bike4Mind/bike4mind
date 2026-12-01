import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { IOptiPlanState } from '@bike4mind/database';

const { order, tag } = vi.hoisted(() => {
  const order: string[] = [];
  const tag =
    (id: string) =>
    (tools: Record<string, unknown>, ...rest: unknown[]): Record<string, unknown> => {
      order.push(id);
      const state = rest.find(r => typeof r === 'object') as { seen?: string[] } | undefined;
      state?.seen?.push(id);
      return { ...tools, [id]: { name: id, implementation: () => ({}) } };
    };
  return { order, tag };
});

vi.mock('@bike4mind/server-utils/premium-generated/premiumAgentExtensions.generated', () => ({
  premiumAgentExtensions: [{ toolMapGuards: [{ id: 'fixture-guard', priority: 10, apply: tag('fixture-guard') }] }],
}));

import {
  createExecutorAgentExtensions,
  executorAgentExtensions,
  type ExecutorToolMap,
} from './agentExecutor.agentExtensions';

const logger = { info: vi.fn(), warn: vi.fn() };

describe('executor agent extensions', () => {
  beforeEach(() => {
    order.length = 0;
    vi.clearAllMocks();
  });

  it('registers no guard and no profile with no contributions', () => {
    expect(createExecutorAgentExtensions([]).list()).toEqual({ surfaceProfiles: [], toolMapGuards: [] });
  });

  it('resolves a contributed surface profile and nothing for an unclaimed surface', () => {
    const profile = {
      id: 'synthetic:fixture-profile',
      name: 'Fixture',
      allowedTools: ['tool_a'],
      deniedTools: [],
      maxIterations: { quick: 1, medium: 2, very_thorough: 3 },
      defaultThoroughness: 'medium' as const,
      isSynthetic: true,
    };
    const registry = createExecutorAgentExtensions([
      { surfaceProfiles: [{ id: profile.id, surface: 'fixture-surface', build: () => profile }] },
    ]);
    const ctx = { executionId: 'e', logger, contributedToolNames: ['tool_a'] };
    expect(registry.resolveSurfaceProfile('fixture-surface', ctx)).toEqual(profile);
    expect(registry.resolveSurfaceProfile('unclaimed-surface', ctx)).toBeUndefined();
  });

  it('wraps contributed guards in priority order over one shared run state', () => {
    const runState = { seen: [] as string[] } as unknown as IOptiPlanState & { seen: string[] };
    const registry = createExecutorAgentExtensions([
      {
        toolMapGuards: [
          { id: 'outer', priority: 20, apply: tag('outer') as never },
          { id: 'inner', priority: 10, apply: tag('inner') as never },
        ],
      },
    ]);
    const out = registry.applyToolMapGuards({} as ExecutorToolMap, { executionId: 'e', logger, runState });
    expect(order).toEqual(['inner', 'outer']);
    expect(runState.seen).toEqual(['inner', 'outer']);
    expect(Object.keys(out)).toEqual(['inner', 'outer']);
  });

  it('drops a contributed guard whose id collides with an earlier one', () => {
    const warn = vi.fn();
    const registry = createExecutorAgentExtensions(
      [
        {
          toolMapGuards: [
            { id: 'fixture-guard', priority: 10, apply: tag('fixture-guard') as never },
            { id: 'fixture-guard', priority: 20, apply: tag('impostor') as never },
          ],
        },
      ],
      { warn }
    );
    expect(warn).toHaveBeenCalledTimes(1);
    registry.applyToolMapGuards({} as ExecutorToolMap, { executionId: 'e', logger, runState: {} as IOptiPlanState });
    expect(order).toEqual(['fixture-guard']);
  });

  it.each([
    null,
    false,
    { name: 'fixture', implementation: 'not-callable' },
    { name: 42, implementation: () => ({}) },
    { name: 'fixture', implementation: () => ({}), artifactType: false },
  ])('skips malformed contributed tool definitions (%s)', malformed => {
    const original = { fixture: { name: 'fixture', implementation: vi.fn() } };
    const registry = createExecutorAgentExtensions([
      { toolMapGuards: [{ id: 'invalid-tool', priority: 1, apply: () => ({ fixture: malformed }) as never }] },
    ]);

    const result = registry.applyToolMapGuards(original, {
      executionId: 'e',
      logger,
      runState: {} as IOptiPlanState,
    });

    expect(result.fixture).toBe(original.fixture);
    expect(order).toEqual([]);
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('returned no tool map'), {
      id: 'invalid-tool',
    });
  });

  it('accepts a valid contributed tool wrapper', () => {
    const original = { fixture: { name: 'fixture', implementation: vi.fn() } };
    const wrapped = { ...original.fixture, implementation: vi.fn() };
    const registry = createExecutorAgentExtensions([
      { toolMapGuards: [{ id: 'wrapper', priority: 1, apply: tools => ({ ...tools, fixture: wrapped }) }] },
    ]);

    const result = registry.applyToolMapGuards(original, {
      executionId: 'e',
      logger,
      runState: {} as IOptiPlanState,
    });

    expect(result.fixture).toBe(wrapped);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('builds the shared registry from the generated contributions', () => {
    expect(executorAgentExtensions.list().toolMapGuards).toEqual([
      { id: 'fixture-guard', priority: 10, source: 'contribution' },
    ]);
  });

  it('is frozen after construction', () => {
    const registry = createExecutorAgentExtensions([]);
    expect(() => registry.registerContribution({ toolMapGuards: [] })).toThrow(/frozen/);
    expect(() => registry.registerToolMapGuard({ id: 'late', priority: 1, apply: t => t }, 'contribution')).toThrow(
      /frozen/
    );
  });
});
