import type { ShadowDetectionItem, ShadowDetectionSpendingNow } from '@bike4mind/common';
import type { IUserSpendInWindow, IUserSpendWindow } from '@bike4mind/database';

/** usageEventRepository.creditsChargedInWindows */
export type CreditsChargedInWindows = (
  windows: readonly IUserSpendWindow[]
) => Promise<Record<string, IUserSpendInWindow>>;

const unreviewed = (items: readonly ShadowDetectionItem[]) => items.filter(item => item.verdict === null);

/** Each account on an unreviewed detection whose own usage was charged after it, with the credits, whoever paid. */
export async function spendingSinceDetection(
  items: readonly ShadowDetectionItem[],
  creditsChargedInWindows: CreditsChargedInWindows
): Promise<ShadowDetectionSpendingNow[]> {
  const entries = unreviewed(items).flatMap(({ id, userIds, detectedAt }) =>
    [...new Set(userIds)].map(userId => ({ detectionId: id, userId, since: detectedAt, key: `${id}:${userId}` }))
  );
  if (entries.length === 0) return [];
  const charged = await creditsChargedInWindows(entries.map(({ key, userId, since }) => ({ key, userId, since })));
  return entries.flatMap(({ detectionId, userId, key }) => {
    const spent = charged[key];
    return spent && spent.credits > 0 ? [{ detectionId, userId, ...spent }] : [];
  });
}

/**
 * The accounts on unreviewed detections whose own usage was charged since the later of their earliest
 * detection and `floor`, and those credits, whoever paid. An account on several detections counts once.
 * Suspended accounts are left out, as in the page's "Spending now" chip (SpendingNowChip.tsx).
 */
export async function spendingNowSince(
  items: readonly ShadowDetectionItem[],
  floor: Date,
  creditsChargedInWindows: CreditsChargedInWindows,
  findSuspended: (userIds: string[]) => Promise<ReadonlySet<string>>
): Promise<{ accounts: number; credits: number }> {
  const sinceByUser = new Map<string, Date>();
  for (const item of unreviewed(items)) {
    const since = item.detectedAt > floor ? item.detectedAt : floor;
    for (const userId of item.userIds) {
      const current = sinceByUser.get(userId);
      if (!current || since < current) sinceByUser.set(userId, since);
    }
  }
  if (sinceByUser.size === 0) return { accounts: 0, credits: 0 };
  const charged = await creditsChargedInWindows(
    [...sinceByUser].map(([userId, since]) => ({ key: userId, userId, since }))
  );
  const charges = Object.entries(charged).filter(([, { credits }]) => credits > 0);
  if (charges.length === 0) return { accounts: 0, credits: 0 };
  const suspended = await findSuspended(charges.map(([userId]) => userId));
  const spenders = charges.flatMap(([userId, spent]) => (suspended.has(userId) ? [] : [spent]));
  return { accounts: spenders.length, credits: spenders.reduce((sum, { credits }) => sum + credits, 0) };
}
