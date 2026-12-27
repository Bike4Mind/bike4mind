/**
 * Puts temporary admin settings back once their end time has passed (server-utils utils/temporarySettings.ts).
 * Schedule: every 5 minutes (infra/cron.ts temporarySettingsSweep).
 * Self-host twin: apps/workers/src/selfhost/temporarySettingsSweep.ts.
 */
import '@bike4mind/server-utils/lib/settings/registerContributedSettings';
import { connectDB } from '@bike4mind/database';
import { Logger } from '@bike4mind/observability';
import { Config } from '@bike4mind/server-utils/utils/config';
import {
  endDueTemporarySettings,
  type DueTemporarySettingsSummary,
} from '@bike4mind/server-utils/utils/temporarySettings';
import { Resource } from 'sst';
import { systemAuditWriter } from '../utils/systemAuditWriter';

const TEMPORARY_SETTINGS_ACTOR = 'Temporary settings';

const logger = new Logger({ metadata: { service: 'temporarySettingsSweep' } });

/** Throws once every due setting has been tried, so a failed run is visible; the next run retries what is left. */
export async function runTemporarySettingsSweep(now: Date = new Date()): Promise<DueTemporarySettingsSummary> {
  const result = await endDueTemporarySettings({
    write: systemAuditWriter(TEMPORARY_SETTINGS_ACTOR, 'cron/temporarySettingsSweep', logger),
    logger,
    now,
  });
  if (result.reverted.length + result.superseded.length > 0) logger.info('[temporarySettingsSweep] done', result);
  if (result.failed.length > 0) {
    throw new Error(`[temporarySettingsSweep] could not put back: ${result.failed.join(', ')}`);
  }
  return result;
}

export const handler = async () => {
  await connectDB(Config.MONGODB_URI.replace('%STAGE%', Resource.App.stage));
  return runTemporarySettingsSweep();
};
