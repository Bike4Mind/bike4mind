import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  platformAccountingPayload,
  ReleaseNoteSchema,
  ReleaseNotesConfigSchema,
  type ModelInfo,
  type ReleaseNotesConfig,
  type ReleaseNotesJobPayload,
} from '@bike4mind/common';
import { cacheRepository, platformAttemptRepository, usageEventRepository } from '@bike4mind/database';
import {
  isLlmTimeoutError,
  SafetyRefusalError,
  type CompletionInfo,
  type ICompletionBackend,
} from '@bike4mind/llm-adapters';
import {
  createPlatformAttribution,
  createPlatformProviderCallId,
  PlatformAccounting,
  PlatformCompletionAccountingError,
  isPlatformCompletionAccountingError,
  PlatformCompletionMeter,
  platformEnvironmentForStage,
  type PlatformCompletionAccountingContext,
} from '@bike4mind/services';

export const RELEASE_NOTES_RESERVE_MS = 15_000;
export const RELEASE_NOTES_CALL_TIMEOUT_MS = 60_000;
// Under the 5-minute Lambda timeout in infra/queues.ts, so a slow LLM still fails here and emits the Failure metric.
export const RELEASE_NOTES_BUDGET_MS = 240_000;
export const RELEASE_NOTES_MAX_RESPONSE_CHARS = 50_000;
// A round is one phase's call plus its repair. Counted across the whole run (one generationId), which makes
// at most 12 model calls: the 8 phases below plus 2 for each rejected round that still allows another delivery.
export const RELEASE_NOTES_MAX_REJECTED_ROUNDS = 3;
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const phases = [
  'triage.primary.0',
  'triage.primary.1',
  'triage.omitted.0',
  'triage.omitted.1',
  'editorial.0.0',
  'editorial.0.1',
  'editorial.1.0',
  'editorial.1.1',
] as const;
// Phases whose invalid replies fail the run. A failed triage.omitted only degrades it, and replaying that
// outcome keeps the later prompts identical to the ones already admitted.
const fatalPhases: readonly string[] = ['triage.primary', 'editorial.0', 'editorial.1'];
const ROUND_SEPARATOR = '.round.';
const phaseOfSlot = (slot: string): string => slot.split(ROUND_SEPARATOR)[0];
const callSchema = z
  .object({
    promptHash: z.string(),
    modelId: z.string(),
    text: z.string().max(RELEASE_NOTES_MAX_RESPONSE_CHARS),
    error: z.object({ name: z.string(), message: z.string() }).optional(),
  })
  .strict();
const finalSchema = z
  .object({
    note: ReleaseNoteSchema,
    omittedPrs: z.array(z.number()),
    heldForReview: z.boolean(),
    usage: z.object({ inputTokens: z.number().nonnegative(), outputTokens: z.number().nonnegative() }),
    modelId: z.string(),
  })
  .strict();
export type ReleaseNotesFinalResult = z.infer<typeof finalSchema>;
const optionalPhases = new Set([
  'triage.primary.1',
  'triage.omitted.0',
  'triage.omitted.1',
  'editorial.0.1',
  'editorial.1.1',
]);
const optionalFallbackSchema = z
  .object({
    promptHash: z.string(),
    modelId: z.string(),
    providerCallId: z.string(),
    admissionGeneration: z.number().int().min(0).max(2),
    artifact: z
      .string()
      .min(2)
      .max(100_000)
      .refine(value => {
        try {
          const parsed = JSON.parse(value);
          return parsed !== null && typeof parsed === 'object' && platformAccountingPayload(parsed) === value;
        } catch {
          return false;
        }
      }),
    state: z.enum(['authorized', 'accepted']),
  })
  .strict();
