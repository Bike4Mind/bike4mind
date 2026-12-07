import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  activityInsightsReportRepository,
  platformAttemptRepository,
  usageEventRepository,
  User,
  mongoose,
} from '@bike4mind/database';
import {
  ActivityInsightsReceipt as receiptSchema,
  ActivityInsightsResult as resultSchema,
  ACTIVITY_INSIGHTS_MAX_SUBJECTS,
  type IActivityInsightsReceipt,
  type IActivityInsightsResult,
} from '@bike4mind/common';
import { DELETED_USER_ID } from '../dataSubject/placeholder';
import {
  activityReportActiveSubjectFilter,
  admitActivityReportSubjects,
  releaseActivityReportSubjects,
} from './activityInsightsReportAdmission';
import {
  PlatformAccounting,
  PlatformCompletionAccountingError,
  createPlatformAttribution,
  platformEnvironmentForStage,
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

export type ActivityInsightsResult = IActivityInsightsResult;
type Receipt = IActivityInsightsReceipt;

export function createActivityInsightsAccounting(
  payload: ActivityInsightsIntent,
  runtime: ActivityInsightsRuntime
): PlatformCompletionAccountingContext {
  z.object({
    executionId: z.string().min(1).max(128),
    reportType: z.enum(['daily', 'weekly']),
    startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  })
    .strict()
    .parse(payload);
  if (!runtime.stage || !Number.isFinite(runtime.deadlineAt))
    throw new PlatformCompletionAccountingError('missing_execution_context');
  if (Date.now() >= runtime.deadlineAt - ACTIVITY_INSIGHTS_PERSISTENCE_RESERVE_MS)
    throw new PlatformCompletionAccountingError('deadline_exhausted');
  const identity = createHash('sha256')
    .update(JSON.stringify([runtime.stage, payload.executionId]))
    .digest('hex');
  const environment = platformEnvironmentForStage(runtime.stage);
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
    private receipt: Receipt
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
    const stored = await activityInsightsReportRepository.read(key);
    const previous = stored === null ? undefined : receiptSchema.parse(stored);
    if (previous && previous.intentHash !== intentHash)
      throw new PlatformCompletionAccountingError('execution_identity_conflict');
    if (previous?.state === 'running' && previous.leaseExpiresAt > Date.now())
      throw new PlatformCompletionAccountingError('execution_in_progress');
    const generation = previous?.admissionGeneration ?? 0;
    const callKey = generation === 0 ? ACTIVITY_INSIGHTS_CALL_KEY : `${ACTIVITY_INSIGHTS_CALL_KEY}:${generation}`;
    const callId = createPlatformProviderCallId(context.attribution, callKey);
    const candidates = [];
    for (let index = 0; index < 3; index++) {
      const candidateKey = index === 0 ? ACTIVITY_INSIGHTS_CALL_KEY : `${ACTIVITY_INSIGHTS_CALL_KEY}:${index}`;
      const candidateId = createPlatformProviderCallId(context.attribution, candidateKey);
      let candidate = await platformAttemptRepository.get(candidateId);
      if (candidate?.state === 'usage_known') {
        if (!candidate.usage) throw new PlatformCompletionAccountingError('recovery_pending', candidateId);
        await context.accounting.settle(candidateId, candidate.usage);
        candidate = await platformAttemptRepository.get(candidateId);
      }
      candidates.push({ candidate, candidateId });
    }
    for (const [index, { candidate, candidateId }] of candidates.entries()) {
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
    if (previous?.state === 'delivery_pending') throw new PlatformCompletionAccountingError('manual_recovery_required');
    if (previous?.state === 'completed') {
      const completed = new ActivityInsightsRun(context, runtime, key, previous);
      await completed.assertFinanciallyReady();
      return completed;
    }
    const receipt: Receipt = {
      ...previous,
      reportId: previous?.reportId ?? new mongoose.Types.ObjectId().toString(),
      ownerToken: randomUUID(),
      intentHash,
      state: previous?.state === 'delivery_accepted' ? 'delivery_accepted' : 'running',
      subjectsBound: previous?.subjectsBound ?? false,
      subjectIds: previous?.subjectIds ?? [],
      admissionGeneration: generation,
      leaseExpiresAt: runtime.deadlineAt + 60_000,
    };
    const claimed = previous
      ? { claimed: await activityInsightsReportRepository.replaceOwned(key, previous.ownerToken, receipt) }
      : await activityInsightsReportRepository.claim(key, receipt, ACTIVITY_INSIGHTS_RECEIPT_RETENTION_MS);
    if (previous && !claimed.claimed) throw new PlatformCompletionAccountingError('report_artifact_unavailable');
    let active = receipt;
    if (!claimed.claimed) {
      const existing = receiptSchema.parse('existingData' in claimed ? claimed.existingData : undefined);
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
        const completed = new ActivityInsightsRun(context, runtime, key, existing);
        await completed.assertFinanciallyReady();
        return completed;
      }
      if (existing.state === 'delivery_pending')
        throw new PlatformCompletionAccountingError('manual_recovery_required');
      if (existing.state === 'running' && existing.leaseExpiresAt > Date.now())
        throw new PlatformCompletionAccountingError('execution_in_progress');
      if (existing.admissionGeneration !== generation)
        throw new PlatformCompletionAccountingError('execution_claim_lost');
      active = {
        ...existing,
        ownerToken: receipt.ownerToken,
        state: existing.state === 'delivery_accepted' ? 'delivery_accepted' : 'running',
        leaseExpiresAt: receipt.leaseExpiresAt,
      };
      if (!(await activityInsightsReportRepository.replaceOwned(key, existing.ownerToken, active)))
        throw new PlatformCompletionAccountingError('execution_claim_lost');
    }
    const run = new ActivityInsightsRun(context, runtime, key, active);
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
    if (active.state === 'delivery_accepted') await run.complete();
    return run;
  }

  get completed(): boolean {
    return this.receipt.state === 'completed';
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

  async bindSubjects(subjectIds: readonly string[] | undefined): Promise<void> {
    if (!Array.isArray(subjectIds)) throw new PlatformCompletionAccountingError('missing_subject_provenance');
    if (subjectIds.length > ACTIVITY_INSIGHTS_MAX_SUBJECTS)
      throw new PlatformCompletionAccountingError('invalid_subject_provenance');
    const subjects = [
      ...new Set(
        [...this.receipt.subjectIds, ...subjectIds].map(id => (typeof id === 'string' ? id.toLowerCase() : id))
      ),
    ]
      .filter(id => id !== DELETED_USER_ID)
      .sort();
    if (
      subjects.length > ACTIVITY_INSIGHTS_MAX_SUBJECTS ||
      subjects.some(id => typeof id !== 'string' || !/^[a-f\d]{24}$/i.test(id))
    )
      throw new PlatformCompletionAccountingError('invalid_subject_provenance');
    await this.assertOwned();
    await admitActivityReportSubjects(this.receipt.reportId, subjects);
    await this.replace({ ...this.receipt, subjectIds: subjects, subjectsBound: true });
    await releaseActivityReportSubjects(this.receipt.reportId, subjects);
  }

  async assertProviderReady(): Promise<void> {
    await this.assertOwned();
    await this.assertSubjectsActive(this.receipt);
  }

  private async assertSubjectsActive(receipt: Receipt): Promise<void> {
    if (!receipt.subjectsBound) throw new PlatformCompletionAccountingError('missing_subject_provenance');
    if (!receipt.subjectIds.length) return;
    const users = await User.collection
      .find(
        {
          _id: { $in: receipt.subjectIds.map(id => new mongoose.Types.ObjectId(id)) },
          ...activityReportActiveSubjectFilter,
        },
        { projection: { _id: 1 }, limit: ACTIVITY_INSIGHTS_MAX_SUBJECTS + 1 }
      )
      .toArray();
    if (users.length !== receipt.subjectIds.length) {
      await activityInsightsReportRepository.deleteOwned(this.key, receipt.ownerToken, receipt.reportId);
      throw new PlatformCompletionAccountingError('report_subject_unavailable');
    }
  }

  async saveGenerated(result: ActivityInsightsResult): Promise<void> {
    await this.assertProviderReady();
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
    await this.assertSubjectsActive(this.receipt);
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

  /** An uncertain external effect stays fenced; accepted delivery retries only its finalization. */
  async deliver(send: () => Promise<void>): Promise<void> {
    if (this.completed) return;
    if (this.receipt.state === 'delivery_pending')
      throw new PlatformCompletionAccountingError('manual_recovery_required');
    if (this.receipt.state !== 'delivery_accepted') {
      await this.assertDeliverable();
      await this.replace({ ...this.receipt, state: 'delivery_pending' });
      await send();
      await this.replace({ ...this.receipt, state: 'delivery_accepted' });
    }
    await this.complete();
  }

  async retryable(): Promise<void> {
    const stored = await activityInsightsReportRepository.read(this.key);
    if (!stored) return;
    const persisted = receiptSchema.parse(stored);
    if (
      persisted.intentHash !== this.receipt.intentHash ||
      persisted.state === 'completed' ||
      persisted.state === 'delivery_pending' ||
      persisted.state === 'delivery_accepted'
    )
      return;
    if (persisted.ownerToken !== this.receipt.ownerToken) return;
    await this.replace({ ...persisted, state: 'retryable' });
  }

  private async assertOwned(): Promise<void> {
    const stored = await activityInsightsReportRepository.read(this.key);
    if (!stored) throw new PlatformCompletionAccountingError('report_artifact_unavailable');
    const persisted = receiptSchema.parse(stored);
    if (persisted.ownerToken !== this.receipt.ownerToken || persisted.leaseExpiresAt <= Date.now())
      throw new PlatformCompletionAccountingError('execution_claim_lost');
  }

  private async replace(receipt: Receipt): Promise<void> {
    if (this.receipt.leaseExpiresAt <= Date.now()) throw new PlatformCompletionAccountingError('execution_claim_lost');
    const previous = this.receipt;
    const next = { ...receipt, ownerToken: randomUUID() };
    let attempted = false;
    try {
      if (next.subjectsBound) await this.assertSubjectsActive(next);
      attempted = true;
      if (!(await activityInsightsReportRepository.replaceOwned(this.key, previous.ownerToken, next)))
        throw new PlatformCompletionAccountingError('execution_claim_lost');
      this.receipt = next;
    } catch (error) {
      if (attempted && next.subjectsBound) {
        try {
          await this.assertSubjectsActive(next);
        } catch (subjectError) {
          await activityInsightsReportRepository.deleteOwned(this.key, next.ownerToken, next.reportId);
          await activityInsightsReportRepository.deleteOwned(this.key, previous.ownerToken, previous.reportId);
          if (!(
            subjectError instanceof PlatformCompletionAccountingError &&
            subjectError.reason === 'report_subject_unavailable'
          ))
            throw new AggregateError([error, subjectError], 'Activity report write and privacy verification failed');
        }
      } else if (error instanceof PlatformCompletionAccountingError && error.reason === 'report_subject_unavailable') {
        await activityInsightsReportRepository.deleteOwned(this.key, previous.ownerToken, previous.reportId);
      }
      throw error;
    }
    if (next.subjectsBound) {
      try {
        await this.assertSubjectsActive(next);
      } catch (error) {
        await activityInsightsReportRepository.deleteOwned(this.key, next.ownerToken, next.reportId);
        throw error;
      }
    }
  }
}
