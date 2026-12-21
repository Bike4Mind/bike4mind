import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { isAxiosError } from 'axios';
import { z } from 'zod';
import type { ChatModelOption, ChatSession } from '@shared/chat';
import { inheritancePolicy, type RolePolicy, type WorkerTask } from '@shared/orchestration';
import type { AuthService } from '../../auth/AuthService';
import { ChatService } from '../ChatService';
import { ModelCatalog } from '../ModelCatalog';
import { MessageQueue } from '../MessageQueue';
import { SessionStore } from '../SessionStore';
import { AccessStore } from '../tools/AccessStore';
import { bindEvaluationModel } from '../completions';
import {
  EvaluationAdmissionError,
  EvaluationBudgetExhaustedError,
  type LiveEvaluationOutcome,
} from '../evaluationAdmission';
import { EvaluationBudget, EVALUATION_LIMITS, evaluationContext } from '../evaluationBudget';
import { acquireLock, load, save, type EvaluationConfig, type OrchestrationConfig } from '../liveEvaluation';
import {
  WORKER_DISPATCH_PREFIX,
  WORKER_TASK_TYPES,
  delegationBrief,
  markIncompleteRun,
  normalizeUsage,
  orchestrationResultSchema,
  policyVersion,
  runCheck,
  selectOrchestrationTasks,
  sha256Canonical,
  type OrchestrationAttempt,
  type OrchestrationResult,
  type OrchestrationTask,
} from './suite';

export type Arm = 'A' | 'B' | 'C';
export type Temperature = 'cold' | 'warm';

/** Resolves both arm models by exact catalog id, refusing anything a fair comparison cannot run on. */
export function resolveArmModels(catalog: readonly ChatModelOption[], premiumId: string, workerId: string) {
  if (premiumId === workerId)
    throw new Error('The worker model must differ from the premium model, or arm C is arm B.');
  const resolve = (id: string, label: string) => {
    const model = catalog.find(candidate => candidate.id === id);
    if (!model) throw new Error(`The ${label} model is not in the catalog.`);
    if (model.disabled || model.unavailable) throw new Error(`The ${label} model is disabled or unavailable.`);
    if (!model.pricing || Object.keys(model.pricing).length === 0)
      throw new Error(`The ${label} model has no pricing.`);
    if (model.supportsTools === false) throw new Error(`The ${label} model cannot call tools.`);
    return model;
  };
  return { premium: resolve(premiumId, 'premium'), worker: resolve(workerId, 'worker') };
}

/** Arm A runs without orchestration; B runs every role on premium; C routes implementation to the worker. */
export function armPolicy(arm: Arm, premiumId: string, workerId: string): RolePolicy | null {
  if (arm === 'A') return null;
  return {
    version: 1,
    roles: {
      implementation: arm === 'C' ? workerId : premiumId,
      exploration: premiumId,
      review: premiumId,
    },
    allowedOverrides: [],
    escalation:
      arm === 'C'
        ? { mode: 'ask', allowedRoles: ['implementation'], allowedModels: [premiumId], maxAutomaticUpgrades: 0 }
        : { mode: 'ask', allowedRoles: [], allowedModels: [], maxAutomaticUpgrades: 0 },
  };
}

export type EscalationAction =
  { kind: 'upgrade'; modelId: string; decisionId: string } | { kind: 'deny'; reason: string; decisionId: string };

/**
 * The harness answers a worker's escalation request itself, since the policy stays in ask mode.
 * It upgrades only inside the policy, under the per-task count and while the projected spend fits the cap.
 */
export function decideEscalation(input: {
  task: WorkerTask;
  policy: RolePolicy;
  escalationsSoFar: number;
  maxEscalationsPerTask: number;
  committedUsd: number;
  projectedUsd: number;
  capUsd: number;
}): EscalationAction | null {
  const state = input.task.state;
  if (state.status !== 'escalation-requested') return null;
  const deny = (reason: string): EscalationAction => ({ kind: 'deny', reason, decisionId: state.decisionId });
  const modelId = state.requestedModelId ?? input.policy.escalation.allowedModels[0];
  if (!input.policy.escalation.allowedRoles.includes(input.task.contract.role))
    return deny('Escalation is not allowed for this role in this evaluation arm.');
  if (!modelId || !input.policy.escalation.allowedModels.includes(modelId))
    return deny('The requested model is outside the evaluation policy.');
  if (input.escalationsSoFar >= input.maxEscalationsPerTask)
    return deny('The evaluation escalation limit for this task is reached.');
  if (!(input.committedUsd + input.projectedUsd < input.capUsd))
    return deny('The evaluation spend cap leaves no room for an upgrade.');
  return { kind: 'upgrade', modelId, decisionId: state.decisionId };
}

