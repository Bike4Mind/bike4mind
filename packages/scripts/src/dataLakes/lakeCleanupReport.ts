#!/usr/bin/env tsx

/**
 * Read-only list of placeholder lakes and lakes owned by test accounts, with the numbers to weigh
 * archiving each. Writes nothing; archiving goes through the lake lifecycle route.
 *
 * Usage (inside an SST shell so the Mongo URI resolves):
 *   npx sst shell --stage <stage> pnpm --filter @bike4mind/scripts report:lake-cleanup
 */

import { collectLakeCleanupReport, formatLakeCleanupReport } from './lakeCleanupReportData';

async function main() {
  // The db-core connectDB, not the @bike4mind/database one, which seeds catalog rows on connect.
  const { connectDB } = await import('@bike4mind/db-core');
  const { Resource } = await import('sst');
  const { Config } = await import('../../utils/config');

  const mongoURI = process.env.MONGODB_URI ?? Config.MONGODB_URI;
  await connectDB(mongoURI.replace('%STAGE%', Resource.App.stage), undefined, {
    autoIndex: false,
    autoCreate: false,
    readPreference: 'secondaryPreferred',
  });
  console.log(formatLakeCleanupReport(await collectLakeCleanupReport()));
  process.exit(0);
}

main().catch(error => {
  console.error('[lake-cleanup-report] failed:', error);
  process.exit(1);
});
