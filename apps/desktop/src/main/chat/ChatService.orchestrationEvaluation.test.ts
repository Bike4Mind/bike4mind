import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { AxiosError, AxiosHeaders } from 'axios';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatModels } from '@bike4mind/common';
import type { AuthService } from '../auth/AuthService';
import { ChatService } from './ChatService';
import { EvaluationBudget, EVALUATION_LIMITS } from './evaluationBudget';
import { evaluationConfigSchema } from './liveEvaluation';
import {
  buildOrchestrationReport,
  combineOrchestrationRuns,
  serializeOrchestrationReport,
} from './orchestrationEvaluation/report';
import {
  evaluationCells,
  orchestrationRunFiles,
  runOrchestrationEvaluation,
  type Cell,
} from './orchestrationEvaluation/runner';
import {
  ORCHESTRATION_SUITE_V1,
  WORKER_TASK_TYPES,
  orchestrationResultSchema,
  type OrchestrationResult,
} from './orchestrationEvaluation/suite';

// The fixture projects are plain folders, where the project file listing falls back to a walk anyway.
vi.mock('../git/hostGitArgs', async importOriginal =>
  (await import('./plainFolderGit.testHelper')).skipGitOutsideRepositories(await importOriginal(), ['ls-files'])
);

const worker = {
  id: 'gpt-6.1-sol',
  name: 'Worker fixture',
  backend: 'openai',
  pricing: { 200_000: { input: 0.000001, output: 0.000004 } },
};
const premium = { ...worker, id: ChatModels.CLAUDE_5_5_OPUS, name: 'Premium fixture', backend: 'anthropic' };
const DELEGATION_MARKER = 'do not create or edit the fixture files yourself';
// The quiet window still bridges the disk reads between a child settling and its parent waking.
const SETTLE = { quietMs: 5, pollMs: 5 };
const frame = (value: unknown) => `data: ${typeof value === 'string' ? value : JSON.stringify(value)}\n\n`;

type Wire = { model: string; sessionId: string; messages: unknown[]; evaluation: { requestId: string } };

function receipt(requestId: string, modelId: string) {
  return {
    version: 1,
    requestId,
    attemptId: requestId,
    revision: 2,
    status: 'complete',
    modelId,
    backend: modelId === premium.id ? 'anthropic' : 'openai',
    pricingRevision: 'fixed-test-rates',
    maxProviderUsd: 0.270336,
    maxTokens: 1000,
    providerUsd: 0.001,
    inputTokens: 100,
    outputTokens: 4,
    maxInputTokens: 900,
    maxOutputTokens: 100,
    cacheWrite5mTokens: 0,
    cacheWrite1hTokens: 0,
    cacheReadTokens: 50,
    reasoningTokens: 1,
    provenance: 'provider-reported-usage/catalog-rates',
    rates: [{ tier: 200_000, input: 0.000001, output: 0.000004, cacheRead: 0.000001 }],
  };
}

type SuiteTask = (typeof ORCHESTRATION_SUITE_V1.tasks)[number];
/** Overrides one scripted reply; undefined falls through to the default script. */
type Script = (request: { body: Wire; task: SuiteTask; directory: string; child: boolean }) => unknown;

const toolUse = (name: string, args: unknown) => ({
  type: 'tool_use',
  tools: [{ id: `${name}-0`, name, arguments: JSON.stringify(args) }],
});
const writeSolution = (task: SuiteTask, directory: string) => ({
  type: 'tool_use',
  tools: Object.entries(task.referenceSolution).map(([path, content], index) => ({
    id: `write-${index}`,
    name: 'file_write',
    arguments: JSON.stringify({ path: join(directory, path), content }),
  })),
});

interface ServerOptions {
  spawn?: number;
  /** The parent spawns (`spawn` workers, default 1) only when its message carries the delegation brief. */
  obeyBrief?: boolean;
  /** session_spawn arguments; the default is the task's prompt with its contract. */
  spawnArgs?: (task: SuiteTask, index: number) => Record<string, unknown>;
  script?: Script;
  settled?: () => boolean;
  delayMs?: (body: Wire) => number;
}

/**
 * A scripted server: arm A never writes, so every task fails;
 * arms B and C write the task's reference solution on a session's first request.
 * With `spawn`, the parent's first request starts that many workers instead.
 */