export interface Cell {
  arm: Arm;
  temperature: Temperature;
  repeat: number;
  task: string;
}

/**
 * Arms alternate task by task, so a run cut short by the shared spend cap loses about the same work from each.
 * Each warm cell directly follows its cold sibling on the same prompt prefix, so it lands inside the cache TTL.
 */
export function evaluationCells(config: OrchestrationConfig, tasks: readonly OrchestrationTask[]): Cell[] {
  const cells: Cell[] = [];
  for (let repeat = 1; repeat <= config.repeats; repeat++)
    for (const task of tasks)
      for (const arm of config.orchestrationArms)
        for (const temperature of (['cold', 'warm'] as const).filter(value => config.temperatures.includes(value)))
          cells.push({ arm, temperature, repeat, task: task.id });
  return cells;
}

/**
 * Per-run file names. A run over a subset of arms, temperatures or tasks gets its own checkpoint, results and
 * budget ledger, so separate per-arm runs never resume or overwrite each other and each mints its own server
 * run (the ledger holds the server run identity). The full default run keeps the original names.
 */
export function orchestrationRunFiles(
  settings: Pick<OrchestrationConfig, 'orchestrationArms' | 'temperatures' | 'tasks'>
) {
  const parts: string[] = [];
  const arms = [...settings.orchestrationArms].sort();
  if (arms.join('') !== 'ABC') parts.push(arms.join(''));
  if (settings.temperatures.length !== 2) parts.push(...settings.temperatures);
  if (settings.tasks) parts.push(`tasks-${sha256Canonical([...settings.tasks].sort()).slice(0, 8)}`);
  const tag = parts.length ? `-${parts.join('-')}` : '';
  return {
    checkpoint: `checkpoint-orchestration${tag}.json`,
    results: `results-orchestration${tag}.json`,
    budget: `budget-orchestration${tag}.sqlite`,
  };
}

const cellKey = (cell: Pick<Cell, 'arm' | 'temperature' | 'repeat'>) =>
  `${cell.arm}/${cell.temperature}/${cell.repeat}`;

const checkpointSchema = z.object({
  version: z.literal(1),
  suiteRevision: z.string(),
  config: z.unknown(),
  cellIndex: z.number().int().nonnegative(),
  inFlight: z.boolean(),
  prefixes: z.record(z.string(), z.uuid()),
  sessionOrdinals: z.record(z.string(), z.number().int().nonnegative()),
  results: z.array(orchestrationResultSchema),
});
type Checkpoint = z.infer<typeof checkpointSchema>;

async function readTree(root: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true }))
    if (entry.isFile()) {
      const path = join(entry.parentPath, entry.name);
      files[relative(root, path)] = await readFile(path, 'utf8');
    }
  return files;
}

async function resetProject(root: string, files: Readonly<Record<string, string>>): Promise<void> {
  await rm(root, { recursive: true, force: true });
  await mkdir(root, { recursive: true });
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
}

const attemptStatus = (row: { status: string; rejectedBeforeDispatch: boolean }): OrchestrationAttempt['status'] =>
  row.rejectedBeforeDispatch
    ? 'refused'
    : row.status === 'failed-unknown-charge'
      ? 'failed'
      : row.status === 'unknown'
        ? 'interrupted'
        : 'completed';

const attemptUsage = (row: { usage: Record<string, number | undefined> | null }) =>
  normalizeUsage({
    uncachedInput: row.usage?.inputTokens,
    cacheWrite: row.usage?.cacheCreationInputTokens,
    cacheRead: row.usage?.cacheReadInputTokens,
    output: row.usage?.outputTokens,
    reasoning: row.usage?.reasoningTokens,
  });

// Without usage the cost is unknown, never 0, so a total that includes the attempt stays null.
const attemptUsd = (row: { status: string; usage: unknown; providerUsd: number | null }) =>
  row.status === 'complete' && row.usage ? row.providerUsd : null;

