/**
 * Builds the only thing an advisory abuse assessment sends to a provider: an allowlisted,
 * pseudonymous summary of a shadow detection (contract in b4m-core/common/src/schemas/abuseAssessment.ts).
 *
 * Every field is copied by name from a typed source and the result is parsed with a strict schema,
 * so identity (IP, ASN, country, email, user id), free text (the detection summary, signal labels,
 * failure messages) and anything added upstream later can never ride along.
 */

import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  ACCOUNT_CAMPAIGN_AXIS_OF,
  ABUSE_ASSESSMENT_EVIDENCE_VERSION,
  ABUSE_ASSESSMENT_MAX_ACCOUNTS,
  ABUSE_ASSESSMENT_MAX_SIGNALS,
  ABUSE_ASSESSMENT_MAX_SUMMARY_CHARS,
  ABUSE_ASSESSMENT_POLICY_VERSION,
  RISK_EVIDENCE_MISSING_REASONS,
  RISK_EVIDENCE_VERSION,
  abuseAssessmentFeatureSummarySchema,
  abuseAssessmentAccountSchema,
  abuseAssessmentAccountProfileSchema,
  riskEvidenceFactValueSchemas,
  type AbuseAssessmentAccount,
  type AbuseAssessmentAccountProfile,
  type AbuseAssessmentAccountEvidence,
  type AbuseAssessmentCampaignFacts,
  type AbuseAssessmentFeatureSummary,
  type AbuseAssessmentGroupEvidence,
  type AbuseAssessmentRequestActivity,
  abuseAssessmentRequestActivitySchema,
  completionSequenceEvidenceSchema,
  completionSynchronyEvidenceSchema,
  type DecisionModelId,
  type RiskEvidenceFacts,
  type RiskEvidenceSummary,
  type ShadowDetectionItem,
} from '@bike4mind/common';
import { matchedSetupGroup } from '../campaignFacts/matchedSetupGroup';

const providerSummarySchema = abuseAssessmentFeatureSummarySchema.extend({
  evidenceVersion: z.literal(ABUSE_ASSESSMENT_EVIDENCE_VERSION),
  accounts: z
    .array(abuseAssessmentAccountSchema.extend({ profile: abuseAssessmentAccountProfileSchema.nullable() }))
    .max(ABUSE_ASSESSMENT_MAX_ACCOUNTS),
});

export type AssessedAccountSource = {
  id: string;
  createdAt: Date | null;
  summary: RiskEvidenceSummary | null;
  requests?: AbuseAssessmentRequestActivity;
  /** From accountProfile.ts; null when the account could not be read. */
  profile?: AbuseAssessmentAccountProfile | null;
};

const HOUR_MS = 60 * 60 * 1000;
const SIGNAL_KEY = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

const hoursBetween = (from: Date, to: Date) => Math.round((to.getTime() - from.getTime()) / HOUR_MS);
const finiteOrNull = (value: number | null) => (value !== null && Number.isFinite(value) ? value : null);

type ProjectedFact<T> =
  | { status: 'observed'; value: T; sampleCount: number; truncated: boolean }
  | { status: 'missing'; reason: (typeof RISK_EVIDENCE_MISSING_REASONS)[number] }
  | { status: 'failed' };

// Re-parsing the value through its schema drops any key the schema does not name.
function projectFact<T>(valueSchema: { parse(value: unknown): T }, fact: ProjectedFact<T>): ProjectedFact<T> {
  switch (fact.status) {
    case 'observed':
      return {
        status: 'observed',
        value: valueSchema.parse(fact.value),
        sampleCount: fact.sampleCount,
        truncated: fact.truncated,
      };
    case 'missing':
      return { status: 'missing', reason: fact.reason };
    case 'failed':
      return { status: 'failed' };
  }
}

const v = riskEvidenceFactValueSchemas;

