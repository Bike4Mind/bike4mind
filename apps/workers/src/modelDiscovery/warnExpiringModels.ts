import { getAvailableModels, logExpiringModels } from '@bike4mind/llm-adapters';
import type { ILogger } from '@bike4mind/observability';

/** Reads the model list without a user's keys (plus catalog rows once connectDB has wired them). Never throws: callers are a cron run and a worker boot. */
export async function warnExpiringModels(logger: ILogger): Promise<void> {
  try {
    logExpiringModels(await getAvailableModels(null));
  } catch (error) {
    logger.warn('[model-discovery] expiring-model check failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
