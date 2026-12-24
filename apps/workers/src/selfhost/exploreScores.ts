import { runExploreScoresJob } from '@workers/cron/exploreScores';
import type { SelfHostWorker } from './selfHostWorker';

/** Matches the hosted ExploreScoresCron's rate(15 minutes) in infra/cron.ts; keep them in step. */
export const EXPLORE_SCORES_INTERVAL_MS = 15 * 60_000;

export function registerExploreScores(worker: Pick<SelfHostWorker, 'registerScheduledTask'>): void {
  worker.registerScheduledTask(
    'exploreScores',
    EXPLORE_SCORES_INTERVAL_MS,
    async () => {
      await runExploreScoresJob();
    },
    // Scores derive from stored daily views, so a boot run only brings the next tick forward.
    { runOnStartup: true }
  );
}