const receiptSchema = z
  .object({
    ownerToken: z.string(),
    intentHash: z.string(),
    state: z.enum(['running', 'retryable', 'completed']),
    leaseExpiresAt: z.number().finite(),
    config: ReleaseNotesConfigSchema,
    modelId: z.string().optional(),
    calls: z.record(z.string(), callSchema),
    admissions: z.record(
      z.string(),
      z
        .object({
          generation: z.number().int().min(0).max(2),
          callKey: z.string(),
          promptHash: z.string(),
          modelId: z.string(),
        })
        .strict()
    ),
    optionalFallbacks: z.record(z.string(), optionalFallbackSchema).default({}),
    // Absent until a round is rejected, and in receipts stored before it existed.
    rejectedRounds: z.record(z.string(), z.number().int().min(1).max(RELEASE_NOTES_MAX_REJECTED_ROUNDS)).optional(),
    final: finalSchema.optional(),
    announcement: z.enum(['pending', 'attempted', 'finished']),
  })
  .strict();
type Receipt = z.infer<typeof receiptSchema>;

export interface ReleaseNotesRuntime {
  stage: string;
  deadlineAt: number;
}

const digest = (value: unknown): string => createHash('sha256').update(platformAccountingPayload(value)).digest('hex');
const failure = (reason: string, cause?: unknown) =>
  new PlatformCompletionAccountingError(reason, undefined, cause === undefined ? undefined : { cause });

/** Every allowed round of model replies failed validation; the run never calls the model again. */
export class ReleaseNotesRetriesExhaustedError extends Error {
  constructor(detail?: string) {
    super(
      `[releaseNotes] model replies failed validation in ${RELEASE_NOTES_MAX_REJECTED_ROUNDS} rounds; no more model calls ` +
        `will be made for this run. Enqueue a fresh generationId to try again${detail ? `. Last failure: ${detail}` : ''}`
    );
    this.name = 'ReleaseNotesRetriesExhaustedError';
  }
}

const readStored = async (key: string) => {
  try {
    return await cacheRepository.readDedup(key);
  } catch (error) {
    throw failure('execution_lookup_failed', error);
  }
};
const readAttempt = async (id: string) => {
  try {
    return await platformAttemptRepository.get(id);
  } catch (error) {
    throw failure('admission_failed', error);
  }
};
const parseStored = (value: unknown): Receipt => {
  try {
    return receiptSchema.parse(value);
  } catch (error) {
    throw failure('execution_receipt_invalid', error);
  }
};

export class ReleaseNotesRun {
  private constructor(
    readonly context: PlatformCompletionAccountingContext,
    private readonly runtime: ReleaseNotesRuntime,
    private readonly key: string,
    private receipt: Receipt,
    readonly completed: boolean
  ) {}

  static async acquire(
    payload: ReleaseNotesJobPayload,
    config: ReleaseNotesConfig | null,
    runtime: ReleaseNotesRuntime
  ): Promise<ReleaseNotesRun | null> {
    if (!runtime.stage || !Number.isFinite(runtime.deadlineAt)) throw failure('missing_execution_context');
    const intentHash = digest(payload);
    const identity = digest([runtime.stage, payload.generationId ?? intentHash]);
    const environment = platformEnvironmentForStage(runtime.stage);
    const context: PlatformCompletionAccountingContext = {
      accounting: new PlatformAccounting(platformAttemptRepository, usageEventRepository),
      attribution: createPlatformAttribution(
        { environment, operation: 'release_note_generation' },
        {
          logicalJobId: `release-${digest([payload.releaseTag, payload.deployedSha])}`,
          executionId: `release-${identity}`,
        }
      ),
      deadlineAt: Math.min(
        runtime.deadlineAt - 30_000,
        Date.now() + RELEASE_NOTES_BUDGET_MS + RELEASE_NOTES_RESERVE_MS
      ),
      persistenceReserveMs: RELEASE_NOTES_RESERVE_MS,
    };
    const key = `release-notes-run:${identity}`;
    const found = await readStored(key);

    const initial: Receipt = {
      ownerToken: randomUUID(),
      intentHash,
      state: 'running',
      leaseExpiresAt: runtime.deadlineAt + 60_000,
      config: config ?? ReleaseNotesConfigSchema.parse({}),
      calls: {},
      admissions: {},
      optionalFallbacks: {},
      announcement: 'pending',
    };
    if (!found && !config?.enabled) {
      await new ReleaseNotesRun(context, runtime, key, initial, false).recover();
      return null;
    }
    let claimed;
    try {
      claimed = await cacheRepository.claimDedup(key, initial, RETENTION_MS);
    } catch (error) {
      throw failure('execution_claim_failed', error);
    }
    let active = initial;
    if (!claimed.claimed) {
      const existing = parseStored(claimed.existingData);
      if (existing.intentHash !== intentHash) throw failure('execution_identity_conflict');
      if (existing.state !== 'completed' && existing.leaseExpiresAt > Date.now())
        throw failure('execution_in_progress');
      if (existing.state === 'completed') {
        const run = new ReleaseNotesRun(context, runtime, key, existing, true);
        await run.recover();
        return run;
      }
      active = { ...existing, ownerToken: randomUUID(), state: 'running', leaseExpiresAt: initial.leaseExpiresAt };
      try {
        if (!(await cacheRepository.casUpdateDedup(key, 'ownerToken', existing.ownerToken, active)))
          throw failure('execution_claim_lost');
      } catch (error) {
        if (isPlatformCompletionAccountingError(error)) throw error;
        throw failure('execution_claim_failed', error);
      }
    }
    const run = new ReleaseNotesRun(context, runtime, key, active, false);
    try {
      await run.recover();
    } catch (error) {
      await run.retryable();
      throw error;
    }
    return run;
  }

