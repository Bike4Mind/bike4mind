import type { ShadowDetectionAccountActivity } from '@bike4mind/common';

export type DetectionAccountActivityDeps = {
  lastApiKeyUseByUserIds: (userIds: string[]) => Promise<Record<string, Date>>;
  signupGrantReceivedByIds: (userIds: string[]) => Promise<Record<string, boolean>>;
};

/**
 * API key use and signup grant of each account the Detections page lists, in two batched reads however
 * many accounts. Spend is not read here: the case brief's account facts already carry it (loadCaseBriefs).
 */
export async function findDetectionAccountActivity(
  userIds: readonly string[],
  deps: DetectionAccountActivityDeps
): Promise<ShadowDetectionAccountActivity[]> {
  const ids = [...new Set(userIds)];
  if (ids.length === 0) return [];
  const [lastKeyUse, grants] = await Promise.all([
    deps.lastApiKeyUseByUserIds(ids),
    deps.signupGrantReceivedByIds(ids),
  ]);
  return ids.map(userId => ({
    userId,
    lastApiKeyUseAt: lastKeyUse[userId] ?? null,
    receivedSignupGrant: grants[userId] ?? null,
  }));
}