const projectEvidence = (facts: RiskEvidenceFacts): AbuseAssessmentAccountEvidence => ({
  signupNetwork: projectFact(v.signupNetwork, facts.signupNetwork),
  edgeFingerprint: projectFact(v.edgeFingerprint, facts.edgeFingerprint),
  wafSignals: projectFact(v.wafSignals, facts.wafSignals),
  authActivity: projectFact(v.authActivity, facts.authActivity),
  apiKeys: projectFact(v.apiKeys, facts.apiKeys),
  usage: projectFact(v.usage, facts.usage),
  concurrency: projectFact(v.concurrency, facts.concurrency),
  sensitiveActions: projectFact(v.sensitiveActions, facts.sensitiveActions),
});

// Ages are measured against the detection, not the clock, so a re-run with the same evidence
// produces the same summary (and the same cache key).
const projectAccount = (
  source: AssessedAccountSource | undefined,
  ref: string,
  detectedAt: Date
): AbuseAssessmentAccount => {
  const summary = source?.summary?.version === RISK_EVIDENCE_VERSION ? source.summary : null;
  return {
    ref,
    accountAgeHours: source?.createdAt ? Math.max(0, hoursBetween(source.createdAt, detectedAt)) : null,
    evidenceAgeHours: summary ? hoursBetween(detectedAt, summary.computedAt) : null,
    evidence: summary ? projectEvidence(summary.facts) : null,
    ...(source?.requests ? { requests: abuseAssessmentRequestActivitySchema.parse(source.requests) } : {}),
    profile: source?.profile ?? null,
  };
};

function projectCompletionSynchrony(detection: ShadowDetectionItem, kept: AbuseAssessmentAccount[]) {
  if (detection.detector !== 'completionSynchrony') return undefined;
  const parsed = completionSynchronyEvidenceSchema.safeParse(detection.completionSynchrony);
  if (!parsed.success)
    return { status: 'incomplete' as const, reviewOnly: true as const, reason: 'source_missing' as const };
  if (kept.length !== detection.userIds.length || kept.length < 3)
    return { status: 'incomplete' as const, reviewOnly: true as const, reason: 'members_omitted' as const };
  const value = parsed.data;
  return {
    status: 'observed' as const,
    reviewOnly: true as const,
    memberRefs: kept.map(account => account.ref),
    source: value.source,
    windowHours: value.windowHours,
    eventsScanned: value.eventsScanned,
    legacyRows: value.legacyRows,
    scanTruncated: value.scanTruncated,
    bursts: value.bursts,
    synchronizedModelSwitches: value.synchronizedModelSwitches,
    distinctRequestedModels: value.distinctRequestedModels,
    maxStartSkewMilliseconds: value.maxStartSkewMilliseconds,
    completedRequests: value.completedRequests,
    dailyCapRejectedRequests: value.dailyCapRejectedRequests,
    otherRejectedRequests: value.otherRejectedRequests,
    interruptedOrUnknownRequests: value.interruptedOrUnknownRequests,
    ...(value.creditExposure
      ? {
          creditExposure: {
            scope: value.creditExposure.scope,
            creditsCharged: value.creditExposure.creditsCharged,
            grantFundedCredits: value.creditExposure.grantFundedCredits,
            unknownFundingCredits: value.creditExposure.unknownFundingCredits,
            scanTruncated: value.creditExposure.scanTruncated,
          },
        }
      : {}),
  };
}

function projectCompletionSequence(detection: ShadowDetectionItem, kept: AbuseAssessmentAccount[]) {
  if (detection.detector !== 'completionSequence') return undefined;
  const source = completionSequenceEvidenceSchema.safeParse(detection.completionSequence);
  if (!source.success)
    return { status: 'incomplete' as const, reviewOnly: true as const, reason: 'source_missing' as const };
  if (kept.length !== detection.userIds.length || kept.length < 3)
    return {
      status: 'incomplete' as const,
      reviewOnly: true as const,
      reason: 'members_omitted' as const,
    };
  const sequence = source.data;
  return {
    status: 'observed' as const,
    reviewOnly: true as const,
    memberRefs: kept.map(account => account.ref),
    source: sequence.source,
    windowHours: sequence.windowHours,
    eventsScanned: sequence.eventsScanned,
    scanTruncated: sequence.scanTruncated,
    rounds: sequence.rounds,
    minRequestsPerRound: sequence.minRequestsPerRound,
    maxRequestsPerRound: sequence.maxRequestsPerRound,
    maxRoundSpanSeconds: sequence.maxRoundSpanSeconds,
    minGapSeconds: sequence.minGapSeconds,
    maxGapSeconds: sequence.maxGapSeconds,
  };
}

