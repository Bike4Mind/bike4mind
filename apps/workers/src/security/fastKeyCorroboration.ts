import { shadowDetectionRepository, usageEventRepository, User, userRepository } from '@bike4mind/database';
import type { SignupGrant } from '@bike4mind/common';
import { getActiveSubscriptionsForUser } from '@bike4mind/server-utils/entitlements/activeSubscriptions';
import type { userService } from '@bike4mind/services';

/**
 * Reads what evaluateFastKeyCorroboration needs about one account, or null when the account no longer
 * exists. Shared by the fast-key sweep and the stale-detection grader so both judge the same facts.
 */
export async function loadFastKeyCorroboration(
  userId: string,
  now: Date
): Promise<userService.FastKeyCorroborationFacts | null> {
  const user = await User.findById(userId, {
    createdAt: 1,
    'signupMeta.ip': 1,
    signupGrant: 1,
    lastCreditsPurchasedAt: 1,
  }).lean<{
    createdAt?: Date;
    signupMeta?: { ip?: string | null };
    signupGrant?: SignupGrant | null;
    lastCreditsPurchasedAt?: Date | null;
  }>();
  if (!user?.createdAt) return null;
  const signedUpAt = user.createdAt;
  const [linkDetectors, sameMailbox, usage, plans] = await Promise.all([
    shadowDetectionRepository.findLinkDetectors({ userId, signupIp: user.signupMeta?.ip ?? null, signedUpAt }),
    userRepository.countSameMailboxPeers([userId]),
    usageEventRepository.usageTimelineByUser(userId, signedUpAt, now),
    getActiveSubscriptionsForUser(userId),
  ]);
  return {
    signedUpAt,
    linkDetectors,
    sameMailboxAccounts: sameMailbox.get(userId) ?? 0,
    grant: user.signupGrant
      ? {
          creditsReleased: user.signupGrant.creditsReleased ?? 0,
          inviteBonusPaid: user.signupGrant.inviteBonusPaid ?? 0,
        }
      : null,
    paying: !!user.lastCreditsPurchasedAt || plans.length > 0,
    usage,
  };
}
