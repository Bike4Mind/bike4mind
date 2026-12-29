import type { Request } from 'express';
import { gearStampRepository } from '@bike4mind/database/models/content/GearStampModel';
import { Logger } from '@bike4mind/observability';
import { emitGearUnlocked } from '@server/analytics/gearEvents';
import type { GearEvaluation } from './catalog';

/** GearStamp keys that record an unlock as seen. A gear's own first-use stamp is its bare key. */
const UNLOCK_SEEN_PREFIX = 'unlocked:';
/** Written once a user's existing unlocks are recorded. */
const UNLOCKS_BASELINE = `${UNLOCK_SEEN_PREFIX}baseline`;

/**
 * Reports each gear the first time it is seen unlocked, claimed or not, so the gap between earning a
 * reward and claiming it can be measured.
 *
 * Most unlocks are derived from live data and leave no moment of their own, so "first seen" is the
 * first status read after the condition is met; the app reads the status on load. A user's first
 * read only records what they already have: those unlocks happened at some earlier time and would
 * all be dated today. A gear already claimed is recorded without an event for the same reason.
 *
 * The baseline is per user, not per gear: a gear that a user's first read did not evaluate (disabled
 * at the time, or added to the catalog later) is reported as new when first seen unlocked.
 *
 * A support session (impersonatedBy) records and sends nothing: the unlock belongs to the user's own read.
 *
 * `stamps` is the set evaluateGears read, so a call with nothing new costs no query. Two reads at
 * once can both find an unlock new; only the one that writes its row sends the event. Never throws.
 */
export async function reportNewUnlocks(
  req: Pick<Request, 'user' | 'headers'>,
  userId: string,
  evaluations: GearEvaluation[],
  stamps: ReadonlySet<string>
): Promise<void> {
  if (req.user?.impersonatedBy) return;
  const unseen = evaluations.filter(e => e.unlocked && !stamps.has(UNLOCK_SEEN_PREFIX + e.def.key));
  const hasBaseline = stamps.has(UNLOCKS_BASELINE);
  if (hasBaseline && unseen.length === 0) return;
  try {
    // Settled, not all: one failed write must not leave the others running past the response.
    const results = await Promise.allSettled(
      unseen.map(async ({ def, alreadyRewarded }) => {
        const isNew = await gearStampRepository.stamp(userId, UNLOCK_SEEN_PREFIX + def.key);
        if (isNew && hasBaseline && !alreadyRewarded) await emitGearUnlocked(req, def.key, def.kind);
      })
    );
    const failed = results.find(r => r.status === 'rejected');
    if (failed) throw failed.reason;
    // Last, so a failed first read is taken again as a first read.
    if (!hasBaseline) await gearStampRepository.stamp(userId, UNLOCKS_BASELINE);
  } catch (err) {
    Logger.warn('[gears] unlocks not recorded', { error: err instanceof Error ? err.message : String(err) });
  }
}
