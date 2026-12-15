import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { isAxiosError, type AxiosInstance } from 'axios';
import { z } from 'zod';
import {
  CompletionEvaluationReceiptSchema,
  CompletionEvaluationStateSchema,
  CompletionRunSchema,
  ModelBackend,
  oneHourCacheWriteRate,
  resolveAppliedRates,
} from '@bike4mind/common';
import type { ChatModelOption } from '@shared/chat';
import type { CompletionRequest } from './completions';
import { foldUsage, type CompletionStreamEvent } from './streamEvents';
import {
  evaluationAdmissionRefusalOf,
  type EvaluationAdmissionError,
  type EvaluationBudgetExhaustedError,
} from './evaluationAdmission';

export const EVALUATION_LIMITS = Object.freeze({
  usd: 150,
  inputTokens: 131_072,
  outputTokens: 2048,
  requests: 200,
  totalTokens: 2_000_000,
  rounds: 24,
  workers: 1,
});

/** The orchestration suite's per-cell ceiling on worker spawns (counted at spawn, released only by a spawn that fails); the run config picks a value at or below it. */
export const ORCHESTRATION_MAX_WORKERS = 4;
// Under an evaluation, resolveWritablePath (tools/writeTools.ts) admits writes only inside `writeRoot`.
const WRITE_TOOLS = ['file_write', 'file_edit', 'task_assess'];

export const evaluationContext = new AsyncLocalStorage<EvaluationBudget>();

export function assertEvaluationTool(name: string): void {
  const budget = evaluationContext.getStore();
  if (!budget) return;
  if (name === 'session_spawn') {
    if (!budget.allowWorker || budget.workersStarted >= budget.maxWorkers)
      throw new Error('Evaluation worker limit reached.');
    budget.workersStarted++;
    return;
  }
  if (
    !['file_read', 'glob_files', 'grep_search', 'task_report'].includes(name) &&
    !(budget.allowWrites && WRITE_TOOLS.includes(name))
  )
    throw new Error('Evaluation tool is not permitted.');
}

/** Gives back the slot assertEvaluationTool took for a session_spawn that started no worker. */
export function releaseEvaluationWorker(): void {
  const budget = evaluationContext.getStore();
  if (budget && budget.workersStarted > 0) budget.workersStarted--;
}

const receiptSchema = CompletionEvaluationReceiptSchema;
// Rows of an earlier run stay in the ledger but never count toward the current run's caps or results.
const CURRENT_RUN = 'run_id IS (SELECT run_id FROM identity WHERE id=1)';

