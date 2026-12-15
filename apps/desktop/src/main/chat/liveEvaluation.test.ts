import { describe, expect, it } from 'vitest';
import { DEFAULT_START_SET_MAX_TOKENS } from './DeferredToolsSetting';
import { effectiveEvaluationArms, evaluationConfigSchema, evaluationStages } from './liveEvaluation';

describe('effective evaluation arms', () => {
  it('skips unsupported loading/TTL duplicates but retains independent compaction for OpenAI', () => {
    const arms = effectiveEvaluationArms({ id: 'gpt-6.1-sol', name: 'Pinned model', backend: 'openai' });
    expect(arms).toMatchObject([
      { name: 'reference', deferred: false, skip: false },
      { name: 'deferred-zero', deferred: false, skip: true },
      { name: 'deferred-default', deferred: false, skip: true },
      { name: 'ttl-only', ttl: '5m', skip: true },
      { name: 'compaction-only', compact: true, skip: false },
    ]);
    expect(arms.filter(arm => !arm.skip)).toHaveLength(2);
  });

  it('does not treat an unknown backend as supporting deferral', () => {
    expect(effectiveEvaluationArms({ id: 'unknown', name: 'Unknown' }).filter(arm => !arm.skip)).toHaveLength(2);
  });

  it('offers both deferred start sets on a model that supports deferral', () => {
    const arms = effectiveEvaluationArms({ id: 'claude-opus-5-5', name: 'Opus', backend: 'anthropic' });
    const deferred = arms.filter(arm => arm.deferred && !arm.skip);
    expect(deferred.map(arm => [arm.name, arm.startSetMaxTokens])).toEqual([
      ['deferred-zero', 0],
      ['deferred-default', DEFAULT_START_SET_MAX_TOKENS],
    ]);
  });

  it('keeps pause, restart, compaction and tool replay independent', () => {
    const config = evaluationConfigSchema.parse({ version: 1, warm: false, longLoop: false, toolChange: false });
    expect(evaluationStages(config, false)).toEqual(['fresh']);
    expect(evaluationStages({ ...config, restart: true }, false)).toEqual(['fresh', 'process-restart', 'post-restart']);
    expect(evaluationStages({ ...config, pauseMs: 310_000 }, false)).toEqual(['fresh', 'ttl-pause', 'post-pause']);
    expect(evaluationStages(config, true)).toEqual(['fresh', 'compact', 'post-compact']);
    expect(evaluationStages({ ...config, toolChange: true }, false)).toEqual(['fresh', 'tool-change', 'tool-replay']);
  });

  it('refuses credential/model overrides and excessive loop depth', () => {
    expect(() => evaluationConfigSchema.parse({ version: 1, apiKey: 'not-a-key' })).toThrow();
    expect(() => evaluationConfigSchema.parse({ version: 1, model: 'opus' })).toThrow();
    expect(() => evaluationConfigSchema.parse({ version: 1, loopDepth: 1000 })).toThrow();
  });
});

describe('orchestration suite config', () => {
  const orchestration = { premiumModelId: 'premium', workerModelId: 'worker', spendCapUsd: 5 };

  it('keeps the controlled-cost defaults when no suite is named', () => {
    const parsed = evaluationConfigSchema.parse({ version: 1 });
    expect(parsed.suite).toBe('controlled-cost');
    expect(parsed.arms).toEqual(['reference', 'deferred-zero', 'ttl-only', 'compaction-only']);
    expect(parsed.orchestration).toBeUndefined();
  });

  it('requires the orchestration block, and only for the orchestration suite', () => {
    expect(evaluationConfigSchema.safeParse({ version: 1, suite: 'orchestration' }).success).toBe(false);
    expect(evaluationConfigSchema.safeParse({ version: 1, orchestration }).success).toBe(false);
    const parsed = evaluationConfigSchema.parse({ version: 1, suite: 'orchestration', orchestration });
    expect(parsed.orchestration).toMatchObject({ orchestrationArms: ['A', 'B', 'C'], repeats: 1, maxWorkers: 2 });
  });

  it('accepts one arm over a task subset, sizing the cell count from the tasks it runs', () => {
    const parsed = evaluationConfigSchema.parse({
      version: 1,
      suite: 'orchestration',
      orchestration: { ...orchestration, orchestrationArms: ['A'], tasks: ['fix-greeting'] },
    });
    expect(parsed.orchestration).toMatchObject({ orchestrationArms: ['A'], tasks: ['fix-greeting'] });
    // 3 arms x 2 temperatures x 5 repeats is over the request cap for the whole suite, not for two tasks.
    const fewTasks = { ...orchestration, repeats: 5, tasks: ['fix-greeting', 'word-counts'] };
    expect(
      evaluationConfigSchema.safeParse({ version: 1, suite: 'orchestration', orchestration: fewTasks }).success
    ).toBe(true);
  });

  it.each([
    ['no spend cap', { spendCapUsd: undefined }],
    ['a zero cap', { spendCapUsd: 0 }],
    ['a cap above the fixed ceiling', { spendCapUsd: 151 }],
    ['too many repeats', { repeats: 6 }],
    ['more cells than the request cap', { repeats: 5 }],
    ['too many workers', { maxWorkers: 5 }],
    ['too many escalations', { maxEscalationsPerTask: 3 }],
    ['an unknown arm', { orchestrationArms: ['D'] }],
    ['a repeated arm', { orchestrationArms: ['A', 'A'] }],
    ['an unknown task', { tasks: ['no-such-task'] }],
    ['a repeated task', { tasks: ['fix-greeting', 'fix-greeting'] }],
    ['an empty task list', { tasks: [] }],
    ['an unknown key', { extra: true }],
  ])('refuses %s', (_, override) => {
    expect(
      evaluationConfigSchema.safeParse({
        version: 1,
        suite: 'orchestration',
        orchestration: { ...orchestration, ...override },
      }).success
    ).toBe(false);
  });
});