export const accountRef = (index: number) => `acct_${index + 1}`;

/**
 * The detection with its accounts in the order the summary numbers them. A campaign record is
 * rewritten every sweep with its members ranked by link count, which shifts as the scan window
 * slides; ranking direct members first, then by signup time, keeps the same accounts on the same refs
 * (and inside ABUSE_ASSESSMENT_MAX_ACCOUNTS) while the membership holds.
 */
export function inSummaryOrder(detection: ShadowDetectionItem): ShadowDetectionItem {
  const members = detection.group?.members;
  if (!members) return detection;
  const byId = new Map(members.map(member => [member.userId, member]));
  const rank = (userId: string) => {
    const member = byId.get(userId);
    if (!member) return { tier: 2, signedUpAt: Number.POSITIVE_INFINITY };
    return { tier: member.membership === 'direct' ? 0 : 1, signedUpAt: member.signedUpAt.getTime() };
  };
  const userIds = [...detection.userIds].sort((left, right) => {
    const a = rank(left);
    const b = rank(right);
    return a.tier - b.tier || a.signedUpAt - b.signedUpAt || left.localeCompare(right);
  });
  return { ...detection, userIds };
}

function projectCampaign(detection: ShadowDetectionItem, kept: AbuseAssessmentAccount[]) {
  if (detection.detector !== 'accountCampaign' || !detection.group) return undefined;
  const group = detection.group;
  const order = new Map(detection.userIds.slice(0, kept.length).map((id, index) => [id, index]));
  const refs = new Map([...order].map(([id, index]) => [id, accountRef(index)]));
  // In ref order, not the stored order, which follows link counts (see inSummaryOrder).
  const byRef = (ids: string[]) =>
    [...new Set(ids)].filter(id => order.has(id)).sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
  const memberRefs = (ids: string[]) => byRef(ids).flatMap(id => refs.get(id) ?? []);
  const evidence = group.evidence
    .map(entry => ({
      relationship: entry.relationship,
      axis: ACCOUNT_CAMPAIGN_AXIS_OF[entry.relationship],
      population: entry.population,
      // The lifecycle entry lists everyone with any match; only accounts that all matched each other count.
      memberRefs: memberRefs(
        entry.relationship === 'lifecycle' ? matchedSetupGroup(group.links, new Set(order.keys())) : entry.userIds
      ),
    }))
    .filter(entry => entry.memberRefs.length >= 2);
  return {
    members: byRef(group.members.map(member => member.userId)).flatMap(userId => {
      const member = group.members.find(entry => entry.userId === userId);
      const ref = refs.get(userId);
      return member && ref ? [{ ref, membership: member.membership }] : [];
    }),
    evidence: evidence.slice(0, ABUSE_ASSESSMENT_MAX_SIGNALS),
    ignored: group.ignored.slice(0, ABUSE_ASSESSMENT_MAX_SIGNALS).map(entry => ({
      relationship: entry.relationship,
      reason: entry.reason,
      population: entry.population,
      memberCount: entry.memberCount,
    })),
    truncated:
      group.truncated ||
      group.members.length > refs.size ||
      evidence.length > ABUSE_ASSESSMENT_MAX_SIGNALS ||
      group.ignored.length > ABUSE_ASSESSMENT_MAX_SIGNALS,
  };
}

/**
 * The summary for one detection. Accounts keep the detection's order and are referenced as
 * acct_1..N; past the account cap or the size cap, trailing accounts are dropped and counted.
 */
