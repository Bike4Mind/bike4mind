import type { DetectionCaseConclusion } from './schemas/detectionCaseBrief';
import type { ShadowDetectionAccountPaid, ShadowDetectionItem } from './schemas/shadowDetection';

/**
 * How urgent a shadow detection is to review. Shared by the Detections page's "Most urgent" order
 * (apps/client/app/components/admin/ShadowDetectionsTab.tsx) and the daily Slack digest
 * (packages/server-utils/src/security/detectionCaseBrief/clearCaseDigest.ts), so both rank a detection alike.
 */

/** The signal of a fastKeyFarming detection that counts its kinds of link to other accounts. */
export const FAST_KEY_LINK_SIGNAL_KEY = 'accountLinkKinds';

export type AccountPaidByUserId = ReadonlyMap<string, ShadowDetectionAccountPaid>;

/**
 * `paid` when every account has paid, `flagged` when they have but a payment was flagged as risky, and null
 * when one has not paid or it is not known whether one paid or was flagged.
 */
export function paidStandingOf(userIds: readonly string[], paid: AccountPaidByUserId): 'paid' | 'flagged' | null {
  const accounts = userIds.map(userId => paid.get(userId));
  if (accounts.length === 0 || !accounts.every(account => account?.hasPaid)) return null;
  if (accounts.some(account => account?.paymentFlagged)) return 'flagged';
  return accounts.every(account => account?.paymentFlagged === false) ? 'paid' : null;
}

type RankedDetection = Pick<ShadowDetectionItem, 'detector' | 'verdict' | 'userIds'> & {
  signals: readonly Pick<ShadowDetectionItem['signals'][number], 'key' | 'observed'>[];
};

/**
 * An unreviewed fast-key detection whose accounts have all paid, with no flagged payment and no link to
 * other accounts. A paying developer uses an API key the same way, so it ranks as likely legitimate.
 */
export function isPaidFastKeyDetection(detection: RankedDetection, paid: AccountPaidByUserId): boolean {
  if (detection.detector !== 'fastKeyFarming' || detection.verdict) return false;
  const linked = detection.signals.some(({ key, observed }) => key === FAST_KEY_LINK_SIGNAL_KEY && (observed ?? 0) > 0);
  return !linked && paidStandingOf(detection.userIds, paid) === 'paid';
}

const REVIEWED_URGENCY = 6;
const NO_BRIEF_URGENCY = 4;
/** The rank while spending; otherwise one is added. "Likely legitimate" comes after a detection with no brief. */
const CONCLUSION_URGENCY: Record<DetectionCaseConclusion, number> = {
  likely_abuse: 0,
  needs_review: 2,
  likely_legitimate: 5,
};

/** Lower is more urgent. Spending puts an open question ahead of others with the same conclusion. */
export function detectionUrgency(
  detection: RankedDetection,
  facts: { conclusion: DetectionCaseConclusion | undefined; spending: boolean; paid: AccountPaidByUserId }
): number {
  if (detection.verdict) return REVIEWED_URGENCY;
  if (isPaidFastKeyDetection(detection, facts.paid)) return CONCLUSION_URGENCY.likely_legitimate;
  if (!facts.conclusion) return NO_BRIEF_URGENCY;
  const urgency = CONCLUSION_URGENCY[facts.conclusion];
  return facts.conclusion === 'likely_legitimate' || facts.spending ? urgency : urgency + 1;
}
