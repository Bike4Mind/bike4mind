import type { Arm, Temperature } from './runner';
import { z } from 'zod';
import {
  ORCHESTRATION_SUITE_V1,
  ORCHESTRATION_TASK_TYPES,
  markIncompleteRun,
  orchestrationResultSchema,
  WORKER_DISPATCH_PREFIX,
  type OrchestrationAttempt,
  type OrchestrationResult,
} from './suite';

type TaskType = (typeof ORCHESTRATION_TASK_TYPES)[number];
type UsageField = keyof OrchestrationAttempt['usage'];
const USAGE_FIELDS: readonly UsageField[] = ['uncachedInput', 'cacheWrite', 'cacheRead', 'output', 'reasoning'];
const ARMS: readonly Arm[] = ['A', 'B', 'C'];
const PAIRS = [
  ['B', 'A'],
  ['C', 'A'],
  ['C', 'B'],
] as const satisfies ReadonlyArray<readonly [Arm, Arm]>;
export const COST_REDUCTION_GATE = 0.3;
const EPSILON = 1e-9;
const TYPE_OF = new Map<string, TaskType>(ORCHESTRATION_SUITE_V1.tasks.map(task => [task.id, task.type]));

export interface ReportMeta {
  command: string;
  config: unknown;
}

export interface AttemptRef {
  arm: Arm;
  temperature: Temperature;
  repeat: number;
  task: string;
  sessionOrdinal: number;
  model: string;
}

interface Spread {
  min: number;
  median: number;
  max: number;
}

const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0);

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function spread(values: readonly number[]): Spread | null {
  if (values.length === 0) return null;
  return { min: Math.min(...values), median: median(values) as number, max: Math.max(...values) };
}

/**
 * A total is known only when every attempt reported it; otherwise null, never a partial sum.
 * An unattributed attempt still belongs to its cell, so it counts here and is listed separately.
 */
function knownTotal(attempts: readonly OrchestrationAttempt[], field: 'providerUsd' | 'credits'): number | null {
  if (attempts.some(attempt => attempt[field] === null)) return null;
  return sum(attempts.map(attempt => attempt[field] as number));
}

const perAccepted = (total: number | null, accepted: number) =>
  accepted > 0 && total !== null ? total / accepted : null;

const ref = (result: OrchestrationResult, attempt: OrchestrationAttempt): AttemptRef => ({
  arm: result.run.arm,
  temperature: result.run.temperature,
  repeat: result.run.repeat,
  task: attempt.task,
  sessionOrdinal: attempt.sessionOrdinal,
  model: attempt.model,
});