export function buildFeatureSummary({
  detection,
  accounts,
  group,
  campaignFacts = null,
}: {
  detection: ShadowDetectionItem;
  accounts: readonly AssessedAccountSource[];
  group: AbuseAssessmentGroupEvidence | null;
  /** Over every account on the detection, the ones past the cap included; null when unreadable. */
  campaignFacts?: AbuseAssessmentCampaignFacts | null;
}): AbuseAssessmentFeatureSummary {
  const byId = new Map(accounts.map(account => [account.id, account]));
  const included = detection.userIds.slice(0, ABUSE_ASSESSMENT_MAX_ACCOUNTS);
  const projected = included.map((userId, index) =>
    projectAccount(byId.get(userId), accountRef(index), detection.detectedAt)
  );

  const build = (kept: AbuseAssessmentAccount[]): AbuseAssessmentFeatureSummary =>
    providerSummarySchema.parse({
      evidenceVersion: ABUSE_ASSESSMENT_EVIDENCE_VERSION,
      detection: {
        detector: detection.detector,
        detectorPolicyVersion: detection.policyVersion,
        windowMinutes: finiteOrNull(detection.windowMinutes),
        hostingNetwork: detection.network?.hosting ?? null,
        campaign: projectCampaign(detection, kept),
        signals: detection.signals
          .filter(signal => SIGNAL_KEY.test(signal.key))
          .slice(0, ABUSE_ASSESSMENT_MAX_SIGNALS)
          .map(signal => ({
            key: signal.key,
            observed: finiteOrNull(signal.observed),
            threshold: finiteOrNull(signal.threshold),
          })),
      },
      accounts: kept,
      campaignFacts,
      completionSequence: projectCompletionSequence(detection, kept),
      completionSynchrony: projectCompletionSynchrony(detection, kept),
      accountsOmitted: detection.userIds.length - kept.length,
      group: group
        ? { ...group, memberRefs: group.memberRefs.filter(ref => kept.some(account => account.ref === ref)) }
        : null,
    });

  let kept = projected;
  let summary = build(kept);
  while (kept.length > 0 && JSON.stringify(summary).length > ABUSE_ASSESSMENT_MAX_SUMMARY_CHARS) {
    kept = kept.slice(0, -1);
    summary = build(kept);
  }
  return summary;
}

// Counts are compared in power-of-two bands, so one more login or a cent of spend does not count as
// new evidence; a doubling does.
const band = (value: number) => {
  if (!Number.isFinite(value)) return value;
  const magnitude = Math.abs(value);
  if (magnitude <= 4) return Math.round(value);
  return Math.sign(value) * 2 ** Math.ceil(Math.log2(magnitude));
};

// Measured from the detection to whenever an account's evidence was last recomputed, which any
// sign-in moves: the facts it dates are hashed, the age itself is not.
const UNHASHED_KEYS: ReadonlySet<string> = new Set(['evidenceAgeHours']);

const coarsen = (value: unknown): unknown => {
  if (typeof value === 'number') return band(value);
  if (Array.isArray(value)) return value.map(coarsen);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !UNHASHED_KEYS.has(key))
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, nested]) => [key, coarsen(nested)])
    );
  }
  return value;
};

/**
 * Stable hash of the summary at the resolution that counts as a meaningful change, plus the
 * detection's full account set: an account past the summary's cap changes no summarized fact, but a
 * changed set is still new evidence.
 */
export const evidenceHash = (summary: AbuseAssessmentFeatureSummary, accountIds: readonly string[]): string =>
  createHash('sha256')
    .update(JSON.stringify({ summary: coarsen(summary), accounts: [...new Set(accountIds)].sort() }))
    .digest('hex');

export const assessmentCacheKey = (detectionId: string, hash: string, model: DecisionModelId): string =>
  createHash('sha256').update(`${detectionId}|${hash}|${ABUSE_ASSESSMENT_POLICY_VERSION}|${model}`).digest('hex');

/** Stable 0-99 bucket per detection, so a rollout percentage selects the same detections every run. */
export const rolloutBucket = (detectionId: string): number =>
  createHash('sha256').update(detectionId).digest().readUInt32BE(0) % 100;
