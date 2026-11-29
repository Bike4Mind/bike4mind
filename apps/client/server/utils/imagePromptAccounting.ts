import { createHash } from 'node:crypto';
import { platformAttemptRepository, usageEventRepository } from '@bike4mind/database';
import {
  PlatformAccounting,
  createPlatformAttribution,
  PlatformCompletionAccountingError,
  isPlatformCompletionAccountingError,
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
      : execution.stage === 'staging'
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

export async function assertImagePromptAdmission(context: PlatformCompletionAccountingContext): Promise<void> {
  const providerCallId = createHash('sha256')
    .update(context.attribution.executionId + ':' + context.attribution.operation + ':' + IMAGE_PROMPT_CALL_KEY)
    .digest('hex');
  try {
    const existing = await platformAttemptRepository.get(providerCallId);
    if (existing?.state === 'dispatched' || existing?.state === 'usage_known')
      throw new PlatformCompletionAccountingError('recovery_pending', providerCallId);
    if (existing) throw new PlatformCompletionAccountingError('admission_refused', providerCallId);
  } catch (error) {
    if (isPlatformCompletionAccountingError(error)) throw error;
    throw new PlatformCompletionAccountingError('admission_failed', providerCallId, { cause: error });
  }
}

export function isFatalImagePromptAccountingError(error: unknown): boolean {
  return (
    isPlatformCompletionAccountingError(error) &&
    !['deadline_exhausted', 'admission_refused', 'provider_usage_unresolved'].includes(error.reason)
  );
}

export async function recoverImagePromptAccounting(context: PlatformCompletionAccountingContext): Promise<void> {
  let afterProviderCallId: string | undefined;
  try {
    for (let page = 0; page < 20; page++) {
      if (Date.now() >= context.deadlineAt - IMAGE_PROMPT_PERSISTENCE_RESERVE_MS)
        throw new PlatformCompletionAccountingError('recovery_deadline');
      const recovered = await context.accounting.recover({
        now: new Date(),
        limit: 100,
        executionId: context.attribution.executionId,
        afterProviderCallId,
      });
      if (recovered.failed.length) throw new PlatformCompletionAccountingError('recovery_pending');
      if (!recovered.nextCursor) {
        const diagnostics = await context.accounting.diagnostics({
          limit: 1,
          executionId: context.attribution.executionId,
        });
        if (diagnostics.byState.dispatched || diagnostics.byState.usage_known)
          throw new PlatformCompletionAccountingError('recovery_pending');
        return;
      }
      if (recovered.nextCursor === afterProviderCallId) throw new PlatformCompletionAccountingError('recovery_cursor');
      afterProviderCallId = recovered.nextCursor;
    }
    throw new PlatformCompletionAccountingError('recovery_page_limit');
  } catch (error) {
    if (isPlatformCompletionAccountingError(error)) throw error;
    throw new PlatformCompletionAccountingError('recovery_failed', undefined, { cause: error });
  }
}
