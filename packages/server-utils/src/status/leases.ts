import { randomUUID } from 'node:crypto';
import {
  StatusRunState,
  STATUS_RUN_STATE_ID,
  type IStatusRunStateDoc,
  type StatusLeaseName,
} from '@bike4mind/database';
import type { ProbesTrigger } from '@bike4mind/common/status';

export const PROBE_LEASE_TTL_MS = 55_000;
export const PUBLISH_LEASE_TTL_MS = 20_000;
export const PUBLISH_WAIT_MS = 10_000;
export const PUBLISH_POLL_MS = 500;
export const MANUAL_COOLDOWN_MS = 60_000;

export function newLeaseOwner(): string {
  return randomUUID();
}

/** Creates the run state and fills any field a document written by another path left out. */
export async function ensureRunState(): Promise<void> {
  await StatusRunState.ensureRunState();
  const epoch = new Date(0);
  const fillIfMissing = (field: string, value: unknown) => ({
    updateOne: {
      filter: { _id: STATUS_RUN_STATE_ID, [field]: null },
      update: { $set: { [field]: value } },
    },
  });
  await StatusRunState.bulkWrite(
    [
      fillIfMissing('probeLease', { owner: '', until: epoch }),
      fillIfMissing('probeLease.until', epoch),
      fillIfMissing('publishLease', { owner: '', until: epoch }),
      fillIfMissing('publishLease.until', epoch),
      fillIfMissing('seq', 0),
      fillIfMissing('dirtyDays', []),
      fillIfMissing('breakglassAppliedSeq', 0),
      fillIfMissing('lastScheduledFinishedAt', epoch),
      fillIfMissing('lastManualStartedAt', epoch),
    ],
    { ordered: true }
  );
}

export type ProbeLeaseResult =
  { ok: true; state: IStatusRunStateDoc } | { ok: false; reason: 'busy' | 'cooldown'; retryAfterSeconds?: number };

const before = (field: string, limit: Date) => ({
  $or: [{ [field]: { $exists: false } }, { [field]: { $lt: limit } }],
});

/** A manual run takes the lease and starts the deployment-wide cooldown in one atomic step. */
async function acquireManualProbeLease(owner: string, now: Date, actorId?: string) {
  const cooldownEnds = new Date(now.getTime() - MANUAL_COOLDOWN_MS);
  return StatusRunState.findOneAndUpdate(
    { _id: STATUS_RUN_STATE_ID, $and: [before('probeLease.until', now), before('lastManualStartedAt', cooldownEnds)] },
    {
      $set: {
        probeLease: { owner, until: new Date(now.getTime() + PROBE_LEASE_TTL_MS) },
        lastManualStartedAt: now,
        ...(actorId ? { lastManualActorId: actorId } : {}),
      },
      ...(actorId ? {} : { $unset: { lastManualActorId: '' } }),
    },
    { returnDocument: 'after', runValidators: true }
  ).lean<IStatusRunStateDoc>();
}

export async function acquireProbeLease(
  owner: string,
  now: Date,
  options: { trigger: ProbesTrigger; actorId?: string }
): Promise<ProbeLeaseResult> {
  const attempt = () =>
    options.trigger === 'manual'
      ? acquireManualProbeLease(owner, now, options.actorId)
      : StatusRunState.acquireLease('probeLease', owner, now, PROBE_LEASE_TTL_MS);

  const first = await attempt();
  if (first) return { ok: true, state: first };

  const current = await StatusRunState.findById(STATUS_RUN_STATE_ID).lean<IStatusRunStateDoc>();
  if (current && current.probeLease.until.getTime() > now.getTime()) return { ok: false, reason: 'busy' };
  if (options.trigger === 'manual' && current?.lastManualStartedAt) {
    const elapsed = now.getTime() - current.lastManualStartedAt.getTime();
    if (elapsed < MANUAL_COOLDOWN_MS) {
      return { ok: false, reason: 'cooldown', retryAfterSeconds: Math.ceil((MANUAL_COOLDOWN_MS - elapsed) / 1000) };
    }
  }
  // The state moved between the two reads; one more try, then report busy.
  const second = await attempt();
  return second ? { ok: true, state: second } : { ok: false, reason: 'busy' };
}

export async function acquirePublishLease(owner: string, now: Date): Promise<IStatusRunStateDoc | null> {
  return StatusRunState.acquireLease('publishLease', owner, now, PUBLISH_LEASE_TTL_MS);
}

export interface LeaseWait {
  clock: () => Date;
  sleep: (ms: number) => Promise<void>;
  waitMs?: number;
  pollMs?: number;
}

/** Polls until the publish lease frees or `waitMs` has passed. */
export async function acquirePublishLeaseWithWait(owner: string, wait: LeaseWait): Promise<IStatusRunStateDoc | null> {
  const waitMs = wait.waitMs ?? PUBLISH_WAIT_MS;
  const pollMs = wait.pollMs ?? PUBLISH_POLL_MS;
  const start = wait.clock().getTime();
  for (;;) {
    const state = await acquirePublishLease(owner, wait.clock());
    if (state) return state;
    if (wait.clock().getTime() - start + pollMs > waitMs) return null;
    await wait.sleep(pollMs);
  }
}

/** One owner-and-expiry check against the stored lease. */
export async function holdsLease(lease: StatusLeaseName, owner: string, now: Date): Promise<boolean> {
  const held = await StatusRunState.exists({
    _id: STATUS_RUN_STATE_ID,
    [`${lease}.owner`]: owner,
    [`${lease}.until`]: { $gt: now },
  });
  return held !== null;
}

export async function releaseLease(lease: StatusLeaseName, owner: string): Promise<boolean> {
  return StatusRunState.releaseLease(lease, owner);
}
