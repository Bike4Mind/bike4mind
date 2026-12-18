/**
 * DataSyncer Lambda Infrastructure
 *
 * Lambda function that copies staging config (adminsettings, rapid reply mappings) from
 * staging MongoDB into a preview environment on its first deploy.
 *
 * Invoked during deployment by scripts/invoke-data-syncer.mjs when SYNC_PREVIEW_SETTINGS=true.
 */

import { DEFAULT_LAMBDA_ENVIRONMENT, isPreviewStage } from './constants';
import { secrets } from './secrets';
import { stagingSeedUri } from './stagingSeedUri';
import { lambdaVpc } from './vpc';

/**
 * DataSyncer Lambda Function
 *
 * Copies adminsettings and rapidreplymappings from staging into a preview stage,
 * once per preview (guarded by a syncmarkers doc in the target).
 *
 * Environment Variables:
 * - SEED_STAGE_NAME: Stage name for MongoDB URI replacement (must be a preview stage name to sync)
 * - STAGING_MONGODB_URI: Source staging database (sync is skipped when empty; set only on preview stages)
 *
 * Secrets:
 * - MONGODB_URI: Connection string template with %STAGE% placeholder
 */
export const dataSyncer = new sst.aws.Function('DataSyncer', {
  handler: 'apps/workers/src/jobs/dataSyncerHandler.handler',
  timeout: '5 minutes', // Generous timeout for copying collections
  memory: '512 MB',
  vpc: lambdaVpc,
  link: [secrets.MONGODB_URI],
  environment: {
    ...DEFAULT_LAMBDA_ENVIRONMENT,
    SEED_STAGE_NAME: process.env.SEED_STAGE_NAME || $app.stage,
    // Staging MongoDB URI for syncing staging config to preview environments
    // Set via GitHub secret STAGING_MONGODB_URI; only preview stages receive it
    STAGING_MONGODB_URI: stagingSeedUri(isPreviewStage, process.env.STAGING_MONGODB_URI),
  },
});
