import type { Logger } from '@bike4mind/observability';

export interface WarmupStep {
  name: string;
  run: () => Promise<unknown>;
}

export interface WarmupReport {
  totalMs: number;
  steps: Array<{ name: string; ms: number; outcome: 'ok' | 'failed' | 'timed-out' }>;
  /** Steps never started because the budget was spent. */
  skipped: string[];
}

/**
 * A new task takes traffic only after the load balancer's second passing health check, one
 * interval after the first (infra/chatCompletion.ts). The warm-up has to fit in that gap, so
 * /health stays ungated; bootWarmup.test.ts pins the margin.
 */
export const BOOT_WARMUP_BUDGET_MS = 12_000;

/**
 * Runs each step once so first-use work is paid at boot instead of by the first turn the task
 * serves. One step at a time; a failed or slow step is reported and never rejects.
 */
export async function runBootWarmup({
  steps,
  logger,
  budgetMs = BOOT_WARMUP_BUDGET_MS,
}: {
  steps: WarmupStep[];
  logger: Pick<Logger, 'info' | 'warn'>;
  budgetMs?: number;
}): Promise<WarmupReport> {
  const startedAt = Date.now();
  const report: WarmupReport = { totalMs: 0, steps: [], skipped: [] };

  for (const step of steps) {
    const remainingMs = budgetMs - (Date.now() - startedAt);
    if (remainingMs <= 0) {
      report.skipped.push(step.name);
      continue;
    }

    const stepStartedAt = Date.now();
    let budgetTimer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([
      Promise.resolve()
        .then(() => step.run())
        .then(
          () => 'ok' as const,
          err => {
            logger.warn(`Boot warm-up step ${step.name} failed`, {
              error: err instanceof Error ? err.message : String(err),
            });
            return 'failed' as const;
          }
        ),
      new Promise<'timed-out'>(resolve => {
        budgetTimer = setTimeout(() => resolve('timed-out'), remainingMs);
      }),
    ]);
    clearTimeout(budgetTimer);
    report.steps.push({ name: step.name, ms: Date.now() - stepStartedAt, outcome });
  }

  report.totalMs = Date.now() - startedAt;
  logger.info('ChatCompletion boot warm-up finished', report);
  return report;
}