function scriptedServer(cells: readonly Cell[], options: ServerOptions = {}) {
  const spawn = (options.spawn ?? 0) > 0;
  const parents = new Map<string, string>();
  // Each cold cell gets a fresh fixture directory, so the n-th new directory is the n-th cell.
  const directories: string[] = [];
  const receipts: ReturnType<typeof receipt>[] = [];
  const late = new Set<string>();
  const wrote = new Set<string>();
  const spawned = new Set<string>();
  // One server run per scripted server, as a real server mints one per root identity.
  const serverRunId = randomUUID();
  const limits = {
    version: 1,
    maxProviderUsd: EVALUATION_LIMITS.usd,
    maxTokens: EVALUATION_LIMITS.totalTokens,
    maxRequests: EVALUATION_LIMITS.requests,
    modelIds: [premium.id, worker.id],
  };
  const snapshot = () => ({
    version: 1,
    limits,
    revision: 1,
    committedProviderUsd: 0,
    committedTokens: 0,
    committedRequests: receipts.length,
    // Until `settled` turns true the last cell's receipts stay pending, with no cost yet; a pending
    // receipt earlier would hold back the next dispatch.
    receipts:
      options.settled && !options.settled()
        ? receipts.map(entry => {
            if (!late.has(entry.requestId)) return entry;
            const { providerUsd: _cost, provenance: _provenance, ...rest } = entry;
            return { ...rest, revision: 1, status: 'pending' };
          })
        : receipts,
  });
  const completions: Wire[] = [];
  const axios = {
    get: vi.fn(async () => ({ data: snapshot() })),
    post: vi.fn(async (url: string, body: Wire) => {
      if (url === '/api/v1/completion-runs')
        return { data: { runId: serverRunId, createdAt: new Date().toISOString(), evaluation: snapshot() } };
      completions.push(body);
      receipts.push(receipt(body.evaluation.requestId, body.model));
      const text = JSON.stringify(body.messages);
      const stream = new PassThrough();
      const delay = options.delayMs?.(body) ?? 0;
      setTimeout(() => {
        const directory = text.match(/Working directory[^\n]*?([^\s"\\]+\/project)/i)?.[1];
        if (directory && !directories.includes(directory)) directories.push(directory);
        if (directory && !parents.has(directory)) parents.set(directory, body.sessionId);
        if (directory && directories.indexOf(directory) === cells.length - 1) late.add(body.evaluation.requestId);
        const cell = directory ? cells[directories.indexOf(directory)] : undefined;
        const task = ORCHESTRATION_SUITE_V1.tasks.find(candidate => candidate.id === cell?.task);
        const scripted =
          directory && task
            ? options.script?.({ body, task, directory, child: parents.get(directory) !== body.sessionId })
            : undefined;
        const child = directory ? parents.get(directory) !== body.sessionId : false;
        const delegate = options.obeyBrief
          ? !child && text.includes(DELEGATION_MARKER)
          : spawn && body.model === premium.id;
        if (scripted !== undefined) stream.write(frame(scripted));
        else if (delegate && task && !spawned.has(directory!)) {
          spawned.add(directory!);
          stream.write(
            frame({
              type: 'tool_use',
              tools: Array.from({ length: options.spawn ?? 1 }, (_, index) => ({
                id: `spawn-${index}`,
                name: 'session_spawn',
                arguments: JSON.stringify(
                  options.spawnArgs?.(task, index) ?? {
                    prompt: task.prompt,
                    title: `${task.id}-${index}`,
                    contract: task.contract,
                  }
                ),
              })),
            })
          );
        } else if (
          directory &&
          task &&
          cell?.arm !== 'A' &&
          (options.obeyBrief ? child || !spawned.has(directory) : !spawn || body.model === worker.id) &&
          !wrote.has(body.sessionId)
        ) {
          wrote.add(body.sessionId);
          stream.write(frame(writeSolution(task, directory)));
        } else stream.write(frame({ type: 'content', text: 'Done.' }));
        stream.end(frame('[DONE]'));
      }, delay);
      return { data: stream, status: 200 };
    }),
  };
  const api = {
    getAxiosInstance: () => axios,
    get: async (url: string) =>
      url === '/api/models'
        ? {
            models: [premium, worker].map(option => ({
              ...option,
              type: 'text',
              contextWindow: 131072,
              max_tokens: 2048,
              supportsTools: true,
            })),
          }
        : {},
  };
  const auth = {
    getSessionBoundApiClient: () => api,
    getState: () => ({ environment: { url: 'https://fixture.invalid' } }),
  } as unknown as AuthService;
  return { auth, completions, axios, receipts };
}

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

/** Runs one arm over the whole suite against the scripted server and returns the saved run. */
async function runArm(
  arm: 'A' | 'B' | 'C',
  server: ServerOptions = {},
  settings: { maxWorkers?: number; maxEscalationsPerTask?: number } = {},
  before?: (root: string, config: ReturnType<typeof evaluationConfigSchema.parse>, cells: Cell[]) => Promise<Cell[]>
) {
  const root = await mkdtemp(join(tmpdir(), 'b4m-orchestration-scenario-'));
  roots.push(root);
  const config = evaluationConfigSchema.parse({
    version: 1,
    suite: 'orchestration',
    orchestration: {
      premiumModelId: premium.id,
      workerModelId: worker.id,
      orchestrationArms: [arm],
      temperatures: ['cold'],
      spendCapUsd: EVALUATION_LIMITS.usd,
      maxWorkers: 1,
      ...settings,
    },
  });
  let cells = evaluationCells(config.orchestration!, ORCHESTRATION_SUITE_V1.tasks);
  if (before) cells = await before(root, config, cells);
  const { auth, completions } = scriptedServer(cells, server);
  await runOrchestrationEvaluation(auth, root, config, SETTLE);
  const saved = JSON.parse(await readFile(join(root, orchestrationRunFiles(config.orchestration!).results), 'utf8'));
  expect(saved.status, JSON.stringify(saved).slice(0, 2000)).toBe('complete');
  const [result] = saved.results.map((r: unknown) => orchestrationResultSchema.parse(r)) as OrchestrationResult[];
  return { result, completions, root, config, report: buildOrchestrationReport([result]) };
}

describe('orchestration evaluation on scripted responses', () => {
  it('orchestrationDryRun: runs arms A/B/C over the whole suite and writes a sanitized report', async () => {
    const root = await mkdtemp(join(tmpdir(), 'b4m-orchestration-eval-'));
    roots.push(root);
    const config = evaluationConfigSchema.parse({
      version: 1,
      suite: 'orchestration',
      orchestration: {
        premiumModelId: premium.id,
        workerModelId: worker.id,
        temperatures: ['cold'],
        spendCapUsd: EVALUATION_LIMITS.usd,
        maxWorkers: 1,
      },
    });
    const { auth, completions } = scriptedServer(evaluationCells(config.orchestration!, ORCHESTRATION_SUITE_V1.tasks), {
      obeyBrief: true,
    });
    await runOrchestrationEvaluation(auth, root, config, SETTLE);
    const saved = JSON.parse(await readFile(join(root, orchestrationRunFiles(config.orchestration!).results), 'utf8'));
    expect(saved.status, JSON.stringify(saved).slice(0, 2000)).toBe('complete');
    const results: OrchestrationResult[] = saved.results.map((result: unknown) =>
      orchestrationResultSchema.parse(result)
    );
    const report = buildOrchestrationReport(results, {
      command: 'controlled-cost-evaluation --dry-run --suite=orchestration',
      config,
    });
    const out = process.env.B4M_ORCHESTRATION_DRY_RUN_OUT ?? join(tmpdir(), 'b4m-orchestration-dry-run');
    await mkdir(out, { recursive: true });
    const serialized = serializeOrchestrationReport(report);
    await writeFile(join(out, 'report.json'), serialized);

    const taskCount = ORCHESTRATION_SUITE_V1.tasks.length;
    expect(report.cells.map(cell => cell.arm)).toEqual(['A', 'B', 'C']);
    for (const cell of report.cells) {
      expect(Object.values(cell.byType).reduce((n, row) => n + row.accepted + row.rejected + row.unresolved, 0)).toBe(
        taskCount
      );
    }
    const [a, b, c] = report.cells;
    expect(a.accepted).toBe(0);
    expect(a.workerCount).toBe(0);
    expect(a.costPerAcceptedUsd).toBeNull();
    expect(a.providerUsd).toBeGreaterThan(0);
    expect(b.accepted).toBe(taskCount);
    // Pinned on purpose: the evaluation's write tools stay file_write-only, and the openai fixture
    // worker is offered apply_patch instead, so only arm C's direct-small task (kept on the parent) lands.
    expect(c.accepted).toBe(1);
    expect([a, b, c].map(cell => cell.byType['delegation-required'].accepted)).toEqual([0, 1, 0]);
    expect(
      results.map(result => result.outcomes.find(outcome => outcome.task === 'regional-sales')?.workerCount)
    ).toEqual([0, 1, 1]);
    expect(b.workerCount).toBeGreaterThan(0);
    expect(c.workerCount).toBeGreaterThan(0);
    expect(b.workerDispatchFailures).toEqual([]);
    expect(c.workerDispatchFailures).toEqual([]);
    const armC = report.breakdown.filter(row => row.arm === 'C' && row.role === 'implementation');
    expect(armC.length, JSON.stringify(report.breakdown)).toBeGreaterThan(0);
    expect(armC.every(row => row.model === worker.id)).toBe(true);
    // Every request reached the report, the failing arm's repairs included.
    expect(report.cells.reduce((n, cell) => n + cell.attempts, 0)).toBe(completions.length);
    expect(a.attempts).toBeGreaterThan(taskCount);
    const unattributed = results.flatMap(r => r.attempts.filter(attempt => attempt.role === 'unattributed'));
    expect(report.cells.reduce((n, cell) => n + cell.unattributed.length, 0)).toBe(unattributed.length);
    expect(serialized).not.toContain(root);
    expect(serialized).not.toContain(tmpdir());
    for (const task of ORCHESTRATION_SUITE_V1.tasks) expect(serialized).not.toContain(task.prompt);
    for (const body of completions) expect(serialized).not.toContain(body.sessionId);
  }, 120_000);

  it.each(['B', 'C'] as const)(
    'routes arm %s worker turns to the arm policy model',
    async arm => {
      const root = await mkdtemp(join(tmpdir(), 'b4m-orchestration-route-'));
      roots.push(root);
      const config = evaluationConfigSchema.parse({
        version: 1,
        suite: 'orchestration',
        orchestration: {
          premiumModelId: premium.id,
          workerModelId: worker.id,
          orchestrationArms: [arm],
          temperatures: ['cold'],
          spendCapUsd: EVALUATION_LIMITS.usd,
          maxWorkers: 1,
        },
      });
      const cells = evaluationCells(config.orchestration!, ORCHESTRATION_SUITE_V1.tasks);
      const { auth, completions } = scriptedServer(cells, { spawn: 1 });
      await runOrchestrationEvaluation(auth, root, config, SETTLE);
      const saved = JSON.parse(
        await readFile(join(root, orchestrationRunFiles(config.orchestration!).results), 'utf8')
      );
      expect(saved.status).toBe('complete');
      const report = buildOrchestrationReport(saved.results.map((r: unknown) => orchestrationResultSchema.parse(r)));
      const expectedWorker = arm === 'C' ? worker.id : premium.id;
      const workerRows = report.breakdown.filter(row => row.role === 'implementation');
      expect(workerRows.length, JSON.stringify(report.breakdown)).toBeGreaterThan(0);
      expect(workerRows.every(row => row.model === expectedWorker)).toBe(true);
      expect(report.breakdown.filter(row => row.role === 'parent').every(row => row.model === premium.id)).toBe(true);
      expect(report.cells[0].workerCount).toBeGreaterThan(0);
      if (arm === 'B') expect(completions.every(body => body.model === premium.id)).toBe(true);
    },
    120_000
  );

  it.each(['A', 'B', 'C'] as const)(
    'arm %s asks the parent to delegate exactly the worker task types',
    async arm => {
      const briefed = new Map<string, boolean>();
      await runArm(arm, {
        script: ({ body, task, child }) => {
          if (!child && !briefed.has(task.type))
            briefed.set(task.type, JSON.stringify(body.messages).includes(DELEGATION_MARKER));
          return undefined;
        },
      });
      expect(briefed.size).toBe(ORCHESTRATION_SUITE_V1.tasks.length);
      for (const [type, carried] of briefed)
        expect(carried, type).toBe(arm !== 'A' && WORKER_TASK_TYPES.has(type as SuiteTask['type']));
    },
    120_000
  );

  it.each([1, 2])(
    'refuses a worker spawn past maxWorkers=%i and counts only the started ones',
    async maxWorkers => {
      const { result, completions } = await runArm('C', { spawn: 3 }, { maxWorkers });
      expect(result.outcomes.map(outcome => outcome.workerCount)).toEqual(
        ORCHESTRATION_SUITE_V1.tasks.map(() => maxWorkers)
      );
      const workerSessions = new Set(completions.filter(body => body.model === worker.id).map(body => body.sessionId));
      expect(workerSessions.size).toBe(maxWorkers * ORCHESTRATION_SUITE_V1.tasks.length);
    },
    120_000
  );

  it('counts a free-text spawn as a worker and leaves its attempts unattributed', async () => {
    const { result } = await runArm('C', {
      spawn: 1,
      spawnArgs: (task, index) => ({ prompt: task.prompt, title: `${task.id}-${index}` }),
    });
    expect(result.outcomes.map(outcome => outcome.workerCount)).toEqual(ORCHESTRATION_SUITE_V1.tasks.map(() => 1));
    expect(result.attempts.some(attempt => attempt.role === 'unattributed')).toBe(true);
    expect(result.attempts.every(attempt => attempt.role === 'parent' || attempt.role === 'unattributed')).toBe(true);
    for (const outcome of result.outcomes)
      expect(outcome.failures.includes('worker-dispatch:no-contract'), outcome.task).toBe(
        WORKER_TASK_TYPES.has(outcome.type)
      );
  }, 120_000);

  it.each(['B', 'C'] as const)(
    'rejects an arm %s worker task the parent did itself and names the missing dispatch',
    async arm => {
      const { result } = await runArm(arm);
      expect(result.outcomes).toHaveLength(ORCHESTRATION_SUITE_V1.tasks.length);
      for (const outcome of result.outcomes) {
        const delegated = WORKER_TASK_TYPES.has(outcome.type);
        expect(outcome.accepted, outcome.task).toBe(!delegated);
        expect(outcome.workerCount, outcome.task).toBe(0);
        expect(outcome.failures.includes('worker-dispatch:no-worker'), outcome.task).toBe(delegated);
      }
    },
    120_000
  );

  it('names a contract that never reached the arm C worker model', async () => {
    const { result } = await runArm('C', {
      obeyBrief: true,
      spawnArgs: (task, index) => ({
        prompt: task.prompt,
        title: `${task.id}-${index}`,
        contract: { ...task.contract, role: 'exploration' },
      }),
    });
    const delegated = result.outcomes.filter(outcome => WORKER_TASK_TYPES.has(outcome.type));
    expect(delegated.length).toBeGreaterThan(0);
    for (const outcome of delegated) {
      expect(outcome.accepted, outcome.task).toBe(false);
      expect(outcome.workerCount, outcome.task).toBeGreaterThan(0);
      expect(outcome.failures, outcome.task).toContain('worker-dispatch:worker-model-unused');
    }
  }, 120_000);

  it('names a refused spawn when the parent asks for a model outside the policy', async () => {
    const { result } = await runArm('C', {
      obeyBrief: true,
      spawnArgs: (task, index) => ({
        prompt: task.prompt,
        title: `${task.id}-${index}`,
        contract: task.contract,
        requested_model_id: 'model-outside-policy',
      }),
    });
    const delegated = result.outcomes.filter(outcome => WORKER_TASK_TYPES.has(outcome.type));
    expect(delegated.length).toBeGreaterThan(0);
    for (const outcome of delegated) {
      expect(outcome.workerCount, outcome.task).toBe(0);
      expect(outcome.failures, outcome.task).toContain('worker-dispatch:spawn-refused');
    }
  }, 120_000);

  it('gives a refused spawn its worker slot back, so a corrected spawn still starts under maxWorkers=1', async () => {
    const refused = new Set<string>();
    const { result } = await runArm('C', {
      obeyBrief: true,
      // The parent's first spawn names a model outside the policy; its next turn retries with a valid one.
      script: ({ body, task, directory, child }) => {
        if (child || refused.has(directory) || !JSON.stringify(body.messages).includes(DELEGATION_MARKER))
          return undefined;
        refused.add(directory);
        return {
          type: 'tool_use',
          tools: [
            {
              id: 'spawn-refused',
              name: 'session_spawn',
              arguments: JSON.stringify({
                prompt: task.prompt,
                title: `${task.id}-refused`,
                contract: task.contract,
                requested_model_id: 'model-outside-policy',
              }),
            },
          ],
        };
      },
    });
    const delegated = result.outcomes.filter(outcome => WORKER_TASK_TYPES.has(outcome.type));
    expect(delegated.length).toBeGreaterThan(0);
    for (const outcome of delegated) expect(outcome.workerCount, outcome.task).toBe(1);
  }, 120_000);

  it('attributes a role-only spawn to its role and routes it to the arm C worker model', async () => {
    const { result } = await runArm('C', {
      spawn: 1,
      spawnArgs: (task, index) => ({ prompt: task.prompt, title: `${task.id}-${index}`, role: 'implementation' }),
    });
    expect(result.outcomes.map(outcome => outcome.workerCount)).toEqual(ORCHESTRATION_SUITE_V1.tasks.map(() => 1));
    const implementation = result.attempts.filter(attempt => attempt.role === 'implementation');
    expect(implementation.length).toBeGreaterThan(0);
    expect(implementation.every(attempt => attempt.model === worker.id)).toBe(true);
    expect(result.attempts.some(attempt => attempt.role === 'unattributed')).toBe(false);
  }, 120_000);

  it('does not accept a task on the model claim alone: a completed report without the files is rejected', async () => {
    const reported = new Set<string>();
    const { result, report } = await runArm('C', {
      spawn: 1,
      script: ({ body, task, child }) => {
        if (!child) return undefined;
        if (reported.has(body.sessionId)) return { type: 'content', text: 'All acceptance criteria are met.' };
        reported.add(body.sessionId);
        return toolUse('task_report', {
          report: {
            status: 'completed',
            changedPaths: Object.keys(task.referenceSolution),
            verification: task.contract.acceptanceCriteria.map(criterion => ({
              criterion,
              command: 'self-check',
              outcome: 'passed',
              evidence: 'Checked by reading the output.',
            })),
            unmetCriteria: [],
            handoff: 'Every criterion holds.',
          },
        });
      },
    });
    expect(reported.size).toBeGreaterThan(0);
    for (const outcome of result.outcomes) {
      const task = ORCHESTRATION_SUITE_V1.tasks.find(candidate => candidate.id === outcome.task)!;
      expect(outcome.accepted, outcome.task).toBe(false);
      expect(outcome.failures.length, outcome.task).toBeGreaterThan(0);
      expect(outcome.retries, outcome.task).toBe(task.maxRepairs);
    }
    expect(result.attempts.some(attempt => attempt.kind === 'repair')).toBe(true);
    expect(report.cells[0].accepted).toBe(0);
    expect(report.cells[0].costPerAcceptedUsd).toBeNull();
  }, 120_000);

  it('reruns with the checkpoint moved aside on a fresh run that counts none of the earlier run', async () => {
    const root = await mkdtemp(join(tmpdir(), 'b4m-orchestration-scenario-'));
    roots.push(root);
    const config = evaluationConfigSchema.parse({
      version: 1,
      suite: 'orchestration',
      orchestration: {
        premiumModelId: premium.id,
        workerModelId: worker.id,
        orchestrationArms: ['B'],
        temperatures: ['cold'],
        spendCapUsd: EVALUATION_LIMITS.usd,
        maxWorkers: 1,
      },
    });
    const cells = evaluationCells(config.orchestration!, ORCHESTRATION_SUITE_V1.tasks);
    const files = orchestrationRunFiles(config.orchestration!);
    const results = join(root, files.results);
    const read = async () => {
      const saved = JSON.parse(await readFile(results, 'utf8'));
      expect(saved.status).toBe('complete');
      return orchestrationResultSchema.parse(saved.results[0]);
    };
    await runOrchestrationEvaluation(scriptedServer(cells, { obeyBrief: true }).auth, root, config, SETTLE);
    const first = await read();
    expect(first.attempts.length).toBeGreaterThan(0);
    await rename(join(root, files.checkpoint), join(root, 'checkpoint-orchestration.earlier.json'));
    await rename(results, join(root, 'results-orchestration.earlier.json'));
    const rerun = scriptedServer(cells, { obeyBrief: true });
    await runOrchestrationEvaluation(rerun.auth, root, config, SETTLE);
    const second = await read();
    // One ledger row per completion this run sent, none carried over from the earlier run.
    expect(second.attempts).toHaveLength(rerun.completions.length);
    expect(second.outcomes.map(outcome => outcome.accepted)).toEqual(first.outcomes.map(outcome => outcome.accepted));
  }, 120_000);

  it('keeps the attempts a stopped cell paid for, through the stop and a crash resume', async () => {
    const root = await mkdtemp(join(tmpdir(), 'b4m-orchestration-scenario-'));
    roots.push(root);
    const config = evaluationConfigSchema.parse({
      version: 1,
      suite: 'orchestration',
      orchestration: {
        premiumModelId: premium.id,
        workerModelId: worker.id,
        orchestrationArms: ['B'],
        temperatures: ['cold'],
        spendCapUsd: EVALUATION_LIMITS.usd,
        maxWorkers: 1,
      },
    });
    const cells = evaluationCells(config.orchestration!, ORCHESTRATION_SUITE_V1.tasks);
    const target = ORCHESTRATION_SUITE_V1.tasks.find(task => task.id === cells[1].task)!;
    const { auth, completions } = scriptedServer(cells);
    const send = ChatService.prototype.send;
    // The target cell's first turn is paid for, then the cell throws.
    const spy = vi.spyOn(ChatService.prototype, 'send').mockImplementation(async function (
      this: ChatService,
      ...args: Parameters<ChatService['send']>
    ) {
      const sent = await send.apply(this, args);
      if (!String(args[1]).startsWith(target.prompt)) return sent;
      while (this.isSessionBusy(args[0])) await new Promise(resolve => setTimeout(resolve, 20));
      throw new Error('Fixture send failed.');
    });
    try {
      await runOrchestrationEvaluation(auth, root, config, SETTLE);
    } finally {
      spy.mockRestore();
    }
    const saved = async () =>
      JSON.parse(await readFile(join(root, orchestrationRunFiles(config.orchestration!).results), 'utf8'));
    const stopped = await saved();
    expect(stopped.status).toBe('stopped-recovery-or-authorization-required');
    expect(stopped.reason).toBe('Fixture send failed.');
    const stoppedResult = orchestrationResultSchema.parse(stopped.results[0]);
    const paid = stoppedResult.attempts.filter(attempt => attempt.task === target.id);
    expect(paid.length).toBeGreaterThan(0);
    expect(paid.every(attempt => attempt.role === 'parent' && attempt.providerUsd !== null)).toBe(true);
    // The stop is the cell's failure; it is not also counted as a missed dispatch.
    expect(stoppedResult.outcomes.at(-1)).toMatchObject({
      task: target.id,
      accepted: false,
      failures: ['The cell stopped: Fixture send failed.'],
    });

    // A crash after the paid turn: the checkpoint still marks the cell in flight and holds none of its rows.
    const checkpointPath = join(root, orchestrationRunFiles(config.orchestration!).checkpoint);
    const checkpoint = JSON.parse(await readFile(checkpointPath, 'utf8'));
    checkpoint.inFlight = true;
    checkpoint.cellIndex = 1;
    for (const result of checkpoint.results as OrchestrationResult[]) {
      result.attempts = result.attempts.filter(attempt => attempt.task !== target.id);
      result.outcomes = result.outcomes.filter(outcome => outcome.task !== target.id);
    }
    await writeFile(checkpointPath, JSON.stringify(checkpoint));
    const before = completions.length;
    await runOrchestrationEvaluation(auth, root, config, SETTLE);
    const resumed = await saved();
    expect(resumed.status).toBe('complete');
    const result = orchestrationResultSchema.parse(resumed.results[0]);
    expect(result.attempts.filter(attempt => attempt.task === target.id)).toEqual(paid);
    expect(result.outcomes.find(outcome => outcome.task === target.id)).toMatchObject({
      accepted: false,
      failures: ['interrupted-not-replayed'],
    });
    for (const body of completions.slice(before)) expect(JSON.stringify(body.messages)).not.toContain(target.prompt);
    expect(result.outcomes).toHaveLength(ORCHESTRATION_SUITE_V1.tasks.length);
    for (const outcome of result.outcomes.filter(outcome => outcome.task !== target.id))
      expect(outcome.accepted, outcome.task).toBe(!WORKER_TASK_TYPES.has(outcome.type));
  }, 120_000);

  it('denies a worker upgrade when the committed spend leaves no room under the cap', async () => {
    const target = ORCHESTRATION_SUITE_V1.tasks[0].id;
    const asked = new Set<string>();
    const committed = vi.spyOn(EvaluationBudget.prototype, 'committedUsd').mockImplementation(function (
      this: EvaluationBudget
    ) {
      return this.capUsd;
    });
    try {
      const { result, completions } = await runArm(
        'C',
        {
          spawn: 1,
          script: ({ body, task, child }) => {
            if (!child || task.id !== target) return undefined;
            if (asked.has(body.sessionId)) return { type: 'content', text: 'Done.' };
            asked.add(body.sessionId);
            return toolUse('task_report', {
              report: {
                status: 'escalation-requested',
                reason: 'The task needs a stronger model.',
                evidence: ['The first attempt could not resolve the rules.'],
                decisionId: `first-${body.sessionId}`,
              },
            });
          },
        },
        { maxEscalationsPerTask: 2 }
      );
      expect(asked.size).toBe(1);
      const [child] = asked;
      expect(completions.some(body => body.sessionId === child && body.model === premium.id)).toBe(false);
      expect(result.outcomes.find(entry => entry.task === target)!.escalations).toBe(0);
      expect(result.attempts.some(attempt => attempt.kind === 'escalation')).toBe(false);
    } finally {
      committed.mockRestore();
    }
  }, 120_000);

  it('records a refused escalation decision on its cell and keeps running the other cells', async () => {
    const target = ORCHESTRATION_SUITE_V1.tasks[0].id;
    const asked = new Set<string>();
    const original = ChatService.prototype.actOnTask;
    // Only the harness decides as a null caller; the worker's own task_report still goes through.
    const act = vi.spyOn(ChatService.prototype, 'actOnTask').mockImplementation(async function (
      this: ChatService,
      callerId,
      sessionId,
      value
    ) {
      if (callerId === null) throw new Error('Wait for the current attempt to stop before deciding.');
      return original.call(this, callerId, sessionId, value);
    });
    try {
      const { result } = await runArm(
        'C',
        {
          spawn: 1,
          script: ({ body, task, child }) => {
            if (!child || task.id !== target) return undefined;
            if (asked.has(body.sessionId)) return { type: 'content', text: 'Done.' };
            asked.add(body.sessionId);
            return toolUse('task_report', {
              report: {
                status: 'escalation-requested',
                reason: 'The task needs a stronger model.',
                evidence: ['The first attempt could not resolve the rules.'],
                decisionId: `first-${body.sessionId}`,
              },
            });
          },
        },
        { maxEscalationsPerTask: 2 }
      );
      expect(act).toHaveBeenCalledWith(null, expect.any(String), expect.objectContaining({ kind: 'upgrade' }));
      const outcome = result.outcomes.find(entry => entry.task === target)!;
      expect(outcome.escalations).toBe(0);
      expect(outcome.failures).toContain(
        'The escalation decision was refused: Wait for the current attempt to stop before deciding.'
      );
      expect(result.outcomes.map(entry => entry.task)).toEqual(ORCHESTRATION_SUITE_V1.tasks.map(task => task.id));
    } finally {
      act.mockRestore();
    }
  }, 120_000);

  it('fills a provider cost whose receipt settles only after its cell was collected', async () => {
    let settled = false;
    const pause = EvaluationBudget.prototype.pauseDispatch;
    const spy = vi.spyOn(EvaluationBudget.prototype, 'pauseDispatch').mockImplementation(function (
      this: EvaluationBudget
    ) {
      settled = true;
      pause.call(this);
    });
    try {
      const { result } = await runArm('A', { settled: () => settled });
      expect(result.attempts.length).toBeGreaterThanOrEqual(ORCHESTRATION_SUITE_V1.tasks.length);
      expect(result.attempts.map(attempt => attempt.providerUsd)).toEqual(result.attempts.map(() => 0.001));
      expect(result.attempts.map(attempt => attempt.usage.output)).toEqual(result.attempts.map(() => 4));
    } finally {
      spy.mockRestore();
    }
  }, 120_000);

  it('fills a late provider cost from an earlier process when the run is started again', async () => {
    const root = await mkdtemp(join(tmpdir(), 'b4m-orchestration-scenario-'));
    roots.push(root);
    const config = evaluationConfigSchema.parse({
      version: 1,
      suite: 'orchestration',
      orchestration: {
        premiumModelId: premium.id,
        workerModelId: worker.id,
        orchestrationArms: ['A'],
        temperatures: ['cold'],
        spendCapUsd: EVALUATION_LIMITS.usd,
        maxWorkers: 1,
      },
    });
    let settled = false;
    const { auth } = scriptedServer(evaluationCells(config.orchestration!, ORCHESTRATION_SUITE_V1.tasks), {
      settled: () => settled,
    });
    const costs = async () => {
      const saved = JSON.parse(
        await readFile(join(root, orchestrationRunFiles(config.orchestration!).results), 'utf8')
      );
      return (saved.results[0] as OrchestrationResult).attempts.map(attempt => attempt.providerUsd);
    };
    await runOrchestrationEvaluation(auth, root, config, SETTLE);
    expect(await costs()).toContain(null);
    // The receipts turn final while no process runs; the next start has no cell of its own to collect.
    settled = true;
    await runOrchestrationEvaluation(auth, root, config, SETTLE);
    const filled = await costs();
    expect(filled).toEqual(filled.map(() => 0.001));
  }, 120_000);

  it('keeps each arm and temperature subset in its own ledger file', async () => {
    const { root, config } = await runArm('B');
    const files = await readdir(root);
    expect(files).toContain(orchestrationRunFiles(config.orchestration!).budget);
    expect(files).toContain('budget-orchestration-B-cold.sqlite');
    expect(files).not.toContain('budget-orchestration.sqlite');
  }, 120_000);

  it('resumes a stopped run at the next cell without replaying the interrupted one', async () => {
    let interrupted: Cell | undefined;
    const { result, completions } = await runArm('B', {}, {}, async (root, config, cells) => {
      interrupted = cells[0];
      await writeFile(
        join(root, orchestrationRunFiles(config.orchestration!).checkpoint),
        JSON.stringify({
          version: 1,
          suiteRevision: ORCHESTRATION_SUITE_V1.suiteRevision,
          config,
          cellIndex: 0,
          inFlight: true,
          prefixes: {},
          sessionOrdinals: {},
          results: [],
        })
      );
      return cells.slice(1);
    });
    const stopped = ORCHESTRATION_SUITE_V1.tasks.find(task => task.id === interrupted!.task)!;
    expect(result.outcomes[0]).toMatchObject({
      task: stopped.id,
      accepted: false,
      failures: ['interrupted-not-replayed'],
    });
    expect(result.attempts.some(attempt => attempt.task === stopped.id)).toBe(false);
    for (const body of completions) expect(JSON.stringify(body.messages)).not.toContain(stopped.prompt);
    for (const outcome of result.outcomes.slice(1))
      expect(outcome.accepted, outcome.task).toBe(!WORKER_TASK_TYPES.has(outcome.type));
    expect(result.outcomes).toHaveLength(ORCHESTRATION_SUITE_V1.tasks.length);
  }, 120_000);

  it.each(['B', 'C'] as const)(
    'bounds arm %s worker escalation: within policy one upgrade, then the per-task limit denies',
    async arm => {
      const target = ORCHESTRATION_SUITE_V1.tasks[0].id;
      const asked: string[] = [];
      const { result, completions } = await runArm(
        arm,
        {
          spawn: 1,
          script: ({ body, task, child }) => {
            if (!child || task.id !== target) return undefined;
            // In arm C an upgraded attempt runs on the premium model and asks once more.
            const decision = arm === 'C' && body.model === premium.id ? 'second' : 'first';
            const key = `${body.sessionId}/${decision}`;
            if (asked.includes(key)) return { type: 'content', text: 'Done.' };
            asked.push(key);
            return toolUse('task_report', {
              report: {
                status: 'escalation-requested',
                reason: 'The task needs a stronger model.',
                evidence: ['The first attempt could not resolve the rules.'],
                decisionId: `${decision}-${body.sessionId}`,
              },
            });
          },
        },
        { maxEscalationsPerTask: 1 }
      );
      const outcome = result.outcomes.find(entry => entry.task === target)!;
      const childSessions = new Set(asked.map(entry => entry.split('/')[0]));
      expect(childSessions.size).toBe(1);
      const [child] = childSessions;
      const upgradedTurns = completions.filter(body => body.sessionId === child && body.model === premium.id);
      if (arm === 'C') {
        // The upgraded attempt asked again and was denied at the per-task limit.
        expect(asked).toEqual([`${child}/first`, `${child}/second`]);
        expect(outcome.escalations).toBe(1);
        expect(upgradedTurns.length).toBeGreaterThan(0);
        expect(result.attempts.some(attempt => attempt.task === target && attempt.kind === 'escalation')).toBe(true);
      } else {
        // Arm B allows no escalation role, so the request is denied outright.
        expect(asked).toEqual([`${child}/first`]);
        expect(outcome.escalations).toBe(0);
        expect(result.attempts.some(attempt => attempt.kind === 'escalation')).toBe(false);
      }
    },
    120_000
  );

  it('waits for a worker turn to stop before acting on its escalation request', async () => {
    const target = ORCHESTRATION_SUITE_V1.tasks[0].id;
    const asked = new Set<string>();
    const { result } = await runArm(
      'C',
      {
        spawn: 1,
        script: ({ body, task, child }) => {
          if (!child || task.id !== target || body.model !== worker.id) return undefined;
          if (asked.has(body.sessionId)) return { type: 'content', text: 'Done.' };
          asked.add(body.sessionId);
          return toolUse('task_report', {
            report: {
              status: 'escalation-requested',
              reason: 'The task needs a stronger model.',
              evidence: ['The first attempt could not resolve the rules.'],
              decisionId: `first-${body.sessionId}`,
            },
          });
        },
        // The worker's reply after its report is slow, so its turn is still running when the request shows.
        delayMs: body => (asked.has(body.sessionId) && body.model === worker.id ? 200 : 0),
      },
      { maxEscalationsPerTask: 1 }
    );
    expect(result.outcomes.find(entry => entry.task === target)!.escalations).toBe(1);
  }, 120_000);

  it('runs arms as separate runs in one directory and combines them into one report', async () => {
    const root = await mkdtemp(join(tmpdir(), 'b4m-orchestration-per-arm-'));
    roots.push(root);
    const tasks = ['fix-greeting', 'regional-sales'];
    const startCell = vi.spyOn(EvaluationBudget.prototype, 'startCell');
    const saved: unknown[] = [];
    for (const arm of ['A', 'B'] as const) {
      const config = evaluationConfigSchema.parse({
        version: 1,
        suite: 'orchestration',
        orchestration: {
          premiumModelId: premium.id,
          workerModelId: worker.id,
          orchestrationArms: [arm],
          temperatures: ['cold'],
          tasks,
          spendCapUsd: EVALUATION_LIMITS.usd,
          maxWorkers: 1,
        },
      });
      const cells = evaluationCells(
        config.orchestration!,
        ORCHESTRATION_SUITE_V1.tasks.filter(task => tasks.includes(task.id))
      );
      const { auth } = scriptedServer(cells, { obeyBrief: true });
      expect(await runOrchestrationEvaluation(auth, root, config, SETTLE)).toEqual({ status: 'complete' });
      saved.push(JSON.parse(await readFile(join(root, orchestrationRunFiles(config.orchestration!).results), 'utf8')));
    }
    // Each run's request share comes from its own two cells, not from the whole suite across three arms.
    expect(new Set(startCell.mock.calls.map(([share]) => share))).toEqual(
      new Set([Math.floor(EVALUATION_LIMITS.requests / tasks.length)])
    );
    startCell.mockRestore();
    const [armA, armB] = saved as Array<{ results: OrchestrationResult[] }>;
    expect(armA.results.map(result => result.run.arm)).toEqual(['A']);
    expect(armB.results.map(result => result.run.arm)).toEqual(['B']);
    const report = buildOrchestrationReport(combineOrchestrationRuns(saved).results);
    expect(report.cells.map(cell => cell.arm)).toEqual(['A', 'B']);
    expect(report.deltas['B-A']).toMatchObject({ sampleSize: tasks.length, acceptedDeltaSum: tasks.length });
  }, 120_000);
});

describe('orchestration evaluation admission refusals', () => {
  const rejection = (status: number, data: unknown) =>
    new AxiosError(`Request failed with status code ${status}`, 'ERR_BAD_REQUEST', undefined, undefined, {
      status,
      statusText: '',
      headers: {},
      config: { headers: new AxiosHeaders() },
      data,
    });

  async function setupRun() {
    const root = await mkdtemp(join(tmpdir(), 'b4m-orchestration-admission-'));
    roots.push(root);
    const config = evaluationConfigSchema.parse({
      version: 1,
      suite: 'orchestration',
      orchestration: {
        premiumModelId: premium.id,
        workerModelId: worker.id,
        orchestrationArms: ['B'],
        temperatures: ['cold'],
        spendCapUsd: EVALUATION_LIMITS.usd,
        maxWorkers: 1,
      },
    });
    const server = scriptedServer(evaluationCells(config.orchestration!, ORCHESTRATION_SUITE_V1.tasks));
    return { root, config, ...server };
  }

  it('ends the run on a 403 evaluation_not_enabled at mint and names the user allowlist setting', async () => {
    const { root, config, auth, axios } = await setupRun();
    axios.post.mockRejectedValueOnce(
      rejection(403, {
        error: 'Evaluation execution is not enabled for this account.',
        errorCode: 'evaluation_not_enabled',
      })
    );
    const outcome = await runOrchestrationEvaluation(auth, root, config, SETTLE);
    expect(outcome).toEqual({
      status: 'server-administrative-authorization-required',
      reason: expect.stringContaining('Controlled Evaluation: Allowed User IDs'),
    });
    expect(axios.post).toHaveBeenCalledTimes(1);
    const saved = JSON.parse(await readFile(join(root, orchestrationRunFiles(config.orchestration!).results), 'utf8'));
    expect(saved.reason).toBe(outcome.reason);
  });

  it('stops after the first completion a model allowlist refuses instead of running every cell', async () => {
    const { root, config, auth, axios, completions } = await setupRun();
    const original = axios.post.getMockImplementation()!;
    axios.post.mockImplementation(async (url: string, body: Wire) => {
      if (url === '/api/v1/completion-runs') return original(url, body);
      completions.push(body);
      throw rejection(
        400,
        new PassThrough().end(
          JSON.stringify({ error: 'Evaluation model is not enabled in the evaluationModelIds admin setting.' })
        )
      );
    });
    const outcome = await runOrchestrationEvaluation(auth, root, config, SETTLE);
    expect(completions).toHaveLength(1);
    expect(outcome).toEqual({
      status: 'server-administrative-authorization-required',
      reason: expect.stringContaining('Controlled Evaluation: Allowed Model IDs'),
    });
  }, 60_000);

  it('stops on the server budget refusal and records the refused attempt with no cost', async () => {
    const { root, config, auth, axios, completions, receipts } = await setupRun();
    const original = axios.post.getMockImplementation()!;
    const served = 3;
    axios.post.mockImplementation(async (url: string, body: Wire) => {
      if (url === '/api/v1/completion-runs' || completions.length < served) return original(url, body);
      completions.push(body);
      // What the server records for a completion its budget cap refused before any provider call.
      receipts.push({
        version: 1,
        requestId: body.evaluation.requestId,
        attemptId: body.evaluation.requestId,
        status: 'rejected-before-dispatch',
        revision: 1,
        modelId: body.model,
        backend: 'not-dispatched',
        pricingRevision: 'not-dispatched',
        maxProviderUsd: 0,
        maxTokens: 0,
        maxInputTokens: 0,
        maxOutputTokens: 0,
        rates: [],
      } as unknown as ReturnType<typeof receipt>);
      throw rejection(
        422,
        new PassThrough().end(
          JSON.stringify({
            error: 'Evaluation budget exhausted or model not admitted.',
            errorCode: 'evaluation_budget_exhausted',
          })
        )
      );
    });
    const outcome = await runOrchestrationEvaluation(auth, root, config, SETTLE);
    expect(outcome).toEqual({
      status: 'stopped-evaluation-budget-exhausted',
      reason: expect.stringContaining('evaluation budget is exhausted'),
    });
    expect(completions).toHaveLength(served + 1);
    const files = orchestrationRunFiles(config.orchestration!);
    const saved = JSON.parse(await readFile(join(root, files.results), 'utf8'));
    const [result] = saved.results.map((r: unknown) => orchestrationResultSchema.parse(r)) as OrchestrationResult[];
    expect(result.run.incomplete).toBe(true);
    const checkpoint = JSON.parse(await readFile(join(root, files.checkpoint), 'utf8'));
    expect(checkpoint.results[0].run.incomplete).toBeUndefined();
    expect(result.attempts.filter(attempt => attempt.usage.output !== null)).toHaveLength(served);
    const refused = result.attempts.filter(attempt => attempt.status === 'refused');
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({ providerUsd: null, usage: { output: null } });
    expect(result.outcomes.at(-1)).toMatchObject({ accepted: false, harnessLimited: true });
    const report = buildOrchestrationReport([result]);
    expect(report.cells[0].providerUsd).toBeNull();
  }, 60_000);
});
