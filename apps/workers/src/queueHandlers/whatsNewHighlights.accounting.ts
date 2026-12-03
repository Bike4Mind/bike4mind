import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { cacheRepository, platformAttemptRepository, usageEventRepository } from '@bike4mind/database';
import {
  PlatformAccounting,
  PlatformCompletionAccountingError,
  createPlatformAttribution,
  platformEnvironmentForStage,
  createPlatformProviderCallId,
  type PlatformCompletionAccountingContext,
} from '@bike4mind/services';
import type { WhatsNewHighlightsPayload } from '@bike4mind/server-utils/whatsNew/whatsNewHighlights.types';

export const HIGHLIGHTS_PROVIDER_TIMEOUT_MS = 120_000;
export const HIGHLIGHTS_PERSISTENCE_RESERVE_MS = 15_000;
export const HIGHLIGHTS_MAX_RESPONSE_SIZE = 100_000;
export const HIGHLIGHTS_RECEIPT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const HIGHLIGHTS_CALL_KEY = 'generate';

export interface HighlightsRuntime {
  stage: string;
  deadlineAt: number;
}

const resultSchema = z
  .object({
    text: z.string().min(1).max(HIGHLIGHTS_MAX_RESPONSE_SIZE),
    dateRange: z.object({ start: z.string(), end: z.string() }).strict(),
    queryRange: z.object({ start: z.string().datetime(), end: z.string().datetime() }).strict(),
    attachMarkdownFile: z.boolean(),
    releaseNotesProcessed: z.number().int().nonnegative(),
  })
  .strict();
export type HighlightsResult = z.infer<typeof resultSchema>;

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

export function createHighlightsAccounting(
  payload: WhatsNewHighlightsPayload,
  runtime: HighlightsRuntime
): PlatformCompletionAccountingContext {
  z.string().min(1).max(128).parse(payload.correlationId);
  if (!runtime.stage || !Number.isFinite(runtime.deadlineAt))
    throw new PlatformCompletionAccountingError('missing_execution_context');
  if (Date.now() >= runtime.deadlineAt - HIGHLIGHTS_PERSISTENCE_RESERVE_MS)
    throw new PlatformCompletionAccountingError('deadline_exhausted');
  const identity = createHash('sha256')
    .update(JSON.stringify([runtime.stage, payload.correlationId]))
    .digest('hex');
  const environment = platformEnvironmentForStage(runtime.stage);
  return {
    accounting: new PlatformAccounting(platformAttemptRepository, usageEventRepository),
    attribution: createPlatformAttribution(
      { environment, operation: 'release_highlights' },
      { logicalJobId: `highlights-job-${identity}`, executionId: `highlights-execution-${identity}` }
    ),
    deadlineAt: Math.min(
      runtime.deadlineAt,
      Date.now() + HIGHLIGHTS_PROVIDER_TIMEOUT_MS + HIGHLIGHTS_PERSISTENCE_RESERVE_MS
    ),
    persistenceReserveMs: HIGHLIGHTS_PERSISTENCE_RESERVE_MS,
  };
}

export async function claimHighlightsRecoveryNotice(
  payload: WhatsNewHighlightsPayload,
  runtime: HighlightsRuntime
): Promise<boolean> {
  const identity = createHash('sha256')
    .update(JSON.stringify([runtime.stage, payload.correlationId]))
    .digest('hex');
  const claim = await cacheRepository.claimDedup(
    `highlights-recovery-notice:${identity}`,
    { claimedAt: new Date().toISOString() },
    HIGHLIGHTS_RECEIPT_RETENTION_MS
  );
  return claim.claimed;
}

export class HighlightsRun {
  private constructor(
    readonly context: PlatformCompletionAccountingContext,
    private readonly runtime: HighlightsRuntime,
    private readonly key: string,
    private receipt: Receipt,
    readonly completed: boolean
  ) {}