  get config(): ReleaseNotesConfig {
    return this.receipt.config;
  }
  get result(): ReleaseNotesFinalResult | undefined {
    return this.receipt.final;
  }
  get modelId(): string | undefined {
    return this.receipt.modelId;
  }

  async pinModel(modelId: string): Promise<void> {
    if (this.receipt.modelId && this.receipt.modelId !== modelId) throw failure('execution_model_conflict');
    if (!this.receipt.modelId) await this.replace({ ...this.receipt, modelId });
  }

  async authorizeOptionalFallback(model: ModelInfo, prompt: string, phase: string, fallback: unknown): Promise<void> {
    if (!optionalPhases.has(phase)) throw failure('invalid_optional_phase');
    await this.assertOwned();
    const slot = this.slot(phase);
    const promptHash = digest(prompt);
    const admission = this.receipt.admissions[slot] ?? {
      generation: 0,
      callKey: `${slot}.admission.0`,
      promptHash,
      modelId: model.id,
    };
    if (admission.promptHash !== promptHash || admission.modelId !== model.id)
      throw failure('execution_input_conflict');
    let artifact: string;
    try {
      artifact = optionalFallbackSchema.shape.artifact.parse(platformAccountingPayload(fallback));
    } catch (error) {
      throw failure('optional_fallback_invalid', error);
    }
    const previous = this.receipt.optionalFallbacks[slot];
    if (
      previous &&
      (previous.artifact !== artifact || previous.promptHash !== promptHash || previous.modelId !== model.id)
    )
      throw failure('execution_input_conflict');
    const decision = {
      promptHash,
      modelId: model.id,
      artifact,
      providerCallId: createPlatformProviderCallId(this.context.attribution, admission.callKey),
      admissionGeneration: admission.generation,
      state: previous?.state ?? ('authorized' as const),
    };
    await this.replace({
      ...this.receipt,
      admissions: { ...this.receipt.admissions, [slot]: admission },
      optionalFallbacks: { ...this.receipt.optionalFallbacks, [slot]: decision },
    });
  }

  async acceptOptionalFallback(error: unknown, phase: string, fallback: unknown): Promise<boolean> {
    if (!isPlatformCompletionAccountingError(error) || error.reason !== 'provider_usage_unresolved') return false;
    await this.assertOwned();
    const slot = this.slot(phase);
    const decision = this.optionalDecision(slot);
    if (
      !decision ||
      error.providerCallId !== decision.providerCallId ||
      decision.artifact !== platformAccountingPayload(fallback)
    )
      throw failure('optional_fallback_conflict');
    const attempt = await readAttempt(decision.providerCallId);
    if (attempt?.state !== 'unresolved') throw failure('optional_fallback_not_unresolved');
    if (decision.state !== 'accepted')
      await this.replace({
        ...this.receipt,
        optionalFallbacks: { ...this.receipt.optionalFallbacks, [slot]: { ...decision, state: 'accepted' } },
      });
    return true;
  }

