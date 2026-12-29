import { Resource } from 'sst';
import { connectDB } from '@bike4mind/db-core';
import { torExitListRepository } from '@bike4mind/database/models/auth/TorExitListModel';
import { Logger } from '@bike4mind/observability';
import { normalizeExitAddress } from '@bike4mind/server-utils/security/torExit';
import { emitMetrics } from '@bike4mind/server-utils/utils/cloudwatch';
import { Config } from '@bike4mind/server-utils/utils/config';
import { rejectSnapshot } from './snapshotGuard';

/** The Tor Project's published exit addresses, one per line. */
export const TOR_EXIT_LIST_URL = 'https://check.torproject.org/torbulkexitlist';

const FETCH_TIMEOUT_MS = 30_000;

/** Listed addresses in the form isTorExit looks up; anything that is not an IP is dropped. */
export function parseExitList(text: string): Set<string> {
  return new Set(
    text.split('\n').flatMap(line => {
      const address = normalizeExitAddress(line);
      return address ? [address] : [];
    })
  );
}

async function refresh(runAt: Date): Promise<number> {
  const response = await fetch(TOR_EXIT_LIST_URL, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const addresses = parseExitList(await response.text());
  const rejected = rejectSnapshot(addresses.size, await torExitListRepository.lastGoodCount());
  if (rejected) throw new Error(rejected);
  await torExitListRepository.replace(addresses, runAt);
  return addresses.size;
}

/**
 * Hourly refresh of the exit list isTorExit reads. A failed run keeps the previous entries, records why
 * and throws, so Lambda retries it and then dead-letters it. RefreshFailures feeds the
 * torExitRefreshFailures alarm in infra/alarms.ts - MUST STAY IN SYNC with its namespace, metric name
 * and dimensions.
 */
export async function handler() {
  const runAt = new Date();
  const report = (failures: number) =>
    emitMetrics('Lumina5/TorExitList', [
      { name: 'RefreshFailures', value: failures, dimensions: { Stage: Resource.App.stage } },
    ]);
  try {
    await connectDB(Config.MONGODB_URI.replace('%STAGE%', Resource.App.stage), undefined, { autoIndex: false });
    const count = await refresh(runAt);
    Logger.info('tor exit list refresh', { job: 'tor-exit-refresh', count });
    await report(0);
    return { status: 'success', count };
  } catch (error) {
    try {
      await torExitListRepository.recordFailure(error instanceof Error ? error.message : String(error), runAt);
    } catch (recordError) {
      Logger.warn('Could not record the exit list refresh failure', { error: String(recordError) });
    }
    await report(1);
    throw error;
  }
}
