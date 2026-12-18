import {
  COHORT_SHADOW_DETECTORS,
  CreditHolderType,
  DETECTION_LINK_SPEND_DAYS,
  type CohortShadowDetector,
  type ShadowDetectionBurstPeers,
  type ShadowDetectionItem,
  type UserDetectionLinks,
} from '@bike4mind/common';
import type { UserLinkState } from '@bike4mind/database';
import { userService } from '@bike4mind/services';

/** Detections read per user; a cohort detection names at most a few dozen accounts. */
export const DETECTION_LINK_DETECTION_LIMIT = 20;
/** Accounts returned per user, so one sweeping detection cannot blow up the page. */
export const DETECTION_LINK_ACCOUNT_LIMIT = 100;

const DAY_MS = 24 * 60 * 60 * 1000;

export type DetectionLinkDeps = {
  listDetections: (
    userId: string,
    query: { detectors: readonly CohortShadowDetector[]; limit: number }
  ) => Promise<{ data: ShadowDetectionItem[]; truncated: boolean }>;
  /** The accounts a signupNetworkBurst detection names by IP and window (it stores only the signup that tripped it). */
  findBurstPeers: (detections: ShadowDetectionItem[]) => Promise<ShadowDetectionBurstPeers[]>;
  /** The other accounts whose email reaches the same inbox as this user's (UserRepository.findSameMailboxPeers). */
  findSameMailboxPeers: (userId: string) => Promise<{ ids: string[]; truncated: boolean }>;
  findLinkStates: (ids: string[]) => Promise<UserLinkState[]>;
  aiSpendSince: (ownerIds: string[], ownerType: CreditHolderType, since: Date) => Promise<Record<string, number>>;
  countActiveApiKeys: (userIds: string[]) => Promise<Record<string, number>>;
  now: () => Date;
};

const isCohortDetector = (detector: string): detector is CohortShadowDetector =>
  (COHORT_SHADOW_DETECTORS as readonly string[]).includes(detector);

/**
 * The other accounts that cohort shadow detections (account campaign, signup network burst, signup IP
 * linked to a blocked account) name together with this user, or whose email reaches the same inbox, with
 * their spend, balance and live API keys. An account that shares the mailbox carries no email, so the
 * shared address is never shown. Read-only: acting on them goes through the admin suspend path, one
 * account at a time.
 */
export async function findDetectionLinkedAccounts(
  userId: string,
  deps: DetectionLinkDeps
): Promise<UserDetectionLinks> {
  const listed = await deps.listDetections(userId, {
    detectors: COHORT_SHADOW_DETECTORS,
    limit: DETECTION_LINK_DETECTION_LIMIT,
  });
  const detections = listed.data.flatMap(item =>
    isCohortDetector(item.detector) ? [{ ...item, detector: item.detector }] : []
  );
  const [burstPeers, mailboxPeers] = await Promise.all([
    deps.findBurstPeers(detections),
    deps.findSameMailboxPeers(userId),
  ]);
  const namedIdsOf = (detection: ShadowDetectionItem): string[] => [
    ...new Set([
      ...detection.userIds,
      ...burstPeers.filter(peers => peers.detectionId === detection.id).flatMap(peers => peers.userIds),
    ]),
  ];

  const detectionIdsByAccount = new Map<string, string[]>();
  const accountCountByDetection = new Map<string, number>();
  for (const detection of detections) {
    const namedIds = namedIdsOf(detection);
    accountCountByDetection.set(detection.id, namedIds.length);
    for (const memberId of namedIds) {
      if (memberId === userId) continue;
      detectionIdsByAccount.set(memberId, [...(detectionIdsByAccount.get(memberId) ?? []), detection.id]);
    }
  }
  const peersTruncated = burstPeers.some(peers => peers.truncated);
  const sameMailbox = new Set(mailboxPeers.ids.filter(id => id !== userId));
  // Mailbox peers first: the strongest link should survive the account limit.
  const linkedIds = [...new Set([...sameMailbox, ...detectionIdsByAccount.keys()])];
  const shownIds = linkedIds.slice(0, DETECTION_LINK_ACCOUNT_LIMIT);

  const since = new Date(deps.now().getTime() - DETECTION_LINK_SPEND_DAYS * DAY_MS);
  const [states, spend, apiKeys] = await Promise.all([
    deps.findLinkStates(shownIds),
    deps.aiSpendSince(shownIds, CreditHolderType.User, since),
    deps.countActiveApiKeys(shownIds),
  ]);

  // A deleted account drops out: it no longer has anything to act on.
  const accounts = states
    .map(state => ({
      id: state.id,
      name: state.name,
      // A mailbox peer's address is an alias of this user's, so it is withheld even when a detection names it.
      email: detectionIdsByAccount.has(state.id) && !sameMailbox.has(state.id) ? state.email : null,
      signedUpAt: state.createdAt,
      blocked: userService.accountBlockReasons(state).length > 0,
      isBanned: state.isBanned,
      balance: state.currentCredits,
      spent: spend[state.id] ?? 0,
      activeApiKeys: apiKeys[state.id] ?? 0,
      detectionIds: detectionIdsByAccount.get(state.id) ?? [],
      sameMailbox: sameMailbox.has(state.id),
    }))
    .sort((a, b) => b.spent - a.spent || a.id.localeCompare(b.id));

  return {
    detections: detections.map(detection => ({
      id: detection.id,
      detector: detection.detector,
      summary: detection.summary,
      detectedAt: detection.detectedAt,
      verdict: detection.verdict,
      accountCount: accountCountByDetection.get(detection.id) ?? detection.userIds.length,
    })),
    accounts,
    truncated: listed.truncated || peersTruncated || mailboxPeers.truncated || linkedIds.length > shownIds.length,
  };
}
