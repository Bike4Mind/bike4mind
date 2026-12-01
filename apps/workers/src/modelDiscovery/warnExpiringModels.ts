import { getAvailableModels, logExpiringModels } from '@bike4mind/llm-adapters';
import type { ILogger } from '@bike4mind/observability';

/** Reads the adapter tables and sunset map only (no user, no catalog rows). Never throws: callers are a cron run and a worker boot. */
export async function warnExpiringModels(logger: ILogger): Promise<void> {
  try {
    logExpiringModels(await getAvailableModels(null));
  } catch (error) {
    logger.warn('[model-discovery] expiring-model check failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