export class EvaluationBudget {
  private readonly db: DatabaseSync;
  private active = false;
  private closing = false;
  private remote?: { axios: AxiosInstance; runId: string };
  private modelIds: string[] = [];
  private modelBackends = new Map<string, string>();
  private dispatchModelIds?: string[];
  private requestTail: Promise<void> = Promise.resolve();
  private transportPaused = false;
  /** Set once the server refuses admission; the runners stop on it instead of dispatching more cells. */
  admissionRefusal: EvaluationAdmissionError | null = null;
  /** Set once the server refuses a completion for lack of budget; the runners stop on it too. */
  budgetExhaustion: EvaluationBudgetExhaustedError | null = null;
  allowWorker = false;
  allowWrites = false;
  /** The only folder an evaluation may write to; null refuses every write. */
  writeRoot: string | null = null;
  workersStarted = 0;
  private cap: { usd: number; workers: number } = { usd: EVALUATION_LIMITS.usd, workers: EVALUATION_LIMITS.workers };
  stage = 'initializing';
  /** Reservations refused by the request or spend limits, which a runner records as budget stops. */
  budgetRefusals = 0;
  private cellRequests?: { limit: number; start: number };
  withdrawnTools = new Set<string>();

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS policy (id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS attempts (
        id TEXT PRIMARY KEY, model TEXT NOT NULL, reservation REAL NOT NULL CHECK(reservation>0),
        status TEXT NOT NULL, usage TEXT, provider_usd REAL, platform_usd REAL, platform_credits REAL
      );
      CREATE TABLE IF NOT EXISTS identity (id INTEGER PRIMARY KEY CHECK(id=1), root_id TEXT NOT NULL, run_id TEXT);
      CREATE TABLE IF NOT EXISTS receipts (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS measurements (id TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
    this.db.prepare('INSERT OR IGNORE INTO identity(id,root_id) VALUES (1,?)').run(randomUUID());
    const columns = this.db.prepare("SELECT name FROM pragma_table_info('attempts')").all();
    if (!columns.some(column => column.name === 'run_id')) {
      this.db.exec('ALTER TABLE attempts ADD COLUMN run_id TEXT');
      // A ledger written before runs were tagged only ever held the identity's run.
      this.db.exec('UPDATE attempts SET run_id=(SELECT run_id FROM identity WHERE id=1) WHERE run_id IS NULL');
    }
    this.db.prepare('INSERT OR IGNORE INTO policy VALUES (1, ?)').run(JSON.stringify(EVALUATION_LIMITS));
    const policy = this.db.prepare('SELECT value FROM policy WHERE id=1').get();
    if (policy?.value !== JSON.stringify(EVALUATION_LIMITS)) {
      this.db.close();
      throw new Error('Evaluation ledger policy mismatch.');
    }
  }

  async connect(axios: AxiosInstance, modelIds: string[], recoverRunId?: string): Promise<void> {
    this.modelIds = modelIds;
    const identity = this.db.prepare('SELECT root_id,run_id FROM identity WHERE id=1').get()!;
    let runId = identity.run_id;
    if (recoverRunId) {
      z.uuid().parse(recoverRunId);
      if (runId && runId !== 'mint-pending' && runId !== recoverRunId)
        throw new Error('Cannot replace an existing evaluation run.');
      const response = await axios.get(`/api/v1/completion-runs/${recoverRunId}/evaluation`, { timeout: 10_000 });
      const recovered = CompletionEvaluationStateSchema.parse(response.data);
      if (
        recovered.limits.maxProviderUsd > this.cap.usd ||
        recovered.limits.maxTokens > EVALUATION_LIMITS.totalTokens ||
        recovered.limits.maxRequests > EVALUATION_LIMITS.requests ||
        recovered.limits.modelIds.some(id => !modelIds.includes(id))
      )
        throw new Error('Recovered run exceeds authorized policy.');
      this.db.prepare('UPDATE identity SET run_id=? WHERE id=1').run(recoverRunId);
      runId = recoverRunId;
    }
    if (!runId || runId === 'mint-pending') {
      // The server mints idempotently for this persisted root identity, including timeout recovery.
      this.db.prepare("UPDATE identity SET run_id='mint-pending' WHERE id=1").run();
      const response = await axios
        .post(
          '/api/v1/completion-runs',
          {
            rootSessionId: identity.root_id,
            evaluation: {
              version: 1,
              maxProviderUsd: this.cap.usd,
              maxTokens: EVALUATION_LIMITS.totalTokens,
              maxRequests: EVALUATION_LIMITS.requests,
              modelIds,
            },
          },
          { timeout: 10_000 }
        )
        .catch((error: unknown) => {
          if (isAxiosError(error) && [400, 401, 403, 404, 422].includes(error.response?.status ?? 0))
            this.db.prepare('UPDATE identity SET run_id=NULL WHERE id=1').run();
          const refusal = evaluationAdmissionRefusalOf(error);
          if (refusal) this.refuseAdmission(refusal);
          throw refusal ?? error;
        });
      const created = CompletionRunSchema.parse(response.data);
      if (!created.evaluation) throw new Error('Server did not authorize an evaluation budget.');
      runId = created.runId;
      this.db.prepare('UPDATE identity SET run_id=? WHERE id=1').run(runId);
    }
    if (typeof runId !== 'string' || !z.uuid().safeParse(runId).success)
      throw new Error('Evaluation run mint is unresolved; recover its server identity before continuing.');
    this.db.prepare("UPDATE attempts SET run_id=? WHERE run_id IS NULL OR run_id='mint-pending'").run(runId);
    this.remote = { axios, runId };
    await this.reconcile();
  }

  /**
   * Starts the next connect on a fresh server run, keeping the earlier run's rows in the ledger. Reuses the
   * current identity while its run has no attempts, so an unspent or mint-pending run is never orphaned.
   * Settles the earlier run's open charges with the server first: its checkpoint may no longer be resumable.
   */
  async startNewRun(axios: AxiosInstance): Promise<void> {
    const open = () =>
      this.db
        .prepare(
          `SELECT COUNT(*) AS n, SUM(CASE WHEN status != 'complete' THEN 1 ELSE 0 END) AS unresolved FROM attempts WHERE ${CURRENT_RUN}`
        )
        .get();
    let row = open();
    if (!Number(row?.n ?? 0)) return;
    const previous = this.db.prepare('SELECT run_id FROM identity WHERE id=1').get()?.run_id;
    if (Number(row?.unresolved ?? 0) > 0 && typeof previous === 'string' && z.uuid().safeParse(previous).success) {
      await this.reconcile({ axios, runId: previous }, false);
      row = open();
    }
    if (Number(row?.unresolved ?? 0) > 0)
      throw new Error('The previous evaluation run still holds a charge the server has not settled; retry later.');
    this.db.prepare('UPDATE identity SET root_id=?, run_id=NULL WHERE id=1').run(randomUUID());
  }

  get capUsd(): number {
    return this.cap.usd;
  }

  get maxWorkers(): number {
    return this.cap.workers;
  }

  /** Narrows the run's spend cap and worker count; neither can rise above the fixed ceilings. */
  limitRun(capUsd: number, maxWorkers: number): void {
    if (!(capUsd > 0) || !Number.isInteger(maxWorkers) || maxWorkers < 1)
      throw new Error('Evaluation run limits are invalid.');
    this.cap = {
      usd: Math.min(capUsd, EVALUATION_LIMITS.usd),
      workers: Math.min(maxWorkers, ORCHESTRATION_MAX_WORKERS),
    };
  }

  /** Gives each cell the same request allowance, so the run-wide request cap cannot starve whichever cells run last. */
  startCell(requestLimit: number): void {
    if (!Number.isInteger(requestLimit) || requestLimit < 1)
      throw new Error('Evaluation cell request limit is invalid.');
    const row = this.db.prepare(`SELECT COUNT(*) AS n FROM attempts WHERE ${CURRENT_RUN}`).get();
    this.cellRequests = { limit: requestLimit, start: Number(row?.n ?? 0) };
  }

  wire(requestId: string) {
    if (!this.remote) throw new Error('Evaluation requires server budget admission.');
    return { evaluation: { version: 1, requestId }, run: { runId: this.remote.runId, role: 'root' as const } };
  }

  pinModels(models: ChatModelOption[]): void {
    this.modelBackends = new Map(models.map(model => [model.id, model.backend ?? '']));
  }

  permitDispatch(modelIds: string[]): void {
    this.dispatchModelIds = modelIds;
    this.transportPaused = false;
  }

  pauseDispatch(): void {
    this.transportPaused = true;
  }

  refuseAdmission(refusal: EvaluationAdmissionError): void {
    this.admissionRefusal ??= refusal;
    this.transportPaused = true;
  }

  refuseBudget(exhausted: EvaluationBudgetExhaustedError): void {
    this.budgetRefusals++;
    this.budgetExhaustion ??= exhausted;
    this.transportPaused = true;
  }

  assertTransportOpen(): void {
    if (this.admissionRefusal) throw this.admissionRefusal;
    if (this.budgetExhaustion) throw this.budgetExhaustion;
    if (this.closing || this.transportPaused) throw new Error('Evaluation transport is stopped.');
  }

  async serialize<T>(request: () => Promise<T>): Promise<T> {
    const previous = this.requestTail;
    let release!: () => void;
    this.requestTail = new Promise<void>(resolve => {
      release = resolve;
    });
    await previous;
    try {
      return await request();
    } finally {
      release();
    }
  }

  /** `authorize` false only settles an earlier run's receipts; that run's limits authorize nothing now. */
  async reconcile(remote = this.remote, authorize = true): Promise<void> {
    if (!remote) return;
    const response = await remote.axios.get(`/api/v1/completion-runs/${encodeURIComponent(remote.runId)}/evaluation`, {
      timeout: 10_000,
    });
    const snapshot = CompletionEvaluationStateSchema.parse(response.data);
    if (
      authorize &&
      (snapshot.limits.maxProviderUsd > this.cap.usd ||
        snapshot.limits.maxTokens > EVALUATION_LIMITS.totalTokens ||
        snapshot.limits.maxRequests > EVALUATION_LIMITS.requests ||
        snapshot.limits.modelIds.some(id => !this.modelIds.includes(id)))
    )
      throw new Error('Evaluation server policy exceeds local authorization.');
    for (const receipt of snapshot.receipts) {
      const attempt = this.db.prepare('SELECT model,reservation FROM attempts WHERE id=?').get(receipt.requestId);
      if (!attempt) continue;
      const rejected =
        receipt.status === 'rejected-before-dispatch' &&
        receipt.backend === 'not-dispatched' &&
        receipt.pricingRevision === 'not-dispatched' &&
        receipt.maxProviderUsd === 0 &&
        receipt.maxTokens === 0 &&
        receipt.maxInputTokens === 0 &&
        receipt.maxOutputTokens === 0 &&
        receipt.rates.length === 0 &&
        (receipt.providerUsd === undefined || receipt.providerUsd === 0);
      if (receipt.status === 'rejected-before-dispatch' && !rejected)
        throw new Error('Invalid evaluation rejection receipt.');
      if (
        attempt.model !== receipt.modelId ||
        (!rejected &&
          (authorize || this.modelBackends.has(receipt.modelId)) &&
          receipt.backend !== (this.modelBackends.get(receipt.modelId) ?? 'openai'))
      )
        throw new Error('Evaluation receipt model mismatch.');
      const previous = this.db.prepare('SELECT revision,value FROM receipts WHERE id=?').get(receipt.requestId);
      if (previous && Number(previous.revision) >= receipt.revision) {
        if (Number(previous.revision) === receipt.revision && previous.value !== JSON.stringify(receipt))
          throw new Error('Evaluation receipt revision conflict.');
        continue;
      }
      const complete =
        receipt.status === 'complete' &&
        receipt.providerUsd !== undefined &&
        receipt.inputTokens !== undefined &&
        receipt.outputTokens !== undefined &&
        receipt.rates.length > 0 &&
        receipt.provenance === 'provider-reported-usage/catalog-rates';
      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.db
          .prepare('INSERT OR REPLACE INTO receipts VALUES (?,?,?)')
          .run(receipt.requestId, receipt.revision, JSON.stringify(receipt));
        this.db
          .prepare(
            `UPDATE attempts SET status=?,provider_usd=?,
          platform_usd=COALESCE(?,platform_usd),platform_credits=COALESCE(?,platform_credits) WHERE id=?`
          )
          .run(
            complete || receipt.status === 'rejected-before-dispatch'
              ? 'complete'
              : receipt.status === 'complete'
                ? 'unknown'
                : receipt.status,
            complete ? receipt.providerUsd! : receipt.status === 'rejected-before-dispatch' ? 0 : null,
            receipt.platformUsd ?? null,
            receipt.platformCredits ?? null,
            receipt.requestId
          );
        this.db.exec('COMMIT');
      } catch (error) {
        this.db.exec('ROLLBACK');
        throw error;
      }
    }
  }

  measure(id: string, request: CompletionRequest): void {
    const blocks = [
      ...request.messages.map(message => ({
        source:
          message.role === 'system'
            ? 'system'
            : message.role === 'user'
              ? 'user-and-tool-results'
              : 'assistant-history',
        value: message.content,
      })),
      { source: 'tool-definitions', value: request.tools ?? [] },
    ].map(({ source, value }) => {
      const text = JSON.stringify(value);
      return { source, bytes: Buffer.byteLength(text) };
    });
    this.db.prepare('INSERT INTO measurements VALUES (?,?)').run(
      id,
      JSON.stringify({
        stage: this.stage,
        ttl: request.cacheTtl ?? '5m',
        blocks,
        ...(request.sessionId ? { sessionId: request.sessionId } : {}),
        ...(request.reasoningEffort ? { reasoningEffort: request.reasoningEffort } : {}),
      })
    );
  }

  reserve(id: string, request: CompletionRequest, model: ChatModelOption): () => void {
    if (this.closing) throw new Error('Evaluation is closing.');
    if (this.active) throw new Error('Evaluation concurrency is limited to one.');
    if (request.maxTokens !== undefined && (!Number.isSafeInteger(request.maxTokens) || request.maxTokens <= 0)) {
      throw new Error('Evaluation requires a finite positive output bound.');
    }
    if (
      !(this.modelIds.length ? this.modelIds : ['gpt-6.1-sol']).includes(request.model) ||
      (this.dispatchModelIds && !this.dispatchModelIds.includes(request.model)) ||
      model.id !== request.model ||
      !['openai', 'anthropic'].includes(model.backend ?? '') ||
      model.disabled ||
      model.unavailable
    ) {
      throw new Error('Evaluation requires the exact available pinned model.');
    }
    const tiers = Object.entries(model.pricing ?? {});
    if (
      !tiers.length ||
      tiers.some(
        ([key, rates]) =>
          !Number.isFinite(Number(key)) ||
          Number(key) < 0 ||
          Object.values(rates).some(rate => !Number.isFinite(rate) || rate <= 0)
      )
    ) {
      throw new Error('Evaluation requires complete positive pricing.');
    }
    // Reserve the entire input ceiling at the highest published rate, including a 1h cache write.
    const rates = tiers.map(([threshold]) =>
      resolveAppliedRates(
        {
          pricing: model.pricing!,
          backend: model.backend === 'anthropic' ? ModelBackend.Anthropic : ModelBackend.OpenAI,
          // A reservation holds the list (peak) rate even for a model with an off-peak discount.
          offPeak: undefined,
        },
        Number(threshold)
      )
    );
    if (rates.some(rate => !rate)) throw new Error('Evaluation pricing tier is unresolved.');
    const inputRate = Math.max(
      ...rates.flatMap(rate => [rate!.input, rate!.cacheRead, rate!.cacheWrite, oneHourCacheWriteRate(rate!)])
    );
    const outputRate = Math.max(...rates.map(rate => rate!.output));
    const reserved =
      Math.ceil(
        ((model.contextWindow ?? EVALUATION_LIMITS.inputTokens) * inputRate +
          EVALUATION_LIMITS.outputTokens * outputRate) *
          1_000_000
      ) / 1_000_000;
    if (!Number.isFinite(reserved) || reserved <= 0) throw new Error('Invalid evaluation reservation.');
    if (Buffer.byteLength(JSON.stringify(request)) > EVALUATION_LIMITS.inputTokens) {
      throw new Error('Evaluation input envelope exceeded.');
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const totals = this.db
        .prepare(
          `SELECT COUNT(*) AS n, COALESCE(SUM(CASE WHEN status = 'complete' THEN provider_usd ELSE reservation END),0) AS usd, SUM(CASE WHEN status != 'complete' THEN 1 ELSE 0 END) AS unresolved FROM attempts WHERE ${CURRENT_RUN}`
        )
        .get();
      if (!totals || Number(totals.unresolved) > 0)
        throw new Error('Evaluation budget exhausted or a previous charge is unresolved.');
      if (Number(totals.n) >= EVALUATION_LIMITS.requests || Number(totals.usd) + reserved > this.cap.usd) {
        this.budgetRefusals++;
        throw new Error('Evaluation budget exhausted or a previous charge is unresolved.');
      }
      if (this.cellRequests && Number(totals.n) - this.cellRequests.start >= this.cellRequests.limit) {
        this.budgetRefusals++;
        throw new Error('Evaluation cell request allowance exhausted.');
      }
      this.db
        .prepare(
          "INSERT INTO attempts(id,model,reservation,status,run_id) VALUES (?,?,?,'unknown',(SELECT run_id FROM identity WHERE id=1))"
        )
        .run(id, model.id, reserved);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    this.active = true;
    request.maxTokens = Math.min(request.maxTokens ?? EVALUATION_LIMITS.outputTokens, EVALUATION_LIMITS.outputTokens);
    return () => {
      this.active = false;
      if (this.closing) this.db.close();
    };
  }

  record(id: string, events: readonly CompletionStreamEvent[], failed: boolean): void {
    let usage: ReturnType<typeof foldUsage>;
    let settlement: Extract<CompletionStreamEvent, { type: 'settled' }> | undefined;
    let matching = true;
    for (const event of events) {
      usage = foldUsage(usage, event);
      if (event.type === 'meta' && event.requestId !== id) matching = false;
      if (event.type === 'settled') {
        if (settlement || event.requestId !== id) matching = false;
        settlement = event;
      }
    }
    const valid = (n: number | undefined) => n !== undefined && Number.isFinite(n) && n >= 0;
    const complete =
      !failed &&
      matching &&
      !!settlement &&
      valid(settlement.creditsCharged) &&
      valid(usage?.inputTokens) &&
      valid(usage?.outputTokens) &&
      usage!.inputTokens! <= EVALUATION_LIMITS.inputTokens &&
      usage!.outputTokens! <= EVALUATION_LIMITS.outputTokens;
    // Stream settlement is platform accounting, never authority to release a provider hold.
    this.db.prepare('UPDATE attempts SET status=?, usage=?, platform_usd=?, platform_credits=? WHERE id=?').run(
      complete ? 'usage-reported-charge-unverified' : failed ? 'failed-unknown-charge' : 'unknown',
      usage
        ? JSON.stringify({
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            cacheReadInputTokens: usage.cacheReadInputTokens,
            cacheCreationInputTokens: usage.cacheCreationInputTokens,
            reasoningTokens: usage.reasoningTokens,
          })
        : null,
      matching && valid(settlement?.usdCost) ? settlement!.usdCost! : null,
      matching && valid(settlement?.creditsCharged) ? settlement!.creditsCharged : null,
      id
    );
  }

  report(): unknown[] {
    return this.db
      .prepare(
        `SELECT a.model, a.reservation AS reservedUsd, a.status, a.usage, a.provider_usd AS providerPricedUsd, a.platform_usd AS platformUsd, a.platform_credits AS platformCredits, r.value AS receipt, m.value AS measurement FROM attempts a LEFT JOIN receipts r ON r.id=a.id LEFT JOIN measurements m ON m.id=a.id WHERE a.${CURRENT_RUN} ORDER BY a.rowid`
      )
      .all()
      .map(({ receipt, measurement, ...attempt }) => {
        const parsed = typeof receipt === 'string' ? receiptSchema.parse(JSON.parse(receipt)) : undefined;
        const { requestId: _requestId, attemptId: _attemptId, ...safeReceipt } = parsed ?? {};
        const { sessionId: _sessionId, ...safeMeasurement } =
          typeof measurement === 'string' ? (JSON.parse(measurement) as Record<string, unknown>) : {};
        return {
          ...attempt,
          receipt: parsed ? safeReceipt : null,
          measurement: typeof measurement === 'string' ? safeMeasurement : null,
        };
      });
  }

  totals() {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS attempts,
      SUM(CASE WHEN status!='complete' THEN 1 ELSE 0 END) AS unknowns,
      SUM(provider_usd) AS providerUsd, SUM(platform_usd) AS platformUsd FROM attempts WHERE ${CURRENT_RUN}`
      )
      .get()!;
    return {
      attemptCount: Number(row.attempts),
      unresolvedAttempts: Number(row.unknowns ?? 0),
      providerPricedUsd: Number(row.attempts) && !Number(row.unknowns) ? Number(row.providerUsd) : null,
      platformUsd: row.platformUsd === null ? null : Number(row.platformUsd),
    };
  }

  armTotals(arm: string) {
    const attempts = this.db
      .prepare(
        `SELECT a.provider_usd,a.status FROM attempts a
      JOIN measurements m ON m.id=a.id WHERE a.${CURRENT_RUN} AND json_extract(m.value,'$.stage') LIKE ?`
      )
      .all(`${arm}/%`);
    return {
      attemptCount: attempts.length,
      providerPricedUsd:
        attempts.length && attempts.every(attempt => attempt.status === 'complete')
          ? attempts.reduce((sum, attempt) => sum + Number(attempt.provider_usd), 0)
          : null,
    };
  }

  /** Spend the cap counts: settled provider cost, or the reservation while a charge is unresolved. */
  committedUsd(): number {
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(CASE WHEN status = 'complete' THEN provider_usd ELSE reservation END),0) AS usd FROM attempts WHERE ${CURRENT_RUN}`
      )
      .get();
    return Number(row?.usd ?? 0);
  }

  /** Per-attempt rows with the session id kept, for a runner that maps sessions to roles and ordinals. */
  sessionAttempts() {
    return this.db
      .prepare(
        `SELECT a.model, a.status, a.usage, a.provider_usd AS providerUsd, a.platform_credits AS credits, m.value AS measurement, r.value AS receipt FROM attempts a LEFT JOIN measurements m ON m.id=a.id LEFT JOIN receipts r ON r.id=a.id WHERE a.${CURRENT_RUN} ORDER BY a.rowid`
      )
      .all()
      .map(({ measurement, usage, receipt, ...row }) => {
        const measured = typeof measurement === 'string' ? (JSON.parse(measurement) as Record<string, unknown>) : {};
        const settled = typeof receipt === 'string' ? receiptSchema.parse(JSON.parse(receipt)) : undefined;
        return {
          model: String(row.model),
          status: String(row.status),
          usage:
            receiptUsage(settled) ??
            (typeof usage === 'string' ? (JSON.parse(usage) as Record<string, number | undefined>) : null),
          providerUsd: row.providerUsd === null ? null : Number(row.providerUsd),
          credits: row.credits === null ? null : Number(row.credits),
          /** The server refused it before any provider call, so it has no usage and no charge. */
          rejectedBeforeDispatch: settled?.status === 'rejected-before-dispatch',
          stage: typeof measured.stage === 'string' ? measured.stage : null,
          sessionId: typeof measured.sessionId === 'string' ? measured.sessionId : null,
          reasoningEffort: typeof measured.reasoningEffort === 'string' ? measured.reasoningEffort : null,
        };
      });
  }

  close(): void {
    if (this.closing) return;
    this.closing = true;
    if (!this.active) this.db.close();
  }
}

/**
 * A settled receipt's provider-reported usage, in the stream's shape (inputTokens excludes cached input),
 * so an attempt whose stream carried no usage still records what the provider billed.
 */
function receiptUsage(receipt: z.infer<typeof receiptSchema> | undefined): Record<string, number | undefined> | null {
  if (
    receipt?.status !== 'complete' ||
    receipt.provenance !== 'provider-reported-usage/catalog-rates' ||
    receipt.inputTokens === undefined ||
    receipt.outputTokens === undefined
  )
    return null;
  const cacheRead = receipt.cacheReadTokens ?? 0;
  const cacheWrite = (receipt.cacheWrite5mTokens ?? 0) + (receipt.cacheWrite1hTokens ?? 0);
  return {
    inputTokens: receipt.inputTokens - cacheRead - cacheWrite,
    outputTokens: receipt.outputTokens,
    cacheReadInputTokens: cacheRead,
    cacheCreationInputTokens: cacheWrite,
    reasoningTokens: receipt.reasoningTokens,
  };
}

export function filterEvaluationTools<T extends { toolSchema: { name: string } }>(tools: T[]): T[] {
  const withdrawn = evaluationContext.getStore()?.withdrawnTools;
  return withdrawn?.size ? tools.filter(tool => !withdrawn.has(tool.toolSchema.name)) : tools;
}
