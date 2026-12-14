import { describe, expect, it } from 'vitest';
import type { ChatModelOption } from '@shared/chat';
import { workerTaskSchema, type WorkerTask } from '@shared/orchestration';
import { homedir } from 'node:os';
import {
  armPolicy,
  decideEscalation,
  descendsFrom,
  dispatchFailures,
  evaluationCells,
  orchestrationRunFiles,
  reasonOf,
  resolveArmModels,
} from './runner';
import { ORCHESTRATION_SUITE_V1 } from './suite';

const priced = { 200_000: { input: 0.000001, output: 0.000004 } };
const catalog: ChatModelOption[] = [
  { id: 'premium', name: 'Premium', backend: 'anthropic', pricing: priced },
  { id: 'worker', name: 'Worker', backend: 'openai', pricing: priced },
  { id: 'off', name: 'Off', backend: 'openai', pricing: priced, disabled: true },
  { id: 'free', name: 'Unpriced', backend: 'openai' },
  { id: 'mute', name: 'No tools', backend: 'openai', pricing: priced, supportsTools: false },
];

describe('resolveArmModels', () => {
  it('resolves both models by exact id', () => {
    const { premium, worker } = resolveArmModels(catalog, 'premium', 'worker');
    expect([premium.id, worker.id]).toEqual(['premium', 'worker']);
  });

  it.each([
    ['missing', 'nope', 'not in the catalog'],
    ['disabled', 'off', 'disabled'],
    ['unpriced', 'free', 'no pricing'],
    ['tool-less', 'mute', 'cannot call tools'],
  ])('refuses a %s worker before dispatch', (_, id, message) => {
    expect(() => resolveArmModels(catalog, 'premium', id)).toThrow(message);
  });

  it('refuses a worker equal to the premium model', () => {
    expect(() => resolveArmModels(catalog, 'premium', 'premium')).toThrow('arm C is arm B');
  });
});

describe('armPolicy', () => {
  it('runs arm A without orchestration and arm B all on premium', () => {
    expect(armPolicy('A', 'premium', 'worker')).toBeNull();
    const b = armPolicy('B', 'premium', 'worker')!;
    expect(Object.values(b.roles)).toEqual(['premium', 'premium', 'premium']);
    expect(b.escalation).toEqual({ mode: 'ask', allowedRoles: [], allowedModels: [], maxAutomaticUpgrades: 0 });
  });

  it('routes only implementation to the worker in arm C, escalating by ask', () => {
    const c = armPolicy('C', 'premium', 'worker')!;
    expect(c.roles).toEqual({ implementation: 'worker', exploration: 'premium', review: 'premium' });
    expect(c.escalation).toEqual({
      mode: 'ask',
      allowedRoles: ['implementation'],
      allowedModels: ['premium'],
      maxAutomaticUpgrades: 0,
    });
  });
});

describe('decideEscalation', () => {
  const task = (role: 'implementation' | 'review' = 'implementation', requestedModelId?: string): WorkerTask =>
    workerTaskSchema.parse({
      version: 1,
      contract: { outcome: 'Done', role, acceptanceCriteria: ['It works'] },
      state: {
        status: 'escalation-requested',
        reason: 'Too hard',
        evidence: ['Tried twice'],
        decisionId: 'decision-1',
        ...(requestedModelId ? { requestedModelId } : {}),
      },
      attempts: [{ id: 'attempt-1', model: 'worker', startedAt: '2026-01-01T00:00:00.000Z', trigger: 'initial' }],
      automaticUpgrades: 0,
      resolvedDecisions: [],
    });
  const base = {
    policy: armPolicy('C', 'premium', 'worker')!,
    escalationsSoFar: 0,
    maxEscalationsPerTask: 1,
    committedUsd: 1,
    projectedUsd: 1,
    capUsd: 5,
  };

  it('upgrades inside the policy, count and cap', () => {
    expect(decideEscalation({ ...base, task: task() })).toEqual({
      kind: 'upgrade',
      modelId: 'premium',
      decisionId: 'decision-1',
    });
  });

  it.each([
    ['at the per-task count', { escalationsSoFar: 1 }, task()],
    ['when the projection reaches the cap', { committedUsd: 4 }, task()],
    ['for a role the policy excludes', {}, task('review')],
    ['for a model outside the policy', {}, task('implementation', 'other')],
    ['in arm B', { policy: armPolicy('B', 'premium', 'worker')! }, task()],
  ])('denies %s', (_, override, value) => {
    expect(decideEscalation({ ...base, ...override, task: value })).toMatchObject({
      kind: 'deny',
      decisionId: 'decision-1',
    });
  });

  it('ignores a task that is not asking', () => {
    const running = { ...task(), state: { status: 'running' as const } };
    expect(decideEscalation({ ...base, task: running })).toBeNull();
  });
});