function summarize(results: readonly OrchestrationResult[]) {
  const attempts = results.flatMap(result => result.attempts);
  const outcomes = results.flatMap(result => result.outcomes);
  const byType = Object.fromEntries(
    ORCHESTRATION_TASK_TYPES.map(type => {
      const typed = outcomes.filter(outcome => outcome.type === type);
      const taskIds = new Set([...TYPE_OF].filter(([, t]) => t === type).map(([id]) => id));
      const accepted = typed.filter(outcome => outcome.accepted).length;
      // A task with attempts but no outcome never reached the harness check.
      const unresolved = sum(
        results.map(result => {
          const settled = new Set(result.outcomes.map(outcome => outcome.task));
          return new Set(
            result.attempts.map(a => a.task).filter(task => !settled.has(task) && TYPE_OF.get(task) === type)
          ).size;
        })
      );
      return [
        type,
        {
          attempts: attempts.filter(attempt => taskIds.has(attempt.task)).length,
          accepted,
          rejected: typed.length - accepted,
          unresolved,
          humanPending: typed.filter(outcome => outcome.accepted && outcome.oracle === 'objective+human-pending')
            .length,
          acceptanceRate: typed.length + unresolved > 0 ? accepted / (typed.length + unresolved) : null,
        },
      ];
    })
  ) as Record<
    TaskType,
    {
      attempts: number;
      accepted: number;
      rejected: number;
      unresolved: number;
      humanPending: number;
      acceptanceRate: number | null;
    }
  >;
  const accepted = outcomes.filter(outcome => outcome.accepted).length;
  const providerUsd = knownTotal(attempts, 'providerUsd');
  const credits = knownTotal(attempts, 'credits');
  const latencies = outcomes.map(outcome => outcome.latencyMs);
  return {
    sampleSize: results.length,
    byType,
    attempts: attempts.length,
    accepted,
    providerUsd,
    credits,
    costPerAcceptedUsd: perAccepted(providerUsd, accepted),
    costPerAcceptedCredits: perAccepted(credits, accepted),
    unattributed: results.flatMap(r => r.attempts.filter(a => a.role === 'unattributed').map(a => ref(r, a))),
    missingUsage: results.flatMap(r =>
      r.attempts.filter(a => a.providerUsd === null || a.credits === null).map(a => ref(r, a))
    ),
    latencyMs: { median: median(latencies), max: latencies.length ? Math.max(...latencies) : null },
    retries: sum(outcomes.map(outcome => outcome.retries)),
    escalations: sum(outcomes.map(outcome => outcome.escalations)),
    workerCount: sum(outcomes.map(outcome => outcome.workerCount)),
    budgetStops: sum(outcomes.map(outcome => outcome.budgetStops)),
    workerDispatchFailures: dispatchCounts(outcomes),
  };
}

/** How often each worker-dispatch reason code was recorded; codes are fixed strings, never model text. */
function dispatchCounts(outcomes: readonly OrchestrationResult['outcomes'][number][]) {
  const counts = new Map<string, number>();
  for (const outcome of outcomes)
    for (const failure of outcome.failures)
      if (failure.startsWith(WORKER_DISPATCH_PREFIX)) counts.set(failure, (counts.get(failure) ?? 0) + 1);
  return [...counts].map(([reason, count]) => ({ reason, count })).sort((a, b) => a.reason.localeCompare(b.reason));
}

function breakdown(results: readonly OrchestrationResult[]) {
  const rows = new Map<
    string,
    { arm: Arm; temperature: Temperature; role: string; model: string; kind: string; attempts: number } & Record<
      UsageField,
      number | null
    >
  >();
  for (const result of results) {
    for (const attempt of result.attempts) {
      const key = [result.run.arm, result.run.temperature, attempt.role, attempt.model, attempt.kind].join('\0');
      const row = rows.get(key) ?? {
        arm: result.run.arm,
        temperature: result.run.temperature,
        role: attempt.role,
        model: attempt.model,
        kind: attempt.kind,
        attempts: 0,
        uncachedInput: null,
        cacheWrite: null,
        cacheRead: null,
        output: null,
        reasoning: null,
      };
      row.attempts += 1;
      // Null means no attempt in the row ever reported the field; a reported 0 stays 0.
      for (const field of USAGE_FIELDS) {
        const value = attempt.usage[field];
        if (value !== null) row[field] = (row[field] ?? 0) + value;
      }
      rows.set(key, row);
    }
  }
  return [...rows.values()];
}

const pairKey = (task: string, temperature: Temperature, repeat: number) => `${task}|${temperature}|${repeat}`;

function taskCells(results: readonly OrchestrationResult[], arm: Arm) {
  const cells = new Map<
    string,
    { task: string; temperature: Temperature; repeat: number; cost: number | null; accepted: boolean; limited: boolean }
  >();
  for (const result of results.filter(r => r.run.arm === arm)) {
    for (const outcome of result.outcomes) {
      const attempts = result.attempts.filter(attempt => attempt.task === outcome.task);
      cells.set(pairKey(outcome.task, result.run.temperature, result.run.repeat), {
        task: outcome.task,
        temperature: result.run.temperature,
        repeat: result.run.repeat,
        cost: knownTotal(attempts, 'providerUsd'),
        accepted: outcome.accepted,
        limited: outcome.harnessLimited,
      });
    }
  }
  return cells;
}

