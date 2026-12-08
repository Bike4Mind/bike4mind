import { createHash } from 'node:crypto';
import { platformAttemptRepository, usageEventRepository } from '@bike4mind/database';
import {
  PlatformAccounting,
  createPlatformAttribution,
  PlatformCompletionAccountingError,
  isPlatformCompletionAccountingError,
  type PlatformCompletionAccountingContext,
} from '@bike4mind/services';

export function createTelemetryAccounting(
  source: 'manual-analyze' | 'manual-issue' | 'alert',
  executionIdentity: string,
  stage: string
): PlatformCompletionAccountingContext {
  if (!executionIdentity || !stage) throw new PlatformCompletionAccountingError('missing_execution_identity');
  const identity = createHash('sha256')
    .update(JSON.stringify([stage, source, executionIdentity]))
    .digest('hex');
  const environment =
    stage === 'production' || stage === 'prod'
      ? 'production'
      : stage === 'staging' || stage === 'dev'
        ? 'staging'
        : stage === 'test'
          ? 'test'
          : 'development';
  return {
    accounting: new PlatformAccounting(platformAttemptRepository, usageEventRepository),
    attribution: createPlatformAttribution(
      { environment, operation: 'telemetry_analysis' },
      { logicalJobId: `telemetry-job-${identity}`, executionId: `telemetry-execution-${identity}` }
    ),
    deadlineAt: Date.now() + 120_000,
  };
}

export async function assertTelemetryAnalysisAdmission(context: PlatformCompletionAccountingContext): Promise<void> {
  const providerCallId = createHash('sha256')
    .update(context.attribution.executionId + ':' + context.attribution.operation + ':analysis')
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

export function isFatalTelemetryAccountingError(error: unknown): boolean {
  return (
    isPlatformCompletionAccountingError(error) &&
    !['deadline_exhausted', 'admission_refused', 'provider_usage_unresolved'].includes(error.reason)
  );
}

export async function recoverTelemetryAccounting(context: PlatformCompletionAccountingContext): Promise<void> {
  let afterProviderCallId: string | undefined;
  try {
    for (let page = 0; page < 20; page++) {
      if (Date.now() >= context.deadlineAt - (context.persistenceReserveMs ?? 15_000))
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
