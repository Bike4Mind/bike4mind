/**
 * Recomputes Explore ranking stats on published pages their owners listed in Explore.
 *
 * Schedule: rate(15 minutes) (infra/cron.ts ExploreScoresCron).
 * Self-host: apps/workers/src/selfhost/exploreScores.ts.
 */
import { connectDB } from '@bike4mind/database';
import { runExploreScores } from '@bike4mind/database/models/content/runExploreScores';
import { Logger } from '@bike4mind/observability';
import { withCronHeartbeat } from '@bike4mind/server-utils/status/cronHeartbeat';
import { Config } from '@bike4mind/server-utils/utils/config';
import { Resource } from 'sst';

const logger = new Logger({ metadata: { service: 'exploreScores' } });

async function scoreListedPages(): Promise<{ updated: number }> {
  const { updated } = await runExploreScores();
  logger.info('[exploreScores] scores updated', { updated });
  return { updated };
}

export const runExploreScoresJob = withCronHeartbeat('exploreScores', scoreListedPages);

export async function handler(): Promise<{ updated: number }> {
  await connectDB(Config.MONGODB_URI.replace('%STAGE%', Resource.App.stage));
  return runExploreScoresJob();
}
