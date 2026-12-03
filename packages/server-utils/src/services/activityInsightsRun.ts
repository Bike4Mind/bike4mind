import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { cacheRepository, platformAttemptRepository, usageEventRepository } from '@bike4mind/database';
import {
  PlatformAccounting,
  PlatformCompletionAccountingError,
  createPlatformAttribution,
  createPlatformProviderCallId,
  type PlatformCompletionAccountingContext,
} from '@bike4mind/services';

export const ACTIVITY_INSIGHTS_PROVIDER_TIMEOUT_MS = 120_000;
export const ACTIVITY_INSIGHTS_PERSISTENCE_RESERVE_MS = 15_000;
export const ACTIVITY_INSIGHTS_MAX_RESPONSE_SIZE = 100_000;
export const ACTIVITY_INSIGHTS_RECEIPT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const ACTIVITY_INSIGHTS_CALL_KEY = 'generate';

export interface ActivityInsightsRuntime {
  stage: string;
  deadlineAt: number;
}

export interface ActivityInsightsIntent {
  executionId: string;
  reportType: 'daily' | 'weekly';
  startDate: string;
  endDate: string;
}

const resultSchema = z
  .object({
    message: z.string().min(1).max(ACTIVITY_INSIGHTS_MAX_RESPONSE_SIZE),
    displayDate: z.string().min(1).max(128),
    hasInsights: z.boolean(),
    hadProviderCall: z.boolean(),
  })
  .strict();
export type ActivityInsightsResult = z.infer<typeof resultSchema>;

const receiptSchema = z
  .object({
    ownerToken: z.string().min(1),
    intentHash: z.string().length(64),
    state: z.enum(['running', 'retryable', 'completed']),
    admissionGeneration: z.number().int().min(0).max(2).default(0),
    leaseExpiresAt: z.number().finite(),
    result: resultSchema.optional(),
  })
  .strict();
type Receipt = z.infer<typeof receiptSchema>;

export function createActivityInsightsAccounting(
  payload: ActivityInsightsIntent,
  runtime: ActivityInsightsRuntime
): PlatformCompletionAccountingContext {
  z.object({ executionId: z.string().min(1).max(128), reportType: z.enum(['daily', 'weekly']),
    startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  }).strict().parse(payload);
  if (!runtime.stage || !Number.isFinite(runtime.deadlineAt))
    throw new PlatformCompletionAccountingError('missing_execution_context');
  if (Date.now() >= runtime.deadlineAt - ACTIVITY_INSIGHTS_PERSISTENCE_RESERVE_MS)
    throw new PlatformCompletionAccountingError('deadline_exhausted');
  const identity = createHash('sha256')
    .update(JSON.stringify([runtime.stage, payload.executionId]))
    .digest('hex');
  const environment =
    runtime.stage === 'production' || runtime.stage === 'prod'
      ? 'production'
      : runtime.stage === 'dev' || runtime.stage === 'staging'
        ? 'staging'
        : runtime.stage === 'test'
          ? 'test'
          : 'development';
  return {
    accounting: new PlatformAccounting(platformAttemptRepository, usageEventRepository),
    attribution: createPlatformAttribution(
      { environment, operation: 'activity_insights' },
      { logicalJobId: `activity-insights-job-${identity}`, executionId: `activity-insights-execution-${identity}` }
    ),
    deadlineAt: Math.min(
      runtime.deadlineAt,
      Date.now() + ACTIVITY_INSIGHTS_PROVIDER_TIMEOUT_MS + ACTIVITY_INSIGHTS_PERSISTENCE_RESERVE_MS
    ),
    persistenceReserveMs: ACTIVITY_INSIGHTS_PERSISTENCE_RESERVE_MS,
  };
}

export class ActivityInsightsRun {
  private constructor(
    readonly context: PlatformCompletionAccountingContext,
    private readonly runtime: ActivityInsightsRuntime,
    private readonly key: string,
    private receipt: Receipt,
    readonly completed: boolean
  ) {}

