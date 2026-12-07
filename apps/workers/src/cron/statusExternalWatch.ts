import { Logger } from '@bike4mind/observability';
import { createS3ExternalStore, runExternalWatch } from '@bike4mind/server-utils/status/externalWatch';

/**
 * Off-app reachability check, scheduled at rate(1 minute) in infra/statusExternalWatch.ts. It runs in its own
 * region with no VPC, database or secrets, so an app outage cannot take the watcher down with it.
 */
export async function handler() {
  const appUrl = process.env.APP_URL?.trim();
  const bucket = process.env.STATUS_SNAPSHOT_BUCKET?.trim();
  const region = process.env.STATUS_SNAPSHOT_REGION?.trim();
  if (!appUrl || !bucket || !region) {
    throw new Error('statusExternalWatch needs APP_URL, STATUS_SNAPSHOT_BUCKET and STATUS_SNAPSHOT_REGION');
  }
  const file = await runExternalWatch({ appUrl, store: createS3ExternalStore({ bucket, region }) });
  Logger.info('status external watch', { report: 'status-external-watch', state: file.state, seq: file.seq });
  return file;
}
