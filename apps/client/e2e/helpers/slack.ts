import { existsSync } from 'fs';
import path from 'path';

const envFile = path.resolve(__dirname, '../../.env.e2e');
if (existsSync(envFile)) process.loadEnvFile(envFile);

const WEBHOOK_URL = process.env.SLACK_WEBHOOK_URL_SLOW_RESPONSES || '';
/**
 * Ceiling for a model's AVERAGE credits on the fixed CREDITS_PROMPT turn
 * (see notebook.spec.ts). It sits between the two cache states the two runs
 * can land in, so it reads as a warmup check, not a prompt-size check:
 *
 * - One run cold, one warm (warmup.setup.ts's warm has aged past the 5m
 *   prompt-cache TTL): run 1 re-pays the cache write and run 2 reads it back.
 *   Claude Opus 5.5 measures 112-117 cold and 5-6 warm, and notebook.spec.ts
 *   rounds the mean, so the average lands at 59-62. That must pass.
 * - Both runs cold (~115 on Opus 5.5) means warmup is not working at all.
 *   That must fail.
 *
 * 75 passes the first with ~13 credits of headroom and fails the second.
 * Warm runs of every monitored model sit far below it (Opus 5.5 5-6,
 * GPT-5.6 Sol 7-8).
 *
 * Both bands are measured on Opus 5.5 only. GPT-5.6 Sol's cold cost has not
 * been re-measured since #9620 narrowed this prompt's tool set, so a warmup
 * failure that hits GPT-5.6 Sol alone is not guaranteed to cross this ceiling.
 *
 * Re-derive it from those two bands when the monitored models change; do not
 * just raise it to fit a new number. A credit figure mixes prompt size with
 * cache state, provider pricing and stochastic rounding, so it cannot isolate
 * a regression. Prompt-size guarding belongs in a token budget - see #1844,
 * which owns replacing this constant.
 *
 * Must stay in sync with .github/workflows/e2e-run.yml and scripts/qa-report.mjs.
 */
export const CREDITS_THRESHOLD = 75;

export interface ModelCreditsData {
  model: string;
  avgCredits: number | null;
  /**
   * Each run's credits in order; null where the chip never rendered. Run 1 usually writes the
   * prompt cache and run 2 reads it back, so the pair separates cache state from prompt growth,
   * which the average alone cannot.
   */
  runCredits?: (number | null)[];
  avgDuration: string | null; // e.g. "6.81 secs."
  successRate: string; // e.g. "2/2"
}

async function post(text: string): Promise<void> {
  if (!WEBHOOK_URL) {
    console.log('[Slack] SLACK_WEBHOOK_URL not set — skipping notification');
    return;
  }
  try {
    await fetch(WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
    });
  } catch (err) {
    console.warn('[Slack] Failed to send notification:', (err as Error).message);
  }
}

/** Send the post-run credits summary to Slack. */
export async function notifyCreditsReport(entries: ModelCreditsData[]): Promise<void> {
  if (entries.length === 0) return;
  const lines = entries
    .map(e => {
      const failed = e.avgCredits === null || e.avgCredits > CREDITS_THRESHOLD;
      const runs = e.runCredits?.length ? ` (runs: ${e.runCredits.map(c => c ?? 'n/a').join(', ')})` : '';
      return `• ${e.model} \u2014 credits: ${e.avgCredits ?? 'n/a'}${runs} ${failed ? ':x:' : ':white_check_mark:'}`;
    })
    .join('\n');
  await post(`💳 *AI Credits Report (Playwright)*\n${lines}`);
}
