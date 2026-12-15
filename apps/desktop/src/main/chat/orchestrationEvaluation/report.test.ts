import { describe, expect, it } from 'vitest';
import { buildOrchestrationReport, combineOrchestrationRuns, serializeOrchestrationReport } from './report';
import { ORCHESTRATION_SUITE_V1, orchestrationResultSchema, type OrchestrationResult } from './suite';

const HASH = 'a'.repeat(64);
const [first, second] = ORCHESTRATION_SUITE_V1.tasks;

type Arm = 'A' | 'B' | 'C';
interface AttemptSpec {
  task?: string;
  usd?: number | null;
  credits?: number | null;
  role?: OrchestrationResult['attempts'][number]['role'];
  kind?: OrchestrationResult['attempts'][number]['kind'];
  reasoning?: number | null;
  model?: string;
}

function run(
  arm: Arm,
  attempts: AttemptSpec[],
  accepted: Record<string, boolean>,
  opts: { temperature?: 'cold' | 'warm'; repeat?: number; limited?: string[]; suite?: string; parent?: string } = {}
): OrchestrationResult {
  return orchestrationResultSchema.parse({
    version: 1,
    run: {
      suiteRevision: opts.suite ?? HASH,
      policyVersion: HASH,
      startedAt: '2026-12-01T00:00:00.000Z',
      arm,
      temperature: opts.temperature ?? 'cold',
      repeat: opts.repeat ?? 1,
    },
    models: [
      {
        role: 'parent',
        id: opts.parent ?? 'premium',
        backend: 'b',
        effort: null,
        pricing: { input: 1 },
        pricingSource: 'catalog',
        catalogFetchedAt: '2026-12-01T00:00:00.000Z',
      },
    ],
    cacheTtl: '5m',
    attempts: attempts.map((spec, index) => ({
      task: spec.task ?? first.id,
      role: spec.role ?? 'parent',
      sessionOrdinal: index,
      model: spec.model ?? 'premium',
      status: 'completed',
      usage: { uncachedInput: 10, cacheWrite: 0, cacheRead: 5, output: 3, reasoning: spec.reasoning ?? null },
      providerUsd: spec.usd === undefined ? 1 : spec.usd,
      credits: spec.credits === undefined ? 10 : spec.credits,
      latencyMs: null,
      kind: spec.kind ?? 'first',
    })),
    outcomes: Object.entries(accepted).map(([task, ok]) => ({
      task,
      type: ORCHESTRATION_SUITE_V1.tasks.find(t => t.id === task)!.type,
      accepted: ok,
      oracle: 'objective',
      failures: ok ? [] : ['check failed'],
      retries: 0,
      escalations: 0,
      workerCount: 0,
      budgetStops: 0,
      harnessLimited: opts.limited?.includes(task) ?? false,
      latencyMs: 100,
    })),
  });
}

