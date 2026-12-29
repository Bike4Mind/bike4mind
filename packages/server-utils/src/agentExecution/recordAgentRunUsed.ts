import type { IAgentExecution } from '@bike4mind/database';
import type { Logger } from '@bike4mind/observability';
import { recordFeatureUsed } from '../analytics/featureUsed';

type CompletedRun = Pick<
  IAgentExecution,
  'userId' | 'client' | 'impersonated' | 'parentExecutionId' | 'isBackgroundExecution' | 'abortedAt'
>;

/** Counts a completed top-level run for the user who started it. Child and aborted runs are skipped. Never throws. */
export async function recordAgentRunUsed(run: CompletedRun, logger: Logger): Promise<void> {
  if (run.impersonated || run.parentExecutionId || run.isBackgroundExecution || run.abortedAt) return;
  const { userId, client } = run;
  await recordFeatureUsed({ feature: 'agent_execution', userId, ...(client && { client }) }, logger);
}
