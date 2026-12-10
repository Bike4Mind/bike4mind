import { isAutomationVerdict, type ShadowDetectionItem } from '@bike4mind/common';
import { SHARED_EGRESS_CORROBORATIONS, sharedEgressKindOf, type SharedEgressKind } from './sharedEgressAsns';

/**
 * Replays the v3 signup network burst policy (apps/client/server/auth/signupNetworkAlerts.ts) over
 * stored v2 detections, to compare precision before v3 data exists. Must mirror
 * evaluateSignupNetworkBursts and asnThresholdFor there. What v2 stored differs from what v3 reads:
 * - v2 never computed siblingBlocked or siblingLockstep (blocked state is not recomputed now, since
 *   that would use hindsight), so v3 can record some detections this marks dropped.
 * - v2 skipped the corroboration read on a hosting-labelled network, so a relay detection there holds
 *   no second-axis signals at all: it is reported as `notReadOnSharedEgress`, not dropped.
 * - v2 kept a common sharedJa4 and a truncated deleted-signup scan, which v3 drops on shared egress,
 *   so v3 can drop some detections this marks secondAxis.
 */

export const REPLAYED_SIGNUP_BURST_POLICY_VERSION = 2;

export type SignupBurstReplayInput = Pick<
  ShadowDetectionItem,
  'policyVersion' | 'signals' | 'network' | 'verdict' | 'verdicts'
>;

export type SignupBurstReplayReason =
  | 'asnBurst'
  | 'uncorroboratedCount'
  | 'notSharedEgress'
  | 'secondAxis'
  | 'droppedOnSharedEgress'
  | 'notReadOnSharedEgress';

export interface SignupBurstReplayOptions {
  minUncorroboratedPerIp: number;
  /** signupNetworkAlertMaxPerAsn in effect; 0 is off. The only ASN threshold v3 applies on shared egress. */
  maxPerAsn: number;
}

export interface SignupBurstReplayResult {
  v3Records: boolean;
  sharedEgress: SharedEgressKind | null;
  reason: SignupBurstReplayReason;
}

export function replaySignupBurstV3(
  detection: SignupBurstReplayInput,
  opts: SignupBurstReplayOptions
): SignupBurstReplayResult {
  const sharedEgress = sharedEgressKindOf(detection.network?.asn);
  const keys = new Set(detection.signals.map(signal => signal.key));
  const result = (v3Records: boolean, reason: SignupBurstReplayReason) => ({ v3Records, sharedEgress, reason });

  const asn = detection.signals.find(signal => signal.key === 'asnSignups');
  if (asn) {
    if (sharedEgress === null) return result(true, 'asnBurst');
    // A null observed count was truncated at record time: far over any threshold.
    if (opts.maxPerAsn > 0 && (asn.observed === null || asn.observed > opts.maxPerAsn)) {
      return result(true, 'asnBurst');
    }
  }
  const ip = detection.signals.find(signal => signal.key === 'ipSignups');
  // A null observed count was truncated at record time: unknown, but far over any threshold.
  if (ip && (ip.observed === null || ip.observed >= opts.minUncorroboratedPerIp)) {
    return result(true, 'uncorroboratedCount');
  }
  // An ASN-only detection has no IP burst left to replay once v3 skips its ASN threshold.
  if (!ip) return result(false, 'droppedOnSharedEgress');
  if (sharedEgress === null) return result(true, 'notSharedEgress');
  if (SHARED_EGRESS_CORROBORATIONS.some(signal => keys.has(signal))) return result(true, 'secondAxis');
  return detection.network?.hosting === true
    ? result(false, 'notReadOnSharedEgress')
    : result(false, 'droppedOnSharedEgress');
}

/** Human grades that count toward precision; insufficient_evidence and automation grades do not. */
const GRADED_VERDICTS = ['confirmed_abuse', 'legitimate_human', 'legitimate_automation'] as const;
type GradedVerdict = (typeof GRADED_VERDICTS)[number];
type ReplayBucket = GradedVerdict | 'insufficient_evidence' | 'automation' | 'unreviewed';

export interface SignupBurstReplaySummary {
  replayed: number;
  /** Detections skipped because they were recorded under another policy version. */
  skippedOtherPolicy: number;
  byVerdict: Record<ReplayBucket, { v2: number; v3: number }>;
  droppedBySharedEgress: Record<SharedEgressKind, number>;
  /** v2 never read corroboration for these (hosting-labelled relay), so v3's outcome is unknown; counted as not recorded. */
  notReadBySharedEgress: Record<SharedEgressKind, number>;
  /** confirmed_abuse / graded; null when nothing graded remains. */
  precision: { v2: number | null; v3: number | null };
}

function bucketOf(detection: SignupBurstReplayInput): ReplayBucket {
  if (detection.verdict === null) return 'unreviewed';
  if (isAutomationVerdict(detection)) return 'automation';
  return detection.verdict;
}

function precisionOf(byVerdict: SignupBurstReplaySummary['byVerdict'], policy: 'v2' | 'v3'): number | null {
  const graded = GRADED_VERDICTS.reduce((sum, verdict) => sum + byVerdict[verdict][policy], 0);
  return graded === 0 ? null : byVerdict.confirmed_abuse[policy] / graded;
}

export function summarizeSignupBurstReplay(
  detections: readonly SignupBurstReplayInput[],
  opts: SignupBurstReplayOptions
): SignupBurstReplaySummary {
  const buckets: ReplayBucket[] = [...GRADED_VERDICTS, 'insufficient_evidence', 'automation', 'unreviewed'];
  const byVerdict = Object.fromEntries(
    buckets.map(bucket => [bucket, { v2: 0, v3: 0 }])
  ) as SignupBurstReplaySummary['byVerdict'];
  const droppedBySharedEgress: Record<SharedEgressKind, number> = { relay: 0, carrier: 0 };
  const notReadBySharedEgress: Record<SharedEgressKind, number> = { relay: 0, carrier: 0 };
  let replayed = 0;
  let skippedOtherPolicy = 0;

  for (const detection of detections) {
    if (detection.policyVersion !== REPLAYED_SIGNUP_BURST_POLICY_VERSION) {
      skippedOtherPolicy += 1;
      continue;
    }
    replayed += 1;
    const { v3Records, sharedEgress, reason } = replaySignupBurstV3(detection, opts);
    const counts = byVerdict[bucketOf(detection)];
    counts.v2 += 1;
    if (v3Records) counts.v3 += 1;
    else if (sharedEgress && reason === 'notReadOnSharedEgress') notReadBySharedEgress[sharedEgress] += 1;
    else if (sharedEgress) droppedBySharedEgress[sharedEgress] += 1;
  }

  return {
    replayed,
    skippedOtherPolicy,
    byVerdict,
    droppedBySharedEgress,
    notReadBySharedEgress,
    precision: { v2: precisionOf(byVerdict, 'v2'), v3: precisionOf(byVerdict, 'v3') },
  };
}