function pairedDeltas(results: readonly OrchestrationResult[]) {
  const deltas: Record<string, unknown> = {};
  for (const [left, right] of PAIRS) {
    const a = taskCells(results, left);
    const b = taskCells(results, right);
    if (a.size === 0 || b.size === 0) continue;
    const pairs = [...a.entries()]
      .filter(([key]) => b.has(key))
      .map(([key, cell]) => {
        const other = b.get(key)!;
        return {
          task: cell.task,
          temperature: cell.temperature,
          repeat: cell.repeat,
          costDeltaUsd: cell.cost !== null && other.cost !== null ? cell.cost - other.cost : null,
          acceptedDelta: Number(cell.accepted) - Number(other.accepted),
        };
      });
    const unmatched = [
      ...[...a.keys()].filter(key => !b.has(key)).map(key => ({ arm: left, key })),
      ...[...b.keys()].filter(key => !a.has(key)).map(key => ({ arm: right, key })),
    ];
    deltas[`${left}-${right}`] = {
      sampleSize: pairs.length,
      pairs,
      unmatched,
      costDeltaUsdSpread: spread(pairs.flatMap(pair => (pair.costDeltaUsd === null ? [] : [pair.costDeltaUsd]))),
      acceptedDeltaSum: sum(pairs.map(pair => pair.acceptedDelta)),
    };
  }
  return deltas;
}

const reduction = (candidate: number | null, baseline: number | null) =>
  candidate !== null && baseline !== null && baseline > 0 ? 1 - candidate / baseline : null;

function gates(results: readonly OrchestrationResult[]) {
  // A cell the harness limit cut short in any arm is left out of every arm's gate inputs, so the gates
  // compare the work and not which arm ran out of requests first.
  const limited = new Set(
    ARMS.flatMap(name => [...taskCells(results, name)].filter(([, cell]) => cell.limited).map(([key]) => key))
  );
  const gated = results.map(result => {
    const keep = (task: string) => !limited.has(pairKey(task, result.run.temperature, result.run.repeat));
    return {
      ...result,
      attempts: result.attempts.filter(attempt => keep(attempt.task)),
      outcomes: result.outcomes.filter(outcome => keep(outcome.task)),
    };
  });
  const arm = (name: Arm) => {
    const ofArm = gated.filter(result => result.run.arm === name);
    return ofArm.length ? summarize(ofArm) : null;
  };
  const [a, b, c] = ARMS.map(arm);
  const aCells = taskCells(gated, 'A');
  const bCells = taskCells(gated, 'B');
  const cCells = taskCells(gated, 'C');
  const cellsByArm = { A: aCells, B: bCells, C: cCells };
  const incompleteArms = new Set(
    gated
      .filter(
        ({ run, attempts }) =>
          run.incomplete ||
          attempts.some(attempt => !cellsByArm[run.arm].has(pairKey(attempt.task, run.temperature, run.repeat)))
      )
      .map(result => result.run.arm)
  );
  const comparable = (left: Arm, right: Arm) =>
    !incompleteArms.has(left) &&
    !incompleteArms.has(right) &&
    cellsByArm[left].size > 0 &&
    cellsByArm[left].size === cellsByArm[right].size &&
    [...cellsByArm[left].keys()].every(key => cellsByArm[right].has(key));
  const canCompareB = b !== null && c !== null && comparable('C', 'B');
  const shared = [...cCells.keys()].filter(key => bCells.has(key));
  const newFailures = shared.filter(key => bCells.get(key)!.accepted && !cCells.get(key)!.accepted);
  const vsB = canCompareB ? reduction(c?.costPerAcceptedUsd ?? null, b?.costPerAcceptedUsd ?? null) : null;
  return {
    acceptedAtLeastB: canCompareB ? c.accepted >= b.accepted : null,
    noNewFailuresVsB: canCompareB ? newFailures.length === 0 : null,
    newFailuresVsB: newFailures,
    excludedForHarnessLimit: [...limited].sort(),
    costPerAcceptedReductionVsB: vsB,
    costPerAcceptedReductionVsBPasses: vsB === null ? null : vsB >= COST_REDUCTION_GATE - EPSILON,
    costPerAcceptedReductionVsA: comparable('C', 'A')
      ? reduction(c?.costPerAcceptedUsd ?? null, a?.costPerAcceptedUsd ?? null)
      : null,
    note: 'Gates require complete arms with matching scored cells. A passing gate is evidence, not proof.',
  };
}

