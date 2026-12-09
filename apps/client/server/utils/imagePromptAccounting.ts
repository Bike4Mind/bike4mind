import { createHash } from 'node:crypto';
import type { IPlatformAttempt } from '@bike4mind/common';
import { platformAttemptRepository, usageEventRepository } from '@bike4mind/database';
import {
  PlatformAccounting,
  createPlatformAttribution,
  PlatformCompletionAccountingError,
  isPlatformCompletionAccountingError,
  createPlatformProviderCallId,
  platformPersistenceReserveMs,
  type PlatformCompletionAccountingContext,
} from '@bike4mind/services';

export const IMAGE_PROMPT_PROVIDER_TIMEOUT_MS = 5_000;
export const IMAGE_PROMPT_PERSISTENCE_RESERVE_MS = 15_000;
export const IMAGE_PROMPT_CALL_KEY = 'resolve';

export type ImagePromptExecution = { id: string; stage: string };

export function createImagePromptAccounting(execution: ImagePromptExecution): PlatformCompletionAccountingContext {
  if (!execution?.id || !execution.stage) throw new PlatformCompletionAccountingError('missing_execution_identity');
  const identity = createHash('sha256')
    .update(JSON.stringify([execution.stage, execution.id]))
    .digest('hex');
  const environment =
    execution.stage === 'production' || execution.stage === 'prod'
      ? 'production'
      : execution.stage === 'dev' || execution.stage === 'staging'
        ? 'staging'
        : execution.stage === 'test'
          ? 'test'
          : 'development';
  return {
    accounting: new PlatformAccounting(platformAttemptRepository, usageEventRepository),
    attribution: createPlatformAttribution(
      { environment, operation: 'image_prompt_resolution' },
      { logicalJobId: `image-prompt-job-${identity}`, executionId: `image-prompt-execution-${identity}` }
    ),
    deadlineAt: Date.now() + IMAGE_PROMPT_PROVIDER_TIMEOUT_MS + IMAGE_PROMPT_PERSISTENCE_RESERVE_MS,
    persistenceReserveMs: IMAGE_PROMPT_PERSISTENCE_RESERVE_MS,
  };
}

export async function assertImagePromptAdmission(
  context: PlatformCompletionAccountingContext,
  snapshot?: IPlatformAttempt | null
): Promise<void> {
  const providerCallId = createPlatformProviderCallId(context.attribution, IMAGE_PROMPT_CALL_KEY);
  try {
    const existing = snapshot === undefined ? await platformAttemptRepository.get(providerCallId) : snapshot;
    if (existing?.state === 'dispatched' || existing?.state === 'usage_known')
      throw new PlatformCompletionAccountingError('recovery_pending', providerCallId);
    if (existing) throw new PlatformCompletionAccountingError('admission_refused', providerCallId);
  } catch (error) {
    if (isPlatformCompletionAccountingError(error)) throw error;
    throw new PlatformCompletionAccountingError('admission_failed', providerCallId, { cause: error });
  }
}

/**
 * Meter outcomes that leave no unaccounted provider spend, so the resolver may use its fallback prompt:
 * the call was never dispatched (`deadline_exhausted`, `admission_refused`), or it was dispatched and its
 * attempt is already durably marked `unresolved` (`provider_usage_unresolved`, e.g. the five-second provider
 * deadline aborted it before usage arrived). If that write fails the meter raises `unresolved_persistence_failed`
 * instead, which stays fatal.
 */
const RECORDED_IMAGE_PROMPT_ACCOUNTING_REASONS: readonly string[] = [
  'deadline_exhausted',
  'admission_refused',
  'provider_usage_unresolved',
];

export function isRecordedImagePromptAccountingError(error: unknown): error is PlatformCompletionAccountingError {
  return isPlatformCompletionAccountingError(error) && RECORDED_IMAGE_PROMPT_ACCOUNTING_REASONS.includes(error.reason);
}

export function isFatalImagePromptAccountingError(error: unknown): boolean {
  return isPlatformCompletionAccountingError(error) && !isRecordedImagePromptAccountingError(error);
}

export async function recoverImagePromptAccounting(
  context: PlatformCompletionAccountingContext
): Promise<IPlatformAttempt | null> {
  const providerCallId = createPlatformProviderCallId(context.attribution, IMAGE_PROMPT_CALL_KEY);
  let existing: IPlatformAttempt | null;
  try {
    existing = await platformAttemptRepository.get(providerCallId);
  } catch (error) {
    throw new PlatformCompletionAccountingError('admission_failed', providerCallId, { cause: error });
  }
  if (!existing || (existing.state !== 'dispatched' && existing.state !== 'usage_known')) return existing;
  try {
    if (Date.now() >= context.deadlineAt - platformPersistenceReserveMs(context))
      throw new PlatformCompletionAccountingError('recovery_deadline', providerCallId);
    const recovered = await context.accounting.recover({
      now: new Date(),
      limit: 1,
      executionId: context.attribution.executionId,
    });
    if (recovered.failed.length || recovered.nextCursor)
      throw new PlatformCompletionAccountingError('recovery_pending', providerCallId);
    existing = await platformAttemptRepository.get(providerCallId);
    if (!existing || existing.state === 'dispatched' || existing.state === 'usage_known')
      throw new PlatformCompletionAccountingError('recovery_pending', providerCallId);
    return existing;
  } catch (error) {
    if (isPlatformCompletionAccountingError(error)) throw error;
    throw new PlatformCompletionAccountingError('recovery_failed', providerCallId, { cause: error });
  }
}
