import { isAutomationVerdict, type ShadowDetectionItem } from '@bike4mind/common';
import { SHARED_EGRESS_CORROBORATIONS, sharedEgressKindOf, type SharedEgressKind } from './sharedEgressAsns';

/**
 * Replays the v3 signup network burst policy (apps/client/server/auth/signupNetworkAlerts.ts) over
 * stored v2 detections, to compare precision before v3 data exists. Must mirror
 * evaluateSignupNetworkBursts there. v2 never computed siblingBlocked or siblingLockstep, so v3
 * recall here is a lower bound; blocked state is not recomputed now, since that would use hindsight.
 */

export const REPLAYED_SIGNUP_BURST_POLICY_VERSION = 2;

export type SignupBurstReplayInput = Pick<
  ShadowDetectionItem,
  'policyVersion' | 'signals' | 'network' | 'verdict' | 'verdicts'
>;

export type SignupBurstReplayReason =
  'asnBurst' | 'uncorroboratedCount' | 'notSharedEgress' | 'secondAxis' | 'droppedOnSharedEgress';

export interface SignupBurstReplayResult {
  v3Records: boolean;
  sharedEgress: SharedEgressKind | null;
  reason: SignupBurstReplayReason;
}

export function replaySignupBurstV3(
  detection: SignupBurstReplayInput,
  opts: { minUncorroboratedPerIp: number }
): SignupBurstReplayResult {
  const sharedEgress = sharedEgressKindOf(detection.network?.asn);
  const keys = new Set(detection.signals.map(signal => signal.key));
  const result = (v3Records: boolean, reason: SignupBurstReplayReason) => ({ v3Records, sharedEgress, reason });

  if (keys.has('asnSignups')) return result(true, 'asnBurst');
  const ip = detection.signals.find(signal => signal.key === 'ipSignups');
  // A null observed count was truncated at record time: unknown, but far over any threshold.
  if (ip && (ip.observed === null || ip.observed >= opts.minUncorroboratedPerIp)) {
    return result(true, 'uncorroboratedCount');
  }
  if (sharedEgress === null) return result(true, 'notSharedEgress');
  return SHARED_EGRESS_CORROBORATIONS.some(signal => keys.has(signal))
    ? result(true, 'secondAxis')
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
  opts: { minUncorroboratedPerIp: number }
): SignupBurstReplaySummary {
  const buckets: ReplayBucket[] = [...GRADED_VERDICTS, 'insufficient_evidence', 'automation', 'unreviewed'];
  const byVerdict = Object.fromEntries(
    buckets.map(bucket => [bucket, { v2: 0, v3: 0 }])
  ) as SignupBurstReplaySummary['byVerdict'];
  const droppedBySharedEgress: Record<SharedEgressKind, number> = { relay: 0, carrier: 0 };
  let replayed = 0;
  let skippedOtherPolicy = 0;

  for (const detection of detections) {
    if (detection.policyVersion !== REPLAYED_SIGNUP_BURST_POLICY_VERSION) {
      skippedOtherPolicy += 1;
      continue;
    }
    replayed += 1;
    const { v3Records, sharedEgress } = replaySignupBurstV3(detection, opts);
    const counts = byVerdict[bucketOf(detection)];
    counts.v2 += 1;
    if (v3Records) counts.v3 += 1;
    else if (sharedEgress) droppedBySharedEgress[sharedEgress] += 1;
  }

  return {
    replayed,
    skippedOtherPolicy,
    byVerdict,
    droppedBySharedEgress,
    precision: { v2: precisionOf(byVerdict, 'v2'), v3: precisionOf(byVerdict, 'v3') },
  };
}