/**
 * Results pair only when they ran the same task suite on the same models, and each arm/temperature/repeat
 * cell comes from one run; anything else would pair attempts that are not comparable.
 */
function assertComparable(results: readonly OrchestrationResult[]): void {
  const distinct = (values: Array<string | undefined>) => new Set(values.filter(value => value !== undefined));
  if (distinct(results.map(result => result.run.suiteRevision)).size > 1)
    throw new Error('The results ran different task suites and cannot be paired.');
  for (const role of ['parent', 'implementation'] as const)
    if (distinct(results.map(result => result.models.find(model => model.role === role)?.id)).size > 1)
      throw new Error(`The results used different ${role} models and cannot be paired.`);
  const keys = results.map(result => `${result.run.arm}/${result.run.temperature}/${result.run.repeat}`);
  if (new Set(keys).size !== keys.length) throw new Error('Two results cover the same arm, temperature and repeat.');
}

const savedRunSchema = z.object({
  kind: z.literal('desktop-orchestration-evaluation-v1'),
  status: z.string(),
  suiteRevision: z.string(),
  config: z.object({
    orchestration: z.object({ premiumModelId: z.string(), workerModelId: z.string() }).passthrough(),
  }),
  results: z.array(orchestrationResultSchema),
});

/**
 * Merges saved results files (one per arm run) into one result list for buildOrchestrationReport.
 * The configured worker model is compared too, since arm B's results never name it.
 */
export function combineOrchestrationRuns(runs: readonly unknown[]) {
  const parsed = runs.map(run => savedRunSchema.parse(run));
  if (new Set(parsed.map(run => run.suiteRevision)).size > 1)
    throw new Error('The runs used different task suites and cannot be paired.');
  for (const field of ['premiumModelId', 'workerModelId'] as const)
    if (new Set(parsed.map(run => run.config.orchestration[field])).size > 1)
      throw new Error(`The runs used different ${field} values and cannot be paired.`);
  const results = parsed.flatMap(run => (run.status === 'complete' ? run.results : markIncompleteRun(run.results)));
  assertComparable(results);
  return { results, statuses: parsed.map(run => run.status) };
}

/** Pure: everything is recomputed from `results`, which the report embeds as `raw`. */
export function buildOrchestrationReport(results: readonly OrchestrationResult[], meta: ReportMeta | null = null) {
  assertComparable(results);
  const cells = ARMS.flatMap(arm =>
    (['cold', 'warm'] as const).flatMap(temperature => {
      const matching = results.filter(r => r.run.arm === arm && r.run.temperature === temperature);
      return matching.length ? [{ arm, temperature, ...summarize(matching) }] : [];
    })
  );
  return {
    version: 1 as const,
    meta,
    cells,
    breakdown: breakdown(results),
    deltas: pairedDeltas(results),
    gates: gates(results),
    raw: results,
  };
}
export type OrchestrationReport = ReturnType<typeof buildOrchestrationReport>;

/** Rounds to 6 dp only here, so the arithmetic above never compounds rounding error. */
export const serializeOrchestrationReport = (report: OrchestrationReport) =>
  JSON.stringify(
    report,
    (_key, value: unknown) =>
      typeof value === 'number' && !Number.isInteger(value) ? Math.round(value * 1e6) / 1e6 : value,
    2
  );
