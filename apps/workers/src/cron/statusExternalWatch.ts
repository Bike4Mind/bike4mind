import { Logger } from '@bike4mind/observability';
import { createS3ExternalStore, runExternalWatch } from '@bike4mind/server-utils/status/externalWatch';

/**
 * Off-app reachability check, scheduled at rate(1 minute) in infra/statusExternalWatch.ts. It runs in its own
 * region with no VPC, database or secrets; its one dependency on the app's side is the snapshot bucket it writes.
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