describe('buildOrchestrationReport', () => {
  it('reports null, never NaN or Infinity, cost per accepted when nothing is accepted', () => {
    const report = buildOrchestrationReport([run('A', [{ usd: 2 }], { [first.id]: false })]);
    expect(report.cells[0].providerUsd).toBe(2);
    expect(report.cells[0].costPerAcceptedUsd).toBeNull();
    expect(serializeOrchestrationReport(report)).not.toMatch(/NaN|Infinity/);
  });

  it('charges failed attempts, repairs and cache writes to the numerator', () => {
    const report = buildOrchestrationReport([
      run('A', [{ usd: 1.5 }, { usd: 0.5, kind: 'repair' }, { task: second.id, usd: 2 }], {
        [first.id]: true,
        [second.id]: false,
      }),
    ]);
    expect(report.cells[0].costPerAcceptedUsd).toBe(4);
    expect(report.cells[0].byType[first.type]).toMatchObject({ attempts: 2, accepted: 1, acceptanceRate: 1 });
    expect(report.cells[0].byType[second.type]).toMatchObject({ rejected: 1, acceptanceRate: 0 });
  });

  it('nulls the total for missing usage, counts unattributed usage, and lists both', () => {
    const missing = buildOrchestrationReport([run('A', [{ usd: 1 }, { usd: null }], { [first.id]: true })]);
    expect(missing.cells[0].providerUsd).toBeNull();
    expect(missing.cells[0].costPerAcceptedUsd).toBeNull();
    expect(missing.cells[0].missingUsage).toHaveLength(1);
    const orphan = buildOrchestrationReport([run('A', [{ usd: 1 }, { role: 'unattributed' }], { [first.id]: true })]);
    expect(orphan.cells[0].providerUsd).toBe(orphan.raw[0].attempts.reduce((total, a) => total + a.providerUsd!, 0));
    expect(orphan.cells[0].unattributed).toEqual([expect.objectContaining({ arm: 'A', sessionOrdinal: 1 })]);
  });

  it('counts a task with attempts but no outcome as unresolved', () => {
    const report = buildOrchestrationReport([run('A', [{ task: second.id }], {})]);
    expect(report.cells[0].byType[second.type]).toMatchObject({ unresolved: 1, acceptanceRate: 0 });
  });

  it('keeps reasoning null when never reported and 0 when reported as 0', () => {
    const report = buildOrchestrationReport([
      run('A', [{ reasoning: null }, { kind: 'retry', reasoning: 0 }], { [first.id]: true }),
    ]);
    const byKind = Object.fromEntries(report.breakdown.map(row => [row.kind, row.reasoning]));
    expect(byKind).toEqual({ first: null, retry: 0 });
    expect(report.breakdown[0]).toMatchObject({ uncachedInput: 10, cacheRead: 5, output: 3, cacheWrite: 0 });
  });

  it('pairs by task, temperature and repeat, and lists unmatched cells', () => {
    const report = buildOrchestrationReport([
      run('A', [{ usd: 3 }], { [first.id]: true }, { repeat: 1 }),
      run('A', [{ usd: 5 }], { [first.id]: true }, { repeat: 2 }),
      run('C', [{ usd: 1 }], { [first.id]: true }, { repeat: 1 }),
      run('C', [{ usd: 2 }], { [first.id]: false }, { repeat: 2 }),
      run('C', [{ usd: 2 }], { [first.id]: false }, { repeat: 3 }),
    ]);
    const delta = report.deltas['C-A'] as {
      pairs: { costDeltaUsd: number; acceptedDelta: number }[];
      unmatched: unknown[];
      costDeltaUsdSpread: unknown;
    };
    expect(delta.pairs.map(p => [p.costDeltaUsd, p.acceptedDelta])).toEqual([
      [-2, 0],
      [-3, -1],
    ]);
    expect(delta.costDeltaUsdSpread).toEqual({ min: -3, median: -2.5, max: -2 });
    expect(delta.unmatched).toHaveLength(1);
    expect(report.deltas['B-A']).toBeUndefined();
  });

  it('passes the cost gate at exactly 30% and fails it at 29.99%', () => {
    const gate = (cUsd: number) =>
      buildOrchestrationReport([
        run('B', [{ usd: 10 }], { [first.id]: true }),
        run('C', [{ usd: cUsd }], { [first.id]: true }),
      ]).gates;
    expect(gate(7)).toMatchObject({
      costPerAcceptedReductionVsBPasses: true,
      acceptedAtLeastB: true,
      noNewFailuresVsB: true,
    });
    expect(gate(7.001).costPerAcceptedReductionVsBPasses).toBe(false);
  });

  it('flags a task B accepted that C did not, and leaves gates null without inputs', () => {
    const report = buildOrchestrationReport([
      run('B', [{}], { [first.id]: true }),
      run('C', [{}], { [first.id]: false }),
    ]);
    expect(report.gates).toMatchObject({ acceptedAtLeastB: false, noNewFailuresVsB: false });
    expect(report.gates.costPerAcceptedReductionVsBPasses).toBeNull();
    const empty = buildOrchestrationReport([]);
    expect(empty.cells).toEqual([]);
    expect(empty.gates).toMatchObject({
      acceptedAtLeastB: null,
      noNewFailuresVsB: null,
      costPerAcceptedReductionVsB: null,
    });
  });

  it('keeps paired deltas but withholds gates when scored repeat coverage differs', () => {
    const report = buildOrchestrationReport([
      run('B', [{}], { [first.id]: true }, { repeat: 1 }),
      run('B', [{}], { [first.id]: true }, { repeat: 2 }),
      run('C', [{}], { [first.id]: true }, { repeat: 1 }),
      run('C', [{}], { [first.id]: false }, { repeat: 2 }),
      // Unmatched in B, so it cannot make up for the repeat C lost.
      run('C', [{}], { [first.id]: true }, { repeat: 3 }),
    ]);
    expect(report.gates).toMatchObject({
      acceptedAtLeastB: null,
      noNewFailuresVsB: null,
      costPerAcceptedReductionVsBPasses: null,
    });
    expect(report.deltas['C-B']).toMatchObject({
      acceptedDeltaSum: -1,
      unmatched: [{ arm: 'C', key: `${first.id}|cold|3` }],
    });
  });

  it('withholds gates when an attempt has no scored outcome', () => {
    const report = buildOrchestrationReport([
      run('B', [{ usd: 10 }], { [first.id]: true }),
      run('C', [{ usd: 1 }, { task: second.id, usd: 1 }], { [first.id]: true }),
    ]);
    expect(report.cells.find(cell => cell.arm === 'C')?.providerUsd).toBe(2);
    expect(report.gates).toMatchObject({
      acceptedAtLeastB: null,
      noNewFailuresVsB: null,
      costPerAcceptedReductionVsB: null,
    });
  });

  it('leaves a cell the harness limit cut short out of the gates and lists it', () => {
    const report = buildOrchestrationReport([
      run('B', [{ usd: 10 }], { [first.id]: true }, { repeat: 1 }),
      run('B', [{ usd: 10 }], { [first.id]: true }, { repeat: 2 }),
      run('C', [{ usd: 1 }], { [first.id]: false }, { repeat: 1, limited: [first.id] }),
      run('C', [{ usd: 7 }], { [first.id]: true }, { repeat: 2 }),
    ]);
    expect(report.gates).toMatchObject({
      acceptedAtLeastB: true,
      noNewFailuresVsB: true,
      newFailuresVsB: [],
      excludedForHarnessLimit: [`${first.id}|cold|1`],
      costPerAcceptedReductionVsBPasses: true,
    });
    expect(report.gates.costPerAcceptedReductionVsB).toBeCloseTo(0.3);
    // The arm totals still charge the cut-short cell.
    expect(report.cells.find(cell => cell.arm === 'C')!.providerUsd).toBe(8);
  });

  it('counts worker-dispatch codes per cell and carries no other failure text into the count', () => {
    const second = ORCHESTRATION_SUITE_V1.tasks[1].id;
    const result = run('C', [{ usd: 1 }], { [first.id]: false, [second]: false });
    result.outcomes[0].failures = ['A file is missing: /Users/someone/project/a.ts', 'worker-dispatch:no-worker'];
    result.outcomes[1].failures = ['worker-dispatch:no-worker', 'worker-dispatch:worker-model-unused'];
    const report = buildOrchestrationReport([result, run('B', [{ usd: 1 }], { [first.id]: true })]);
    expect(report.cells.find(cell => cell.arm === 'C')!.workerDispatchFailures).toEqual([
      { reason: 'worker-dispatch:no-worker', count: 2 },
      { reason: 'worker-dispatch:worker-model-unused', count: 1 },
    ]);
    expect(report.cells.find(cell => cell.arm === 'B')!.workerDispatchFailures).toEqual([]);
  });

  it('recomputes the same figures from the embedded raw measurements', () => {
    const report = buildOrchestrationReport(
      [run('B', [{ usd: 1 / 3 }], { [first.id]: true }), run('C', [{ usd: 0.1 }], { [first.id]: true })],
      { command: 'controlled-cost-evaluation --dry-run --suite=orchestration', config: { suite: 'orchestration' } }
    );
    const parsed = JSON.parse(serializeOrchestrationReport(report));
    const again = buildOrchestrationReport(parsed.raw, parsed.meta);
    expect(JSON.parse(serializeOrchestrationReport(again))).toEqual(parsed);
    expect(parsed.cells[0].providerUsd).toBe(0.333333);
  });
});