  /**
   * Records that both stored replies of a phase failed validation, so the next delivery calls the model again
   * under new call ids instead of replaying them. Throws once the run has used all its rounds.
   */
  async rejectReplies(phase: string, detail: string): Promise<void> {
    await this.assertOwned();
    const replies = [0, 1].map(attempt => this.receipt.calls[this.slot(`${phase}.${attempt}`)]);
    if (!fatalPhases.includes(phase) || replies.some(reply => !reply || reply.error))
      throw failure('invalid_rejection');
    await this.replace({
      ...this.receipt,
      rejectedRounds: { ...this.receipt.rejectedRounds, [phase]: this.round(phase) + 1 },
    });
    if (this.exhausted) throw new ReleaseNotesRetriesExhaustedError(detail);
  }

  private get exhausted(): boolean {
    const rejected = Object.values(this.receipt.rejectedRounds ?? {}).reduce((total, rounds) => total + rounds, 0);
    return rejected >= RELEASE_NOTES_MAX_REJECTED_ROUNDS;
  }

  private round(phase: string): number {
    return this.receipt.rejectedRounds?.[phase] ?? 0;
  }

  /** Receipt key for a call in its phase's current round. Round 0 keeps the bare key that stored receipts use. */
  private slot(callKey: string): string {
    const round = this.round(callKey.slice(0, callKey.lastIndexOf('.')));
    return round === 0 ? callKey : `${callKey}${ROUND_SEPARATOR}${round}`;
  }

  private optionalDecision(slot: string) {
    const decision = this.receipt.optionalFallbacks[slot];
    const admission = this.receipt.admissions[slot];
    if (!decision) return undefined;
    if (
      !optionalPhases.has(phaseOfSlot(slot)) ||
      !admission ||
      decision.promptHash !== admission.promptHash ||
      decision.modelId !== admission.modelId ||
      decision.admissionGeneration !== admission.generation ||
      decision.providerCallId !== createPlatformProviderCallId(this.context.attribution, admission.callKey)
    )
      throw failure('optional_fallback_conflict');
    return decision;
  }

