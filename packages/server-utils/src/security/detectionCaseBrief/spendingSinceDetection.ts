import type { ShadowDetectionItem, ShadowDetectionSpendingNow } from '@bike4mind/common';
import type { IUserSpendWindow } from '@bike4mind/database';

/** usageEventRepository.creditsChargedInWindows */
export type CreditsChargedInWindows = (windows: readonly IUserSpendWindow[]) => Promise<Record<string, number>>;

const unreviewed = (items: readonly ShadowDetectionItem[]) => items.filter(item => item.verdict === null);

/** Each account on an unreviewed detection that was charged credits after the detection, with the credits. */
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
    const credits = charged[key] ?? 0;
    return credits > 0 ? [{ detectionId, userId, credits }] : [];
  });
}

/**
 * The accounts on unreviewed detections charged credits since the later of their earliest detection and
 * `floor`, and the credits charged in that time. An account on several detections counts once.
 */
export async function spendingNowSince(
  items: readonly ShadowDetectionItem[],
  floor: Date,
  creditsChargedInWindows: CreditsChargedInWindows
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
  const spenders = Object.values(charged).filter(credits => credits > 0);
  return { accounts: spenders.length, credits: spenders.reduce((sum, credits) => sum + credits, 0) };
}
