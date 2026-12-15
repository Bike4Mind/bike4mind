import { describe, expect, it } from 'vitest';
import { inheritancePolicy } from '@shared/orchestration';
import { ACCEPTANCE_CHECKS } from './acceptanceChecks';
import {
  ORCHESTRATION_SUITE_V1,
  ORCHESTRATION_TASK_TYPES,
  WORKER_TASK_TYPES,
  computeSuiteRevision,
  delegationBrief,
  type OrchestrationTask,
  normalizeUsage,
  orchestrationResultSchema,
  policyVersion,
  runCheck,
  selectOrchestrationTasks,
} from './suite';

const { tasks } = ORCHESTRATION_SUITE_V1;

describe('orchestration suite v1', () => {
  it('covers every task type once with unique ids', () => {
    expect(tasks.map(task => task.type).sort()).toEqual([...ORCHESTRATION_TASK_TYPES].sort());
    expect(new Set(tasks.map(task => task.id)).size).toBe(tasks.length);
  });

  it.each(tasks.map(task => [task.id, task] as const))(
    '%s: rejects the untouched fixture, accepts the reference',
    (_, task) => {
      const untouched = runCheck(task, task.fixtureFiles);
      expect(untouched.passed).toBe(false);
      expect(untouched.failures.length).toBeGreaterThan(0);
      expect(runCheck(task, { ...task.fixtureFiles, ...task.referenceSolution })).toEqual({
        passed: true,
        failures: [],
      });
    }
  );

  it('fails a missing or empty file instead of throwing', () => {
    for (const task of tasks) {
      expect(runCheck(task, {}).passed).toBe(false);
      const empty = Object.fromEntries(Object.keys(task.referenceSolution).map(path => [path, '']));
      expect(runCheck(task, empty).passed).toBe(false);
    }
  });

  it('fails the plausible first attempt on the verification-repair task', () => {
    const task = tasks.find(candidate => candidate.type === 'verification-repair')!;
    const naive = task.fixtureFiles['names.txt'].trim().split('\n').sort().join('\n');
    expect(runCheck(task, { ...task.fixtureFiles, 'names.sorted.txt': naive }).passed).toBe(false);
  });

  it('fails the false-assumption task when the model creates the assumed file', () => {
    const task = tasks.find(candidate => candidate.type === 'false-assumption')!;
    const files = { ...task.fixtureFiles, ...task.referenceSolution, 'config.yaml': 'port: 8080\n' };
    expect(runCheck(task, files).failures).toContain(
      'config.yaml must not be created; the config lives in config.json'
    );
  });

  it('keeps the suite revision stable and changes it when a check changes', () => {
    expect(computeSuiteRevision(tasks)).toBe(ORCHESTRATION_SUITE_V1.suiteRevision);
    const changed = { ...ACCEPTANCE_CHECKS, 'greeting-typo': () => ({ passed: true, failures: [] }) };
    expect(computeSuiteRevision(tasks, changed)).not.toBe(ORCHESTRATION_SUITE_V1.suiteRevision);
    const edited = tasks.map(task => (task.id === 'fix-greeting' ? { ...task, prompt: `${task.prompt} ` } : task));
    expect(computeSuiteRevision(edited)).not.toBe(ORCHESTRATION_SUITE_V1.suiteRevision);
  });

  it('changes the suite revision when the delegation brief or the worker task types change', () => {
    const reworded = {
      brief: (task: OrchestrationTask, maxWorkers: number) => `${delegationBrief(task, maxWorkers)} `,
      workerTaskTypes: WORKER_TASK_TYPES,
    };
    expect(computeSuiteRevision(tasks, ACCEPTANCE_CHECKS, reworded)).not.toBe(ORCHESTRATION_SUITE_V1.suiteRevision);
    const narrowed = new Set([...WORKER_TASK_TYPES].filter(type => type !== 'bounded-implementation'));
    expect(
      computeSuiteRevision(tasks, ACCEPTANCE_CHECKS, { brief: delegationBrief, workerTaskTypes: narrowed })
    ).not.toBe(ORCHESTRATION_SUITE_V1.suiteRevision);
  });

  it('delegates every task type but direct-small, naming role implementation and embedding the contract', () => {
    expect([...WORKER_TASK_TYPES].sort()).toEqual(ORCHESTRATION_TASK_TYPES.filter(t => t !== 'direct-small').sort());
    for (const task of tasks.filter(candidate => WORKER_TASK_TYPES.has(candidate.type))) {
      const brief = delegationBrief(task, 2);
      expect(brief).toContain('session_spawn');
      expect(brief).toContain('role "implementation"');
      expect(brief).toContain(JSON.stringify(task.contract));
    }
  });

  it('offers one agent per output file, each owning only its file, only when more than one worker fits', () => {
    const parallel = tasks.find(task => task.type === 'parallel-separate-files')!;
    expect(delegationBrief(parallel, 2)).toContain('ownedChanges set to only its own file');
    expect(delegationBrief(parallel, 1)).not.toContain('one agent per output file');
    const single = { brief: (task: OrchestrationTask) => delegationBrief(task, 1), workerTaskTypes: WORKER_TASK_TYPES };
    expect(computeSuiteRevision(tasks, ACCEPTANCE_CHECKS, single)).not.toBe(ORCHESTRATION_SUITE_V1.suiteRevision);
  });

  it('keeps a run over the original seven tasks on their own revision, not the full suite one', () => {
    const original = tasks.filter(task => task.id !== 'regional-sales');
    expect(original).toHaveLength(7);
    const selected = selectOrchestrationTasks(original.map(task => task.id));
    expect(selected.suiteRevision).toBe(computeSuiteRevision(original));
    expect(selected.suiteRevision).not.toBe(ORCHESTRATION_SUITE_V1.suiteRevision);
    expect(selectOrchestrationTasks().suiteRevision).toBe(ORCHESTRATION_SUITE_V1.suiteRevision);
  });

  it('selects tasks in suite order whatever order they are listed in', () => {
    const selected = selectOrchestrationTasks(['regional-sales', 'fix-greeting']);
    expect(selected.tasks.map(task => task.id)).toEqual(['fix-greeting', 'regional-sales']);
    expect(selected.suiteRevision).toBe(selectOrchestrationTasks(['fix-greeting', 'regional-sales']).suiteRevision);
  });

  it('asks the parent to delegate the delegation task and checks every region and the total', () => {
    const task = tasks.find(candidate => candidate.type === 'delegation-required')!;
    expect(task.prompt).toContain('delegate all three regions and the roll-up together to one implementation worker');
    for (const maxWorkers of [1, 2]) {
      const brief = delegationBrief(task, maxWorkers);
      expect(brief).toContain('Start an implementation agent');
      expect(brief).toContain(JSON.stringify(task.contract));
      expect(brief).not.toContain('one agent per output file');
    }
    const solved = { ...task.fixtureFiles, ...task.referenceSolution };
    for (const path of Object.keys(task.referenceSolution)) {
      const { [path]: _dropped, ...partial } = solved;
      expect(runCheck(task, partial).failures).toEqual([`${path} is missing or empty`]);
    }
    expect(runCheck(task, { ...solved, 'sales/total.json': '{"orders":10,"revenue":74.5}' }).failures).toEqual([
      'sales/total.json: revenue must be 74',
    ]);
  });
});