  async completeCall(backend: ICompletionBackend, model: ModelInfo, prompt: string, phase: string): Promise<string> {
    if (!(phases as readonly string[]).includes(phase)) throw failure('invalid_call_key');
    await this.assertOwned();
    if (this.exhausted) throw new ReleaseNotesRetriesExhaustedError();
    const slot = this.slot(phase);
    const promptHash = digest(prompt);
    let admission = this.receipt.admissions[slot];
    if (!admission) {
      admission = { generation: 0, callKey: `${slot}.admission.0`, promptHash, modelId: model.id };
      await this.replace({ ...this.receipt, admissions: { ...this.receipt.admissions, [slot]: admission } });
    }
    if (admission.promptHash !== promptHash || admission.modelId !== model.id)
      throw failure('execution_input_conflict');
    let callId = createPlatformProviderCallId(this.context.attribution, admission.callKey);
    let existing = await readAttempt(callId);
    while (existing?.state === 'registered' && existing.leaseExpiresAt.getTime() <= Date.now()) {
      if (admission.generation >= 2) throw failure('manual_recovery_required');
      const generation = admission.generation + 1;
      admission = { ...admission, generation, callKey: `${slot}.admission.${generation}` };
      await this.replace({ ...this.receipt, admissions: { ...this.receipt.admissions, [slot]: admission } });
      callId = createPlatformProviderCallId(this.context.attribution, admission.callKey);
      existing = await readAttempt(callId);
    }
    const optional = this.receipt.optionalFallbacks[slot];
    if (optional && (optional.providerCallId !== callId || optional.admissionGeneration !== admission.generation)) {
      if (optional.state !== 'authorized') throw failure('optional_fallback_conflict');
      await this.replace({
        ...this.receipt,
        optionalFallbacks: {
          ...this.receipt.optionalFallbacks,
          [slot]: { ...optional, providerCallId: callId, admissionGeneration: admission.generation },
        },
      });
    }
    const decision = this.optionalDecision(slot);
    if (existing?.state === 'unresolved' && decision?.state === 'accepted')
      throw new PlatformCompletionAccountingError('provider_usage_unresolved', callId);
    const saved = this.receipt.calls[slot];
    if (saved) {
      if (saved.promptHash !== promptHash || saved.modelId !== model.id) throw failure('execution_input_conflict');
      if (existing?.state !== 'recorded') throw failure('manual_recovery_required');
      if (saved.error) {
        const error = new Error(saved.error.message);
        error.name = saved.error.name;
        throw error;
      }
      if (existing.usage?.status !== 'ok') throw failure('manual_recovery_required');
      return saved.text;
    }
    if (existing && existing.state !== 'registered') throw failure('manual_recovery_required');
    let text = '';
    let artifactWrite: Promise<{ ok: true } | { ok: false; error: unknown }> | undefined;
    const wrapped = Object.assign(Object.create(backend) as ICompletionBackend, {
      complete: async (...parameters: Parameters<ICompletionBackend['complete']>) => {
        let usage: CompletionInfo | undefined;
        let multipleTurns: CompletionInfo['turnUsage'];
        let providerError: unknown;
        let providerFailed = false;
        const capture = (info: CompletionInfo, terminal = false) => {
          if (info.turnUsage && info.turnUsage.length > 1) multipleTurns = structuredClone(info.turnUsage);
          const fields = [
            'inputTokens',
            'outputTokens',
            'cacheReadInputTokens',
            'cacheCreationInputTokens',
            'cacheWrite1hInputTokens',
          ] as const;
          const aggregateChanged =
            !info.turnUsage && fields.some(field => info[field] !== undefined && info[field] !== usage?.[field]);
          if (terminal) usage = undefined;
          else if (aggregateChanged && usage) {
            const { turnUsage: _turns, ...previous } = usage;
            usage = previous;
          }
          const snapshot: CompletionInfo = {};
          for (const field of fields) if (info[field] !== undefined) snapshot[field] = info[field];
          if (info.turnUsage) snapshot.turnUsage = structuredClone(info.turnUsage);
          usage = { ...usage, ...snapshot };
          if (multipleTurns) usage.turnUsage = structuredClone(multipleTurns);
        };
        try {
          await backend.complete(parameters[0], parameters[1], parameters[2], async (texts, info) => {
            if (info) capture(info);
            await parameters[3](texts);
          });
        } catch (error) {
          providerFailed = true;
          providerError = error;
          if ((isLlmTimeoutError(error) || error instanceof SafetyRefusalError) && error.usage)
            capture({ ...error.usage, turnUsage: error.usage.turnUsage?.slice() }, true);
        }
        // Join receipt storage after the meter clears its provider timer.
        artifactWrite = this.replace({
          ...this.receipt,
          calls: {
            ...this.receipt.calls,
            [slot]: {
              promptHash,
              modelId: model.id,
              text,
              ...(providerFailed && {
                error: {
                  name: providerError instanceof Error ? providerError.name : 'Error',
                  message: providerError instanceof Error ? providerError.message : String(providerError),
                },
              }),
            },
          },
        }).then(
          () => ({ ok: true as const }),
          error => ({ ok: false as const, error })
        );
        if (usage) await parameters[3]([], structuredClone(usage));
        if (providerFailed) throw providerError;
      },
    });
    const context = {
      ...this.context,
      deadlineAt: Math.min(
        this.context.deadlineAt,
        Date.now() + RELEASE_NOTES_CALL_TIMEOUT_MS + RELEASE_NOTES_RESERVE_MS
      ),
    };
    let callFailed = false;
    let callError: unknown;
    const meter = new PlatformCompletionMeter(context);
    try {
      await meter.complete(
        wrapped,
        model,
        [{ role: 'user', content: prompt }],
        { temperature: 0.2, stream: false },
        async texts => {
          const chunk = texts.filter(Boolean).join('');
          if (text.length + chunk.length > RELEASE_NOTES_MAX_RESPONSE_CHARS)
            throw new Error('Release-note response exceeded its size limit');
          text += chunk;
        },
        admission.callKey
      );
    } catch (error) {
      callFailed = true;
      callError = error;
    }
    const stored = await artifactWrite;
    if (callFailed && isPlatformCompletionAccountingError(callError)) throw callError;
    if (stored && !stored.ok) throw failure('result_persistence_failed', stored.error);
    if (callFailed) throw callError;
    await this.assertOwned();
    return text;
  }