/** An error's message for the saved results, with filesystem paths and email addresses removed. */
export const reasonOf = (error: unknown) =>
  (error instanceof Error ? error.message : String(error))
    .slice(0, 1000)
    // Quoted first: a quoted path may hold spaces (a user name) the bare pattern stops at.
    .replace(/(['"`])[^'"`\\/]*[\\/][^'"`]*\1/g, '<path>')
    .split(homedir())
    .join('<home>')
    .replace(/(?:[A-Za-z]:)?(?:[\\/][\w.@~-]+){2,}[\\/]?/g, '<path>')
    .replace(/[^\s@'"`<>]+@[^\s@'"`<>.]+(?:\.[^\s@'"`<>.]+)+/g, '<email>')
    .slice(0, 200);

/** Whether `id`'s origin chain (child id to parent id) reaches `ancestor`; a cycle reaches nothing. */
export function descendsFrom(id: string, ancestor: string, origins: ReadonlyMap<string, string>): boolean {
  const seen = new Set<string>();
  for (let at = origins.get(id); at !== undefined && !seen.has(at); at = origins.get(at)) {
    if (at === ancestor) return true;
    seen.add(at);
  }
  return false;
}

/**
 * Fixed reason codes for a delegated (arm B/C worker-type) task the parent did not hand to a routed
 * worker; empty when it did. Codes only, so no model or error text reaches the report.
 */
export function dispatchFailures(input: {
  delegated: boolean;
  workers: number;
  /** Workers started with a task contract or a role. */
  structuredWorkers: number;
  /** The parent's transcript holds a session_spawn call that failed. */
  spawnRefused: boolean;
  /** Arm C: an implementation attempt ran on the worker model. Null in arm B. */
  workerModelUsed: boolean | null;
}): string[] {
  if (!input.delegated) return [];
  if (input.workers === 0) return [`${WORKER_DISPATCH_PREFIX}${input.spawnRefused ? 'spawn-refused' : 'no-worker'}`];
  if (input.structuredWorkers === 0) return [`${WORKER_DISPATCH_PREFIX}no-contract`];
  if (input.workerModelUsed === false) return [`${WORKER_DISPATCH_PREFIX}worker-model-unused`];
  return [];
}

async function sessionRoles(store: SessionStore): Promise<Map<string, OrchestrationAttempt['role']>> {
  const roles = new Map<string, OrchestrationAttempt['role']>();
  for (const { id } of await store.list()) {
    const session = await store.get(id);
    if (!session) continue;
    if (!session.origin) roles.set(id, 'parent');
    else {
      // A free-text spawn carries neither, so its attempts stay unattributed.
      const role = session.workerTask?.contract.role ?? session.workerSelection?.role;
      if (role) roles.set(id, role);
    }
  }
  return roles;
}

/** Only an explicit launch argument reaches here; see runLiveEvaluation. */
export async function runOrchestrationEvaluation(
  auth: AuthService,
  directory: string,
  config: EvaluationConfig,
  options: { recoverRunId?: string; quietMs?: number; pollMs?: number } = {}
): Promise<LiveEvaluationOutcome> {
  const settings = config.orchestration;
  if (!settings) throw new Error('The orchestration suite needs its config block.');
  const { tasks, suiteRevision } = selectOrchestrationTasks(settings.tasks);
  const files = orchestrationRunFiles(settings);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const releaseLock = await acquireLock(join(directory, 'active.lock'));
  const budget = new EvaluationBudget(join(directory, files.budget));
  const checkpointPath = join(directory, files.checkpoint);
  let state: Checkpoint | undefined;
  let status = 'failed-before-dispatch';
  let reason: string | undefined;
  let settleCosts: (() => void) | undefined;
  try {
    budget.limitRun(settings.spendCapUsd, settings.maxWorkers);
    const api = auth.getSessionBoundApiClient();
    if (!api) throw new Error('Sign in normally before evaluating.');
    const logger = { debug: () => {}, warn: () => {} };
    const models = new ModelCatalog(
      { logger, getApiClient: () => api, getEnvironmentUrl: () => auth.getState().environment.url },
      { models: async () => [] }
    );
    const catalog = await models.list(true);
    const catalogFetchedAt = new Date().toISOString();
    const { premium, worker } = resolveArmModels(catalog.models, settings.premiumModelId, settings.workerModelId);
    for (const model of [premium, worker]) bindEvaluationModel(api.getAxiosInstance(), model);
    budget.pinModels([premium, worker]);
    budget.permitDispatch([premium.id, worker.id]);
    const stored = await load(checkpointPath);
    state = stored
      ? checkpointSchema.parse(stored)
      : {
          version: 1,
          suiteRevision,
          config,
          cellIndex: 0,
          inFlight: false,
          prefixes: {},
          sessionOrdinals: {},
          results: [],
        };
    if (state.suiteRevision !== suiteRevision || JSON.stringify(state.config) !== JSON.stringify(config))
      throw new Error('Evaluation checkpoint configuration changed.');
    // A fresh checkpoint is a new run: its caps and results must not count an earlier run's ledger rows.
    if (!stored) await budget.startNewRun(api.getAxiosInstance());
    const cells = evaluationCells(settings, tasks);
    const requestShare = Math.floor(EVALUATION_LIMITS.requests / cells.length);
    if (requestShare < 1) throw new Error('The run has more cells than the request cap allows; lower the repeats.');
    await budget.connect(api.getAxiosInstance(), [premium.id, worker.id], options.recoverRunId);
    const checkpoint = state;
    const resultFor = (cell: Cell): OrchestrationResult => {
      const existing = checkpoint.results.find(result => cellKey(result.run) === cellKey(cell));
      if (existing) return existing;
      const policy = armPolicy(cell.arm, premium.id, worker.id);
      const modelEntry = (role: OrchestrationResult['models'][number]['role'], model: ChatModelOption) => ({
        role,
        id: model.id,
        backend: model.backend ?? 'unknown',
        effort: null,
        pricing: { ...model.pricing },
        pricingSource: 'catalog',
        catalogFetchedAt,
      });
      const created: OrchestrationResult = {
        version: 1,
        run: {
          suiteRevision,
          policyVersion: policyVersion(policy ?? inheritancePolicy()),
          startedAt: new Date().toISOString(),
          arm: cell.arm,
          temperature: cell.temperature,
          repeat: cell.repeat,
        },
        models: [modelEntry('parent', premium), ...(cell.arm === 'C' ? [modelEntry('implementation', worker)] : [])],
        cacheTtl: '5m',
        attempts: [],
        outcomes: [],
      };
      checkpoint.results.push(created);
      return created;
    };
    /** Moves the cell's ledger rows, found by their stage tag, into its result; re-running it replaces, never duplicates. */
    const collectAttempts = (
      cell: Cell,
      result: OrchestrationResult,
      roles: ReadonlyMap<string, OrchestrationAttempt['role']>,
      upgraded: ReadonlyMap<string, string> = new Map()
    ) => {
      const prefix = `orchestration/${cellKey(cell)}/${cell.task}/`;
      const rows = budget.sessionAttempts().filter(row => row.stage?.startsWith(prefix));
      result.attempts = result.attempts.filter(attempt => attempt.task !== cell.task);
      for (const row of rows) {
        const kind = row.stage!.slice(prefix.length);
        let ordinal: number | undefined;
        if (row.sessionId) {
          checkpoint.sessionOrdinals[row.sessionId] ??= Object.keys(checkpoint.sessionOrdinals).length;
          ordinal = checkpoint.sessionOrdinals[row.sessionId];
        }
        result.attempts.push({
          task: cell.task,
          role: (row.sessionId && roles.get(row.sessionId)) || 'unattributed',
          sessionOrdinal: ordinal ?? 0,
          model: row.model,
          status: attemptStatus(row),
          usage: attemptUsage(row),
          providerUsd: attemptUsd(row),
          credits: row.credits,
          latencyMs: null,
          kind:
            row.sessionId && upgraded.get(row.sessionId) === row.model
              ? 'escalation'
              : kind === 'repair' || kind === 'retry'
                ? kind
                : 'first',
        });
      }
      for (const entry of result.models)
        entry.effort ??= rows.find(row => row.model === entry.id && row.reasoningEffort)?.reasoningEffort ?? null;
    };
    // collectAttempts pushes a task's rows in ledger order, so the attempts line up with the rows by index.
    // It walks every saved cell, so cells an earlier process collected settle after a resume too.
    settleCosts = () => {
      const rows = budget.sessionAttempts();
      for (const result of checkpoint.results)
        for (const task of new Set(result.attempts.map(attempt => attempt.task))) {
          const prefix = `orchestration/${cellKey(result.run)}/${task}/`;
          const settled = rows.filter(row => row.stage?.startsWith(prefix));
          result.attempts
            .filter(attempt => attempt.task === task)
            .forEach((attempt, index) => {
              const row = settled[index];
              if (row?.status !== 'complete' || (attempt.providerUsd !== null && attempt.credits !== null)) return;
              if (Object.values(attempt.usage).every(value => value === null)) attempt.usage = attemptUsage(row);
              attempt.providerUsd ??= attemptUsd(row);
              attempt.credits ??= row.credits;
              attempt.status = attemptStatus(row);
            });
        }
    };
    if (checkpoint.inFlight) {
      const cell = cells[checkpoint.cellIndex];
      const task = tasks.find(candidate => candidate.id === cell.task)!;
      const prefix = checkpoint.prefixes[`${cell.arm}/${cell.repeat}/${task.id}`];
      const roles = prefix
        ? await sessionRoles(new SessionStore(join(directory, prefix, 'sessions'), premium.id))
        : new Map<string, OrchestrationAttempt['role']>();
      // The attempts it paid for before the stop still count, though the cell is not replayed.
      collectAttempts(cell, resultFor(cell), roles);
      resultFor(cell).outcomes.push({
        task: task.id,
        type: task.type,
        accepted: false,
        oracle: 'objective',
        failures: ['interrupted-not-replayed'],
        retries: 0,
        escalations: 0,
        workerCount: 0,
        budgetStops: 0,
        harnessLimited: false,
        latencyMs: 0,
      });
      checkpoint.inFlight = false;
      checkpoint.cellIndex++;
      await save(checkpointPath, checkpoint);
    }
    status = 'running';
    await evaluationContext.run(budget, async () => {
      for (; checkpoint.cellIndex < cells.length; checkpoint.cellIndex++) {
        const cell = cells[checkpoint.cellIndex];
        const task = tasks.find(candidate => candidate.id === cell.task)!;
        const result = resultFor(cell);
        const policy = armPolicy(cell.arm, premium.id, worker.id);
        const stage = (kind: OrchestrationAttempt['kind']) => {
          budget.stage = `orchestration/${cellKey(cell)}/${task.id}/${kind}`;
        };
        stage('first');
        const prefixKey = `${cell.arm}/${cell.repeat}/${task.id}`;
        if (cell.temperature === 'cold' || !checkpoint.prefixes[prefixKey])
          checkpoint.prefixes[prefixKey] = randomUUID();
        const fixture = join(directory, checkpoint.prefixes[prefixKey]);
        await mkdir(join(fixture, 'instructions'), { recursive: true });
        // The nonce keeps a cold arm off another arm's cached prefix; warm cells reuse it.
        await writeFile(
          join(fixture, 'instructions', 'CLAUDE.md'),
          `Evaluation prefix ${checkpoint.prefixes[prefixKey]}. Never access files outside the fixture project.`
        );
        await resetProject(join(fixture, 'project'), task.fixtureFiles);
        checkpoint.inFlight = true;
        await save(checkpointPath, checkpoint);
        const root = await realpath(join(fixture, 'project'));
        const store = new SessionStore(join(fixture, 'sessions'), premium.id);
        const access = new AccessStore(join(fixture, 'access.json'));
        await access.grant(root);
        const service = new ChatService({
          store,
          access,
          models,
          logger,
          queue: new MessageQueue(() => {}),
          userInstructionsRoot: join(fixture, 'instructions'),
          turnLimits: { rounds: EVALUATION_LIMITS.rounds },
          getApiClient: () => api,
          getEnvironmentUrl: () => auth.getState().environment.url,
          emit: () => {},
        });
        const startedAt = Date.now();
        budget.startCell(requestShare);
        const refusalsBefore = budget.budgetRefusals;
        const escalations = new Map<string, number>();
        const upgraded = new Map<string, string>();
        const handledDecisions = new Set<string>();
        // Every session the parent's origin chain reaches, free-text spawns and grandchildren included.
        const children = new Set<string>();
        // Children started with a task contract or a role, which role policy can route.
        const structured = new Set<string>();
        let budgetStops = 0;
        const decisionFailures: string[] = [];
        let parentId: string | undefined;
        /** Records and returns this cell's spawned sessions. */
        const scanChildren = async (): Promise<ChatSession[]> => {
          if (!parentId) return [];
          const spawned: ChatSession[] = [];
          const origins = new Map<string, string>();
          for (const { id } of await store.list()) {
            const session = await store.get(id);
            if (!session?.origin) continue;
            spawned.push(session);
            origins.set(session.id, session.origin.parentSessionId);
          }
          // Warm cells share the store with their cold sibling, so the origin chain scopes the count.
          const found = spawned.filter(child => descendsFrom(child.id, parentId!, origins));
          for (const child of found) {
            children.add(child.id);
            if (child.workerTask || child.workerSelection?.role) structured.add(child.id);
          }
          return found;
        };
        /** False when the sessions were still busy at the deadline. */
        const settle = async (): Promise<boolean> => {
          const deadline = Date.now() + 300_000;
          let quietSince = Date.now();
          while (Date.now() < deadline) {
            for (const child of await scanChildren()) {
              const workerTask = child.workerTask;
              if (!workerTask) continue;
              if (workerTask.state.status === 'budget-paused' && !handledDecisions.has(`pause:${child.id}`)) {
                handledDecisions.add(`pause:${child.id}`);
                budgetStops++;
              }
              if (
                workerTask.state.status !== 'escalation-requested' ||
                handledDecisions.has(workerTask.state.decisionId) ||
                // The request is recorded mid-turn; deciding before the attempt stops is refused.
                service.isSessionBusy(child.id)
              )
                continue;
              handledDecisions.add(workerTask.state.decisionId);
              const action = decideEscalation({
                task: workerTask,
                policy: policy!,
                escalationsSoFar: escalations.get(task.id) ?? 0,
                maxEscalationsPerTask: settings.maxEscalationsPerTask,
                committedUsd: budget.committedUsd(),
                // An even share of the cap per cell stands in for the upgraded turn's unknown cost.
                projectedUsd: budget.capUsd / Math.max(cells.length, 1),
                capUsd: budget.capUsd,
              });
              if (!action) continue;
              try {
                await service.actOnTask(null, child.id, action);
              } catch (error) {
                decisionFailures.push(`The escalation decision was refused: ${reasonOf(error)}`);
                continue;
              }
              if (action.kind === 'upgrade') {
                escalations.set(task.id, (escalations.get(task.id) ?? 0) + 1);
                upgraded.set(child.id, action.modelId);
              }
            }
            const busy = [parentId!, ...children].some(id => service.isSessionBusy(id));
            if (busy) quietSince = Date.now();
            if (!busy && Date.now() - quietSince > (options.quietMs ?? 1000)) return true;
            await new Promise(resolve => setTimeout(resolve, options.pollMs ?? 50));
          }
          return false;
        };
        let accepted = false;
        let failures: string[] = [];
        let repairs = 0;
        let thrown: unknown;
        try {
          const created = await service.createCodeSession({ directory: root, branch: '', workspace: false });
          if (!created.ok) throw new Error('Fixture creation failed.');
          parentId = created.session.id;
          await store.setModel(parentId, premium.id);
          await store.rename(parentId, 'Orchestration evaluation');
          await store.setPromptCacheTtl(parentId, '5m');
          budget.writeRoot = root;
          budget.allowWrites = true;
          budget.workersStarted = 0;
          budget.allowWorker = policy !== null;
          if (policy) {
            await store.setRolePolicy(policy);
            await service.setSessionOrchestrate(parentId, true);
          }
          const delegation =
            policy !== null && WORKER_TASK_TYPES.has(task.type)
              ? `\n\n${delegationBrief(task, settings.maxWorkers)}`
              : '';
          const brief = `${task.prompt}\n\nAcceptance criteria:\n${task.contract.acceptanceCriteria.map(item => `- ${item}`).join('\n')}${delegation}`;
          for (let turn = 0; ; turn++) {
            const sent = await service.send(
              parentId,
              turn === 0
                ? brief
                : `The acceptance check failed:\n${failures.map(item => `- ${item}`).join('\n')}\nRepair the files so every criterion holds.`
            );
            if (!sent.ok) throw new Error('Fixture send failed.');
            const quiet = await settle();
            if (budget.admissionRefusal) throw budget.admissionRefusal;
            if (budget.budgetExhaustion) throw budget.budgetExhaustion;
            if (!quiet) {
              accepted = false;
              failures = ['The sessions were still running at the evaluation deadline.'];
              break;
            }
            ({ passed: accepted, failures } = runCheck(task, await readTree(root)));
            if (accepted || repairs >= task.maxRepairs || budget.budgetRefusals > refusalsBefore) break;
            repairs++;
            stage('repair');
          }
        } catch (error) {
          thrown = error;
          accepted = false;
          failures = [`The cell stopped: ${reasonOf(error)}`];
        } finally {
          budget.allowWorker = false;
          budget.allowWrites = false;
          budget.writeRoot = null;
          for (const session of await store.list()) service.stop(session.id);
          if (parentId && policy) await service.setSessionOrchestrate(parentId, false);
          service.dispose();
          await budget.serialize(async () => {});
        }
        collectAttempts(cell, result, await sessionRoles(store), upgraded);
        // A cell that stopped mid-send never reached settle, so its spawns are counted here.
        await scanChildren();
        const parentMessages = parentId ? ((await store.get(parentId))?.messages ?? []) : [];
        const harnessLimited = budget.budgetRefusals > refusalsBefore;
        // A cell the harness stopped records that stop, not a delegation failure.
        const dispatch = dispatchFailures({
          delegated: policy !== null && WORKER_TASK_TYPES.has(task.type) && !thrown && !harnessLimited,
          workers: children.size,
          structuredWorkers: structured.size,
          spawnRefused: parentMessages.some(message =>
            message.toolCalls?.some(call => call.name === 'session_spawn' && call.status === 'error')
          ),
          workerModelUsed:
            cell.arm === 'C'
              ? result.attempts.some(
                  attempt =>
                    attempt.task === task.id && attempt.role === 'implementation' && attempt.model === worker.id
                )
              : null,
        });
        if (dispatch.length) accepted = false;
        if (harnessLimited) {
          budgetStops += budget.budgetRefusals - refusalsBefore;
          failures = [...failures, 'The evaluation budget refused a request for this cell.'];
        }
        failures = [...failures, ...decisionFailures];
        result.outcomes.push({
          task: task.id,
          type: task.type,
          accepted,
          oracle: task.humanReview ? 'objective+human-pending' : 'objective',
          failures: [...failures.slice(0, 32 - dispatch.length), ...dispatch],
          retries: repairs,
          escalations: escalations.get(task.id) ?? 0,
          workerCount: children.size,
          budgetStops,
          harnessLimited,
          latencyMs: Date.now() - startedAt,
        });
        checkpoint.inFlight = false;
        // Save the next cell before admitting another paid turn.
        checkpoint.cellIndex++;
        await save(checkpointPath, checkpoint);
        if (thrown) throw thrown;
        checkpoint.cellIndex--;
      }
      status = 'complete';
    });
  } catch (error) {
    reason =
      error instanceof EvaluationAdmissionError || error instanceof EvaluationBudgetExhaustedError
        ? error.message
        : reasonOf(error);
    status =
      error instanceof EvaluationAdmissionError || (isAxiosError(error) && error.response?.status === 403)
        ? 'server-administrative-authorization-required'
        : error instanceof EvaluationBudgetExhaustedError
          ? 'stopped-evaluation-budget-exhausted'
          : 'stopped-recovery-or-authorization-required';
  } finally {
    budget.pauseDispatch();
    // A receipt that turns final after its cell was collected would otherwise leave that cost null.
    if (state && settleCosts) await budget.reconcile().then(settleCosts, () => undefined);
    if (state) await save(checkpointPath, state);
    await save(join(directory, files.results), {
      kind: 'desktop-orchestration-evaluation-v1',
      status,
      ...(reason ? { reason } : {}),
      suiteRevision,
      config,
      results: status === 'complete' ? (state?.results ?? []) : markIncompleteRun(state?.results ?? []),
    }).finally(async () => {
      budget.close();
      await releaseLock();
    });
  }
  return { status, ...(reason ? { reason } : {}) };
}