describe('evaluationCells', () => {
  it('alternates arms task by task, with warm right after cold', () => {
    const cells = evaluationCells(
      {
        premiumModelId: 'premium',
        workerModelId: 'worker',
        orchestrationArms: ['A', 'C'],
        temperatures: ['warm', 'cold'],
        repeats: 2,
        spendCapUsd: 5,
        maxWorkers: 1,
        maxEscalationsPerTask: 1,
      },
      ORCHESTRATION_SUITE_V1.tasks
    );
    expect(cells).toHaveLength(2 * 2 * 2 * ORCHESTRATION_SUITE_V1.tasks.length);
    expect(cells[0]).toMatchObject({ arm: 'A', temperature: 'cold', repeat: 1 });
    expect(cells[1]).toMatchObject({ arm: 'A', temperature: 'warm', repeat: 1, task: cells[0].task });
    expect(cells[2]).toMatchObject({ arm: 'C', temperature: 'cold', repeat: 1, task: cells[0].task });
    expect(cells.at(-1)).toMatchObject({ arm: 'C', temperature: 'warm', repeat: 2 });
  });
});

describe('orchestrationRunFiles', () => {
  const all = { orchestrationArms: ['A', 'B', 'C'] as const, temperatures: ['cold', 'warm'] as const };
  const files = (override: Partial<Parameters<typeof orchestrationRunFiles>[0]>) =>
    orchestrationRunFiles({
      orchestrationArms: [...all.orchestrationArms],
      temperatures: [...all.temperatures],
      ...override,
    });

  it('keeps the original names for the full default run', () => {
    expect(files({})).toEqual({
      checkpoint: 'checkpoint-orchestration.json',
      results: 'results-orchestration.json',
      budget: 'budget-orchestration.sqlite',
    });
  });

  it('gives each arm, temperature and task subset its own checkpoint, results and ledger', () => {
    const runs = [
      files({ orchestrationArms: ['A'] }),
      files({ orchestrationArms: ['B'] }),
      files({ orchestrationArms: ['C'] }),
      files({ orchestrationArms: ['A'], temperatures: ['cold'] }),
      files({ orchestrationArms: ['A'], temperatures: ['cold'], tasks: ['fix-greeting'] }),
      files({ orchestrationArms: ['A'], temperatures: ['cold'], tasks: ['word-counts'] }),
      files({}),
    ];
    for (const kind of ['checkpoint', 'results', 'budget'] as const)
      expect(new Set(runs.map(run => run[kind])).size).toBe(runs.length);
    expect(runs[3].results).toBe('results-orchestration-A-cold.json');
    expect(files({ orchestrationArms: ['C', 'A'] })).toEqual(files({ orchestrationArms: ['A', 'C'] }));
  });
});

describe('reasonOf', () => {
  it('drops quoted paths with spaces, the home folder and email addresses', () => {
    const reason = reasonOf(
      new Error(`ENOENT: open '/Users/Jane Doe/b4m/fixture/a.ts'; at ${homedir()}/Library/x for jane.doe@example.com`)
    );
    expect(reason).toBe('ENOENT: open <path>; at <home><path> for <email>');
    expect(reasonOf('C:\\Users\\Jane\\b4m')).toBe('<path>');
  });

  it('stays bounded on a long unterminated quote', () => {
    expect(reasonOf(`'${'/a'.repeat(50_000)}`).length).toBeLessThanOrEqual(200);
  });
});

describe('descendsFrom', () => {
  const origins = new Map([
    ['child', 'parent'],
    ['grandchild', 'child'],
    ['other', 'sibling-parent'],
    ['loop-a', 'loop-b'],
    ['loop-b', 'loop-a'],
  ]);

  it('reaches the parent from a child and a grandchild', () => {
    expect(descendsFrom('child', 'parent', origins)).toBe(true);
    expect(descendsFrom('grandchild', 'parent', origins)).toBe(true);
  });

  it('rejects another parent tree, the parent itself and a cycle', () => {
    expect(descendsFrom('other', 'parent', origins)).toBe(false);
    expect(descendsFrom('parent', 'parent', origins)).toBe(false);
    expect(descendsFrom('loop-a', 'parent', origins)).toBe(false);
  });
});

describe('dispatchFailures', () => {
  const routed = { delegated: true, workers: 1, structuredWorkers: 1, spawnRefused: false, workerModelUsed: true };

  it('records nothing for a task kept on the parent or a routed worker', () => {
    expect(dispatchFailures({ ...routed, delegated: false, workers: 0, structuredWorkers: 0 })).toEqual([]);
    expect(dispatchFailures(routed)).toEqual([]);
    expect(dispatchFailures({ ...routed, workerModelUsed: null })).toEqual([]);
  });

  it('names the first missing step of the dispatch', () => {
    expect(dispatchFailures({ ...routed, workers: 0, structuredWorkers: 0 })).toEqual(['worker-dispatch:no-worker']);
    expect(dispatchFailures({ ...routed, workers: 0, structuredWorkers: 0, spawnRefused: true })).toEqual([
      'worker-dispatch:spawn-refused',
    ]);
    expect(dispatchFailures({ ...routed, structuredWorkers: 0 })).toEqual(['worker-dispatch:no-contract']);
    expect(dispatchFailures({ ...routed, workerModelUsed: false })).toEqual(['worker-dispatch:worker-model-unused']);
  });
});