  async saveFinal(result: ReleaseNotesFinalResult): Promise<void> {
    await this.assertOwned();
    await this.replace({ ...this.receipt, final: finalSchema.parse(result) });
  }

  async shouldAnnounce(): Promise<boolean> {
    await this.assertOwned();
    if (this.receipt.announcement !== 'pending') return false;
    await this.replace({ ...this.receipt, announcement: 'attempted' });
    return true;
  }

  async announced(): Promise<void> {
    await this.replace({ ...this.receipt, announcement: 'finished' });
  }
  async complete(): Promise<void> {
    await this.assertOwned();
    await this.replace({ ...this.receipt, state: 'completed' });
  }

  async retryable(): Promise<void> {
    const persisted = parseStored(await readStored(this.key));
    if (persisted.ownerToken !== this.receipt.ownerToken || persisted.state === 'completed') return;
    await this.replace({ ...persisted, state: 'retryable', leaseExpiresAt: Date.now() });
  }

  private async recover(): Promise<void> {
    let afterProviderCallId: string | undefined;
    for (let page = 0; page < 20; page++) {
      const diagnostic = await this.context.accounting.diagnostics({
        limit: 100,
        executionId: this.context.attribution.executionId,
        afterProviderCallId,
      });
      let unsafe = false;
      for (const attempt of diagnostic.attempts) {
        if (attempt.state === 'usage_known') {
          if (!attempt.usage) throw failure('recovery_pending');
          await this.context.accounting.settle(attempt.providerCallId, attempt.usage);
        } else if (attempt.state === 'dispatched') {
          if (attempt.leaseExpiresAt.getTime() <= Date.now())
            await platformAttemptRepository.markUnresolved(attempt.providerCallId, 'expired_intent', new Date());
          unsafe = true;
        } else if (attempt.state === 'unresolved') {
          const slot = Object.keys(this.receipt.optionalFallbacks).find(
            key => this.receipt.optionalFallbacks[key].providerCallId === attempt.providerCallId
          );
          const decision = slot ? this.optionalDecision(slot) : undefined;
          if (!slot || !decision) unsafe = true;
          else if (decision.state !== 'accepted') {
            await this.assertOwned();
            await this.replace({
              ...this.receipt,
              optionalFallbacks: { ...this.receipt.optionalFallbacks, [slot]: { ...decision, state: 'accepted' } },
            });
          }
        }
      }
      if (unsafe) throw failure('manual_recovery_required');
      if (!diagnostic.nextCursor) return;
      if (diagnostic.nextCursor === afterProviderCallId) throw failure('recovery_cursor');
      afterProviderCallId = diagnostic.nextCursor;
    }
    throw failure('recovery_page_limit');
  }

  private async assertOwned(): Promise<void> {
    const persisted = parseStored(await readStored(this.key));
    if (
      persisted.ownerToken !== this.receipt.ownerToken ||
      persisted.state !== 'running' ||
      persisted.leaseExpiresAt <= Date.now()
    )
      throw failure('execution_claim_lost');
  }

  private async replace(receipt: Receipt): Promise<void> {
    if (this.receipt.leaseExpiresAt <= Date.now()) throw failure('execution_claim_lost');
    const next = { ...receipt, ownerToken: randomUUID() };
    try {
      if (!(await cacheRepository.casUpdateDedup(this.key, 'ownerToken', this.receipt.ownerToken, next)))
        throw failure('execution_claim_lost');
    } catch (error) {
      if (isPlatformCompletionAccountingError(error)) throw error;
      throw failure('execution_persistence_failed', error);
    }
    this.receipt = next;
  }
}
