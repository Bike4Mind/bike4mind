import { randomBytes } from 'node:crypto';
import { Logger } from '@bike4mind/observability';
import { acquirePublishLeaseWithWait, ensureRunState, newLeaseOwner, releaseLease } from './leases';
import { publishSnapshotInLease, type PublishRuntime } from './snapshot';

export const SYSTEM_AUTHOR_ID = 'system';

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

/** Ten random base32 characters: no prefix and no time component. */
export function mintPublicIncidentId(): string {
  const bytes = randomBytes(10);
  return Array.from(bytes, byte => BASE32[byte % 32]).join('');
}

export function mintUpdateId(): string {
  return `u_${randomBytes(9).toString('base64url')}`;
}

export type PublishNowResult = { published: true } | { published: false; error: 'busy' | 'failed' };

export interface PublishNowDeps {
  runtime?: PublishRuntime;
  ownerId?: () => string;
  sleep?: (ms: number) => Promise<void>;
  waitMs?: number;
  pollMs?: number;
}

/**
 * Publishes everything under the publish lease only: no probes run, and probesAsOf is carried
 * forward unchanged. Waits briefly for a concurrent publish; a timeout answers busy and the next tick publishes.
 */
export async function publishNow(deps: PublishNowDeps = {}): Promise<PublishNowResult> {
  const runtime = deps.runtime ?? (await (await import('./environment')).createStatusEnvironment().publishRuntime());
  await ensureRunState();
  const owner = (deps.ownerId ?? newLeaseOwner)();
  const lease = await acquirePublishLeaseWithWait(owner, {
    clock: runtime.clock,
    sleep: deps.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms))),
    waitMs: deps.waitMs,
    pollMs: deps.pollMs,
  });
  if (!lease) return { published: false, error: 'busy' };
  try {
    await publishSnapshotInLease(runtime, { full: true });
    return { published: true };
  } catch (error) {
    Logger.warn('[status] publishNow failed', { errorClass: error instanceof Error ? error.name : 'UnknownError' });
    return { published: false, error: 'failed' };
  } finally {
    await releaseLease('publishLease', owner);
  }
}