  static async acquire(
    payload: ActivityInsightsIntent,
    runtime: ActivityInsightsRuntime
  ): Promise<ActivityInsightsRun> {
    const context = createActivityInsightsAccounting(payload, runtime);
    const intentHash = createHash('sha256')
      .update(JSON.stringify([payload.executionId, payload.reportType, payload.startDate, payload.endDate]))
      .digest('hex');
    const key = `activity-insights-run:${context.attribution.executionId}`;
    const stored = await cacheRepository.readDedup(key);
    const previous = stored === null ? undefined : receiptSchema.parse(stored);
    if (previous && previous.intentHash !== intentHash)
      throw new PlatformCompletionAccountingError('execution_identity_conflict');
    if (previous?.state === 'running' && previous.leaseExpiresAt > Date.now())
      throw new PlatformCompletionAccountingError('execution_in_progress');
    const generation = previous?.admissionGeneration ?? 0;
    const callKey = generation === 0 ? ACTIVITY_INSIGHTS_CALL_KEY : `${ACTIVITY_INSIGHTS_CALL_KEY}:${generation}`;
    const callId = createPlatformProviderCallId(context.attribution, callKey);
    for (let index = 0; index < 3; index++) {
      const candidateKey = index === 0 ? ACTIVITY_INSIGHTS_CALL_KEY : `${ACTIVITY_INSIGHTS_CALL_KEY}:${index}`;
      const candidateId = createPlatformProviderCallId(context.attribution, candidateKey);
      const candidate = await platformAttemptRepository.get(candidateId);
      if (!candidate) continue;
      if (
        !previous ||
        index > generation ||
        (index < generation &&
          (candidate.state !== 'registered' ||
            candidate.dispatchedAt ||
            candidate.usage ||
            candidate.leaseExpiresAt.getTime() > Date.now() ||
            (await usageEventRepository.findPlatformCall(candidateId)) !== null))
      )
        throw new PlatformCompletionAccountingError('manual_recovery_required', candidateId);
    }
    let attempt = await platformAttemptRepository.get(callId);
    if (attempt?.state === 'usage_known') {
      if (!attempt.usage) throw new PlatformCompletionAccountingError('recovery_pending', callId);
      await context.accounting.settle(callId, attempt.usage);
      attempt = await platformAttemptRepository.get(callId);
    } else if (attempt?.state === 'dispatched') {
      const recovered = await context.accounting.recover({
        now: new Date(),
        limit: 1,
        executionId: context.attribution.executionId,
      });
      if (recovered.failed.length || recovered.nextCursor)
        throw new PlatformCompletionAccountingError('recovery_pending', callId);
      attempt = await platformAttemptRepository.get(callId);
    }
    if (attempt && ['dispatched', 'usage_known', 'unresolved'].includes(attempt.state))
      throw new PlatformCompletionAccountingError('manual_recovery_required', callId);
    if (attempt?.state === 'recorded' && !previous?.result)
      throw new PlatformCompletionAccountingError('manual_recovery_required', callId);
    if (previous?.state === 'completed') {
      const completed = new ActivityInsightsRun(context, runtime, key, previous, true);
      await completed.assertFinanciallyReady();
      return completed;
    }
    const receipt: Receipt = {
      ...previous,
      ownerToken: randomUUID(),
      intentHash,
      state: 'running',
      admissionGeneration: generation,
      leaseExpiresAt: runtime.deadlineAt + 60_000,
    };
    const claimed = await cacheRepository.claimDedup(key, receipt, ACTIVITY_INSIGHTS_RECEIPT_RETENTION_MS);
    let active = receipt;
    if (!claimed.claimed) {
      const existing = receiptSchema.parse(claimed.existingData);
      if (existing.intentHash !== intentHash)
        throw new PlatformCompletionAccountingError('execution_identity_conflict');
      if (existing.state === 'completed') {
        const completedKey =
          existing.admissionGeneration === 0
            ? ACTIVITY_INSIGHTS_CALL_KEY
            : `${ACTIVITY_INSIGHTS_CALL_KEY}:${existing.admissionGeneration}`;
        const completedAttempt = await platformAttemptRepository.get(
          createPlatformProviderCallId(context.attribution, completedKey)
        );
        if (
          existing.result?.hadProviderCall &&
          (completedAttempt?.state !== 'recorded' ||
            (existing.result.hasInsights && completedAttempt.usage?.status !== 'ok'))
        )
          throw new PlatformCompletionAccountingError('manual_recovery_required');
        const completed = new ActivityInsightsRun(context, runtime, key, existing, true);
        await completed.assertFinanciallyReady();
        return completed;
      }
      if (existing.state === 'running' && existing.leaseExpiresAt > Date.now())
        throw new PlatformCompletionAccountingError('execution_in_progress');
      if (existing.admissionGeneration !== generation)
        throw new PlatformCompletionAccountingError('execution_claim_lost');
      active = { ...existing, ...receipt };
      if (!(await cacheRepository.casUpdateDedup(key, 'ownerToken', existing.ownerToken, active)))
        throw new PlatformCompletionAccountingError('execution_claim_lost');
    }
    const run = new ActivityInsightsRun(context, runtime, key, active, false);
    if (attempt?.state === 'registered' && attempt.leaseExpiresAt.getTime() <= Date.now()) {
      attempt = await platformAttemptRepository.get(callId);
      if (attempt?.state !== 'registered' || attempt.leaseExpiresAt.getTime() > Date.now())
        throw new PlatformCompletionAccountingError('manual_recovery_required', callId);
      if (
        !previous ||
        (previous.state !== 'retryable' && previous.leaseExpiresAt > Date.now()) ||
        attempt.dispatchedAt ||
        attempt.usage ||
        (await usageEventRepository.findPlatformCall(callId)) !== null ||
        generation >= 2 ||
        active.result
      )
        throw new PlatformCompletionAccountingError('manual_recovery_required', callId);
      await run.replace({ ...active, admissionGeneration: generation + 1 });
    }
    return run;
  }