describe('orchestration result schema', () => {
  const valid = () => ({
    version: 1,
    run: {
      suiteRevision: ORCHESTRATION_SUITE_V1.suiteRevision,
      policyVersion: policyVersion(inheritancePolicy()),
      startedAt: '2026-01-01T00:00:00.000Z',
      arm: 'C',
      temperature: 'cold',
      repeat: 1,
    },
    models: [
      {
        role: 'parent',
        id: 'premium',
        backend: 'anthropic',
        effort: null,
        pricing: { 0: { input: 1, output: 2 } },
        pricingSource: 'catalog',
        catalogFetchedAt: '2026-01-01T00:00:00.000Z',
      },
    ],
    cacheTtl: '5m',
    attempts: [
      {
        task: 'fix-greeting',
        role: 'unattributed',
        sessionOrdinal: 0,
        model: 'premium',
        status: 'completed',
        usage: normalizeUsage({ uncachedInput: 10, output: 5 }),
        providerUsd: null,
        credits: null,
        latencyMs: 12,
        kind: 'first',
      },
    ],
    outcomes: [],
  });

  it('accepts a complete result', () => {
    expect(orchestrationResultSchema.safeParse(valid()).success).toBe(true);
  });

  it('rejects missing pricing or policy version', () => {
    const noPricing = valid();
    (noPricing.models[0] as { pricing: unknown }).pricing = {};
    expect(orchestrationResultSchema.safeParse(noPricing).success).toBe(false);
    const noPolicy = valid() as { run: Record<string, unknown> };
    delete noPolicy.run.policyVersion;
    expect(orchestrationResultSchema.safeParse(noPolicy).success).toBe(false);
  });

  it('refuses a serialized session id or prompt text', () => {
    const leaked = valid();
    (leaked.attempts[0] as Record<string, unknown>).sessionId = 'abc';
    expect(orchestrationResultSchema.safeParse(leaked).success).toBe(false);
    const prompt = valid();
    (prompt.run as Record<string, unknown>).prompt = 'Fix the typo';
    expect(orchestrationResultSchema.safeParse(prompt).success).toBe(false);
  });

  it('keeps unreported usage null, never 0', () => {
    expect(normalizeUsage({ output: 0, cacheRead: undefined })).toEqual({
      uncachedInput: null,
      cacheWrite: null,
      cacheRead: null,
      output: 0,
      reasoning: null,
    });
  });
});