describe('combining per-arm runs', () => {
  const saved = (
    results: OrchestrationResult[],
    orchestration = { premiumModelId: 'premium', workerModelId: 'w' }
  ) => ({
    kind: 'desktop-orchestration-evaluation-v1',
    status: 'complete',
    suiteRevision: HASH,
    config: { version: 1, suite: 'orchestration', orchestration },
    results,
  });
  const armA = [
    run('A', [{ usd: 2 }], { [first.id]: true }),
    run('A', [{ task: second.id, usd: 3 }], { [second.id]: false }, { temperature: 'warm' }),
  ];
  const armB = [run('B', [{ usd: 1 }], { [first.id]: true })];
  const armC = [run('C', [{ usd: 0.5 }], { [first.id]: false })];

  it('reports separate arm runs exactly as one joint run', () => {
    const { results, statuses } = combineOrchestrationRuns([saved(armA), saved(armB), saved(armC)]);
    expect(statuses).toEqual(['complete', 'complete', 'complete']);
    const combined = buildOrchestrationReport(results);
    const joint = buildOrchestrationReport([...armA, ...armB, ...armC]);
    expect(serializeOrchestrationReport(combined)).toBe(serializeOrchestrationReport(joint));
    expect(combined.deltas['B-A']).toMatchObject({ sampleSize: 1, pairs: [{ costDeltaUsd: -1, acceptedDelta: 0 }] });
  });

  it('refuses runs with different models or task suites', () => {
    expect(() =>
      combineOrchestrationRuns([saved(armA), saved(armB, { premiumModelId: 'premium', workerModelId: 'other' })])
    ).toThrow(/workerModelId/);
    expect(() => combineOrchestrationRuns([saved(armA), { ...saved(armB), suiteRevision: 'b'.repeat(64) }])).toThrow(
      /task suites/
    );
    expect(() =>
      buildOrchestrationReport([...armA, run('B', [{}], { [first.id]: true }, { suite: 'b'.repeat(64) })])
    ).toThrow(/task suites/);
    expect(() =>
      buildOrchestrationReport([...armA, run('B', [{}], { [first.id]: true }, { parent: 'other' })])
    ).toThrow(/parent models/);
  });

  it('withholds all release gates for a stopped arm, while preserving partial deltas and costs', () => {
    const third = ORCHESTRATION_SUITE_V1.tasks[2];
    const finished = run('B', [{ usd: 1 }, { task: second.id, usd: 1 }, { task: third.id, usd: 4 }], {
      [first.id]: true,
      [second.id]: true,
      [third.id]: true,
    });
    const stopped = run(
      'C',
      [{ usd: 1 }, { task: second.id, usd: null }],
      { [first.id]: true, [second.id]: false },
      { limited: [second.id] }
    );
    const { results } = combineOrchestrationRuns([
      saved([finished]),
      { ...saved([stopped]), status: 'stopped-evaluation-budget-exhausted' },
    ]);
    const report = buildOrchestrationReport(results);
    expect(report.gates).toMatchObject({
      acceptedAtLeastB: null,
      noNewFailuresVsB: null,
      costPerAcceptedReductionVsB: null,
      costPerAcceptedReductionVsBPasses: null,
    });
    expect(report.deltas['C-B']).toMatchObject({
      pairs: [
        { task: first.id, costDeltaUsd: 0 },
        { task: second.id, costDeltaUsd: null },
      ],
      unmatched: [{ arm: 'B', key: `${third.id}|cold|1` }],
    });
    expect(report.cells.find(cell => cell.arm === 'B')?.providerUsd).toBe(6);
    expect(buildOrchestrationReport(report.raw)).toEqual(report);
  });

  it('withholds gates even when a stopped arm has the same scored task keys', () => {
    const { results } = combineOrchestrationRuns([
      saved(armB),
      {
        ...saved([run('C', [{ usd: 0.5 }], { [first.id]: true })]),
        status: 'stopped-evaluation-budget-exhausted',
      },
    ]);
    const report = buildOrchestrationReport(results);
    expect(report.deltas['C-B']).toMatchObject({ sampleSize: 1, pairs: [{ costDeltaUsd: -0.5 }], unmatched: [] });
    expect(report.gates).toMatchObject({
      acceptedAtLeastB: null,
      noNewFailuresVsB: null,
      costPerAcceptedReductionVsBPasses: null,
    });
  });

  it('refuses two runs that both cover the same arm cell', () => {
    expect(() => combineOrchestrationRuns([saved(armA), saved(armA)])).toThrow(/same arm/);
  });
});