  static async acquire(payload: WhatsNewHighlightsPayload, runtime: HighlightsRuntime): Promise<HighlightsRun> {
    const context = createHighlightsAccounting(payload, runtime);
    const intentHash = createHash('sha256')
      .update(
        JSON.stringify([
          payload.correlationId,
          payload.environment,
          payload.startDate ?? null,
          payload.endDate ?? null,
          payload.slackChannelId ?? null,
          payload.slackTeamId ?? null,
          payload.manualTrigger ?? false,
        ])
      )
      .digest('hex');
    const key = `highlights-run:${context.attribution.executionId}`;
    const stored = await cacheRepository.readDedup(key);
    const previous = stored === null ? undefined : receiptSchema.parse(stored);
    if (previous && previous.intentHash !== intentHash)
      throw new PlatformCompletionAccountingError('execution_identity_conflict');
    if (previous?.state === 'running' && previous.leaseExpiresAt > Date.now())
      throw new PlatformCompletionAccountingError('execution_in_progress');
    const generation = previous?.admissionGeneration ?? 0;
    const callKey = generation === 0 ? HIGHLIGHTS_CALL_KEY : `${HIGHLIGHTS_CALL_KEY}:${generation}`;
    const callId = createPlatformProviderCallId(context.attribution, callKey);
    for (let index = 0; index < 3; index++) {
      const candidateKey = index === 0 ? HIGHLIGHTS_CALL_KEY : `${HIGHLIGHTS_CALL_KEY}:${index}`;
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
    if (attempt?.state === 'recorded' && (attempt.usage?.status !== 'ok' || !previous?.result))
      throw new PlatformCompletionAccountingError('manual_recovery_required', callId);
    if (previous?.state === 'completed') return new HighlightsRun(context, runtime, key, previous, true);
    const receipt: Receipt = {
      ...previous,
      ownerToken: randomUUID(),
      intentHash,
      state: 'running',
      admissionGeneration: generation,
      leaseExpiresAt: runtime.deadlineAt + 60_000,
    };
    const claimed = await cacheRepository.claimDedup(key, receipt, HIGHLIGHTS_RECEIPT_RETENTION_MS);
    let active = receipt;
    if (!claimed.claimed) {
      const existing = receiptSchema.parse(claimed.existingData);
      if (existing.intentHash !== intentHash)
        throw new PlatformCompletionAccountingError('execution_identity_conflict');
      if (existing.state === 'completed') {
        const completedKey =
          existing.admissionGeneration === 0
            ? HIGHLIGHTS_CALL_KEY
            : `${HIGHLIGHTS_CALL_KEY}:${existing.admissionGeneration}`;
        const completedAttempt = await platformAttemptRepository.get(
          createPlatformProviderCallId(context.attribution, completedKey)
        );
        if (existing.result && (completedAttempt?.state !== 'recorded' || completedAttempt.usage?.status !== 'ok'))
          throw new PlatformCompletionAccountingError('manual_recovery_required');
        return new HighlightsRun(context, runtime, key, existing, true);
      }
      if (existing.state === 'running' && existing.leaseExpiresAt > Date.now())
        throw new PlatformCompletionAccountingError('execution_in_progress');
      if (existing.admissionGeneration !== generation)
        throw new PlatformCompletionAccountingError('execution_claim_lost');
      active = { ...existing, ...receipt };
      if (!(await cacheRepository.casUpdateDedup(key, 'ownerToken', existing.ownerToken, active)))
        throw new PlatformCompletionAccountingError('execution_claim_lost');
    }
    const run = new HighlightsRun(context, runtime, key, active, false);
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
      ? HIGHLIGHTS_CALL_KEY
      : `${HIGHLIGHTS_CALL_KEY}:${this.receipt.admissionGeneration}`;
  }

  get result(): HighlightsResult | undefined {
    return this.receipt.result;
  }

  refreshProviderDeadline(): void {
    this.context.deadlineAt = Math.min(
      this.runtime.deadlineAt,
      Date.now() + HIGHLIGHTS_PROVIDER_TIMEOUT_MS + HIGHLIGHTS_PERSISTENCE_RESERVE_MS
    );
  }

  async saveGenerated(result: HighlightsResult): Promise<void> {
    await this.replace({ ...this.receipt, result: resultSchema.parse(result) });
  }

  async assertDeliverable(): Promise<void> {
    const callId = createPlatformProviderCallId(this.context.attribution, this.callKey);
    const attempt = await platformAttemptRepository.get(callId);
    if (attempt?.state !== 'recorded' || attempt.usage?.status !== 'ok' || !this.receipt.result)
      throw new PlatformCompletionAccountingError('manual_recovery_required', callId);
    await this.assertOwned();
  }

  async complete(): Promise<void> {
    await this.assertOwned();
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