  get callKey(): string {
    return this.receipt.admissionGeneration === 0
      ? ACTIVITY_INSIGHTS_CALL_KEY
      : `${ACTIVITY_INSIGHTS_CALL_KEY}:${this.receipt.admissionGeneration}`;
  }

  get result(): ActivityInsightsResult | undefined {
    return this.receipt.result;
  }

  refreshProviderDeadline(): void {
    this.context.deadlineAt = Math.min(
      this.runtime.deadlineAt,
      Date.now() + ACTIVITY_INSIGHTS_PROVIDER_TIMEOUT_MS + ACTIVITY_INSIGHTS_PERSISTENCE_RESERVE_MS
    );
  }

  async saveGenerated(result: ActivityInsightsResult): Promise<void> {
    await this.replace({ ...this.receipt, result: resultSchema.parse(result) });
  }

  async saveFallback(result: Omit<ActivityInsightsResult, 'hadProviderCall'>): Promise<void> {
    const attempt = await platformAttemptRepository.get(
      createPlatformProviderCallId(this.context.attribution, this.callKey)
    );
    if (attempt && attempt.state !== 'recorded')
      throw new PlatformCompletionAccountingError('manual_recovery_required');
    await this.saveGenerated({ ...result, hadProviderCall: attempt !== null });
  }

  private async assertFinanciallyReady(): Promise<void> {
    const callId = createPlatformProviderCallId(this.context.attribution, this.callKey);
    const attempt = await platformAttemptRepository.get(callId);
    const result = this.receipt.result;
    if (
      !result ||
      (result.hadProviderCall
        ? attempt?.state !== 'recorded' || (result.hasInsights && attempt.usage?.status !== 'ok')
        : attempt !== null)
    )
      throw new PlatformCompletionAccountingError('manual_recovery_required', callId);
  }

  async assertDeliverable(): Promise<void> {
    await this.assertFinanciallyReady();
    await this.assertOwned();
  }

  async complete(): Promise<void> {
    await this.assertDeliverable();
    await this.replace({ ...this.receipt, state: 'completed' });
  }

  async retryable(): Promise<void> {
    const persisted = receiptSchema.parse(await cacheRepository.readDedup(this.key));
    if (persisted.intentHash !== this.receipt.intentHash || persisted.state === 'completed') return;
    if (persisted.ownerToken !== this.receipt.ownerToken) return;
    await this.replace({ ...persisted, state: 'retryable' });
  }

  private async assertOwned(): Promise<void> {
    const persisted = receiptSchema.parse(await cacheRepository.readDedup(this.key));
    if (persisted.ownerToken !== this.receipt.ownerToken || persisted.leaseExpiresAt <= Date.now())
      throw new PlatformCompletionAccountingError('execution_claim_lost');
  }

  private async replace(receipt: Receipt): Promise<void> {
    if (this.receipt.leaseExpiresAt <= Date.now()) throw new PlatformCompletionAccountingError('execution_claim_lost');
    const next = { ...receipt, ownerToken: randomUUID() };
    if (!(await cacheRepository.casUpdateDedup(this.key, 'ownerToken', this.receipt.ownerToken, next)))
      throw new PlatformCompletionAccountingError('execution_claim_lost');
    this.receipt = next;
  }
}
