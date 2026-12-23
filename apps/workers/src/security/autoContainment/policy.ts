import { createHash } from 'node:crypto';
import {
  ADMIN_ACTION_REASON_MAX_LENGTH,
  effectiveTierMode,
  INTERVENTION_POLICY_VERSION,
  isConfirmedBySuspension,
  isReviewOnlyCompletionDetector,
  type AbuseAssessmentItem,
  type AutoContainmentConfig,
  type AutoContainmentMode,
  type GraduatedInterventionTier,
  type InterventionDecider,
  type InterventionScope,
  type InterventionTier,
  type LinkRule,
  type LinkRuleFacts,
  type ShadowDetectionItem,
} from '@bike4mind/common';
import { decideLinkRules, type LinkRuleDecision, type LinkRuleTier } from './linkRules';

/**
 * Whether automated containment acts on one assessed detection. Pure, so the thresholds are tested
 * without a database; the executor (executor.ts) does the rest.
 */

export const AUTO_CONTAINMENT_SKIP_REASONS = [
  'mode_off',
  'review_only_detector',
  'not_abuse',
  'below_confidence',
  /** The detector's policy maps the detection to something other than containment (restrict, blockIp). */
  'not_a_containment_detection',
  /** An admin already judged the detection: their verdict wins, unless a suspension recorded it and accounts remain. */
  'already_reviewed',
  'no_accounts',
  'too_many_accounts',
] as const;
export type AutoContainmentSkipReason = (typeof AUTO_CONTAINMENT_SKIP_REASONS)[number];

export type ContainmentDecision =
  | { kind: 'contain'; mode: Exclude<AutoContainmentMode, 'off'>; userIds: string[]; reason: string }
  | { kind: 'skip'; why: AutoContainmentSkipReason };

const CONTAINMENT_ACTIONS: ReadonlySet<ShadowDetectionItem['wouldAction']> = new Set(['contain', 'suspend']);

/**
 * Whom Contain is decided for, and in which mode; null when the verdict closes the detection. A
 * confirmation recorded by one account's suspension says nothing about the other members, so those
 * still active are decided too, but always in shadow: suspending them stays an admin's click.
 */
function containmentScope(
  detection: Pick<ShadowDetectionItem, 'userIds' | 'verdict' | 'verdicts'>,
  stillActiveUserIds: readonly string[],
  mode: Exclude<AutoContainmentMode, 'off'>
): { userIds: string[]; mode: Exclude<AutoContainmentMode, 'off'> } | null {
  if (detection.verdict === null) return { userIds: [...new Set(detection.userIds)], mode };
  if (!isConfirmedBySuspension(detection) || stillActiveUserIds.length === 0) return null;
  return { userIds: [...new Set(stillActiveUserIds)], mode: 'shadow' };
}

export function decideContainment(input: {
  assessment: Pick<AbuseAssessmentItem, 'id' | 'result' | 'confidence' | 'model' | 'featureSummary'>;
  detection: Pick<
    ShadowDetectionItem,
    'id' | 'detector' | 'wouldAction' | 'userIds' | 'verdict' | 'verdicts' | 'summary'
  >;
  config: Pick<AutoContainmentConfig, 'mode' | 'minConfidence' | 'maxAccountsPerDetection'>;
  /** Direct members still active and not marked "Keep active"; read only for a detection a suspension confirmed. */
  stillActiveUserIds?: readonly string[];
}): ContainmentDecision {
  const { assessment, detection, config } = input;
  if (config.mode === 'off') return { kind: 'skip', why: 'mode_off' };
  if (isReviewOnlyCompletionDetector(detection.detector)) return { kind: 'skip', why: 'review_only_detector' };
  if (assessment.result !== 'abuse') return { kind: 'skip', why: 'not_abuse' };
  if ((assessment.confidence ?? 0) < config.minConfidence) return { kind: 'skip', why: 'below_confidence' };
  if (!CONTAINMENT_ACTIONS.has(detection.wouldAction)) return { kind: 'skip', why: 'not_a_containment_detection' };
  const scope = containmentScope(detection, input.stillActiveUserIds ?? [], config.mode);
  if (!scope) return { kind: 'skip', why: 'already_reviewed' };
  const { userIds, mode } = scope;
  if (userIds.length === 0) return { kind: 'skip', why: 'no_accounts' };
  if (userIds.length > config.maxAccountsPerDetection) return { kind: 'skip', why: 'too_many_accounts' };
  return { kind: 'contain', mode, userIds, reason: containmentReason(input.assessment, input.detection) };
}

const truncateReason = (text: string): string =>
  text.length <= ADMIN_ACTION_REASON_MAX_LENGTH ? text : `${text.slice(0, ADMIN_ACTION_REASON_MAX_LENGTH - 3)}...`;

const formatSignal = ({ key, value }: { key: string; value: number | boolean | null }) =>
  `${key}=${value === null ? 'unknown' : String(value)}`;

/**
 * The audit reason: which judgment, on which detection, from which evidence. Kept to the admin
 * reason limit, so the most important part (the judgment and the detection) comes first.
 */
export function containmentReason(
  assessment: Pick<AbuseAssessmentItem, 'id' | 'confidence' | 'model' | 'featureSummary'>,
  detection: Pick<ShadowDetectionItem, 'id' | 'detector' | 'summary'>,
  label = 'Automated containment'
): string {
  const group = assessment.featureSummary.group;
  const signals =
    group && group.signals.length > 0 ? `; linked-account evidence: ${group.signals.map(formatSignal).join(', ')}` : '';
  const text =
    `${label}: abuse assessment ${assessment.id} (${assessment.model}, confidence ` +
    `${(assessment.confidence ?? 0).toFixed(2)}) on ${detection.detector} detection ${detection.id}: ` +
    `${detection.summary}${signals}`;
  return truncateReason(text);
}

export const INTERVENTION_SKIP_REASONS = [
  ...AUTO_CONTAINMENT_SKIP_REASONS,
  'tier_off',
  /** The detection's wouldAction maps to no tier (blockIp, releaseHold, none). */
  'not_an_intervention_detection',
  /** No usable judgment (provider failure or no confidence): never read as clean, never releases. */
  'evidence_unavailable',
  'stale_evidence',
  /** Every account fell outside the tier's rolloutPercent. */
  'not_in_rollout',
] as const;
export type InterventionSkipReason = (typeof INTERVENTION_SKIP_REASONS)[number];

export type InterventionDecision =
  | {
      kind: 'act';
      tier: InterventionTier;
      mode: Exclude<AutoContainmentMode, 'off'>;
      userIds: string[];
      reason: string;
      scope: InterventionScope;
      /** null for Contain, which never lapses. */
      expiresAt: Date | null;
      policyVersion: number;
      decidedBy: InterventionDecider;
      /** The link rules that fired for the detection's accounts; empty when none did or they are off. */
      linkRules: LinkRule[];
    }
  | { kind: 'skip'; why: InterventionSkipReason; tier: InterventionTier | null };

/** The versioned table; changing it means bumping INTERVENTION_POLICY_VERSION. */
const TIER_BY_ACTION: Partial<Record<ShadowDetectionItem['wouldAction'], InterventionTier>> = {
  contain: 'contain',
  suspend: 'contain',
  restrict: 'review',
  confirmHold: 'holdGrant',
  limit: 'limit',
  verify: 'verify',
};

/**
 * An abuse judgment on a contain detection that falls short of Contain's minConfidence is offered to
 * this tier, which applies its own mode, minConfidence and rollout. Part of the versioned table.
 */
export const CONTAIN_FALLBACK_TIER: GraduatedInterventionTier = 'limit';

const SCOPE_BY_TIER: Record<InterventionTier, InterventionScope> = {
  contain: 'account',
  limit: 'ai_spend',
  verify: 'ai_spend',
  review: 'ai_spend',
  holdGrant: 'signup_grant',
};

const HOUR_MS = 60 * 60 * 1000;
const MAX_EVIDENCE_AGE_MS = 24 * HOUR_MS;
/** Tolerated clock skew for an assessment stamped slightly ahead of this host. */
const FUTURE_SKEW_MS = 5 * 60 * 1000;

/** Stable 0-99 bucket per account, so a tier's rollout never flips an account in and out between runs. */
export const rolloutBucket = (userId: string): number =>
  createHash('sha256').update(userId).digest().readUInt32BE(0) % 100;

/**
 * Model skips a link rule may override: the model abstained or was unusable, or the detection's own mapped
 * tier is off (decideByLinkRule applies the rule tier's mode gate). Never an admin gate, and never a positive
 * legitimate_automation judgment, whose skip decideIntervention keeps whatever its reason.
 */
const LINK_RULE_OVERRIDABLE: ReadonlySet<InterventionSkipReason> = new Set([
  'tier_off',
  'evidence_unavailable',
  'stale_evidence',
  'not_abuse',
  'below_confidence',
]);

type InterventionInput = {
  assessment: Pick<AbuseAssessmentItem, 'id' | 'result' | 'confidence' | 'model' | 'featureSummary' | 'assessedAt'>;
  detection: Pick<
    ShadowDetectionItem,
    'id' | 'detector' | 'wouldAction' | 'userIds' | 'verdict' | 'verdicts' | 'summary'
  >;
  config: AutoContainmentConfig;
  /** See decideContainment; graduated tiers and link rules never act on a graded detection. */
  stillActiveUserIds?: readonly string[];
  now: Date;
  /** Whether any verification flow (card or phone) can clear a verify hold; without one, verify becomes review. */
  verificationAvailable: boolean;
  /** Per-account link-rule facts; null or absent when not loaded (rules off, or nothing to load). */
  linkFacts?: LinkRuleFacts[] | null;
};

const LINK_RULE_TIERS: readonly LinkRuleTier[] = ['limit', 'holdGrant'];

/**
 * The gates a link rule's tier must pass that do not read the model's judgment; null when it passes. The one
 * predicate both linkRulesCanAct (whether to load facts) and decideByLinkRule (whether to act) apply.
 */
function linkRuleGate(
  detection: Pick<ShadowDetectionItem, 'detector' | 'userIds' | 'verdict'>,
  config: AutoContainmentConfig,
  tier: LinkRuleTier
): InterventionSkipReason | null {
  if (config.mode === 'off') return 'mode_off';
  if (effectiveTierMode(config, tier) === 'off') return 'tier_off';
  if (isReviewOnlyCompletionDetector(detection.detector)) return 'review_only_detector';
  if (detection.verdict !== null) return 'already_reviewed';
  const named = new Set(detection.userIds).size;
  if (named === 0) return 'no_accounts';
  if (named > config.maxAccountsPerDetection) return 'too_many_accounts';
  return null;
}

/** Whether link rules could decide anything for this detection, so callers can skip loading their facts. */
export function linkRulesCanAct(
  detection: Pick<ShadowDetectionItem, 'detector' | 'wouldAction' | 'userIds' | 'verdict'>,
  config: AutoContainmentConfig
): boolean {
  if (!config.linkRules.enabled || !TIER_BY_ACTION[detection.wouldAction]) return false;
  return LINK_RULE_TIERS.some(tier => linkRuleGate(detection, config, tier) === null);
}

/**
 * Whether a model decision leaves the link rules room to decide, so callers load facts only then: the model
 * skipped for an overridable reason, without a legitimate_automation judgment, and a rule tier could act.
 */
export function linkRulesMayOverride(
  input: Pick<InterventionInput, 'assessment' | 'detection' | 'config'>,
  decided: InterventionDecision
): boolean {
  if (decided.kind !== 'skip' || !LINK_RULE_OVERRIDABLE.has(decided.why)) return false;
  // A positive legitimate judgment is the more specific signal for the same cluster, so rules defer to it.
  if (input.assessment.result === 'legitimate_automation') return false;
  return linkRulesCanAct(input.detection, input.config);
}

/**
 * Which tier, if any, acts on one assessed detection. Contain keeps decideContainment's rules
 * unchanged; graduated tiers also refuse unusable or stale evidence and honor the tier's rollout.
 * When the model abstains or the mapped tier is off, a firing link rule (linkRules.ts) may decide
 * Limit or Hold signup grant under the same non-model gates; a link rule never decides Contain, never
 * overrides a legitimate_automation judgment, and when it cannot act the model's skip stands.
 */
export function decideIntervention(input: InterventionInput): InterventionDecision {
  const decided = decideByModel(input);
  if (!input.linkFacts || !linkRulesMayOverride(input, decided)) return decided;
  const linkRules = decideLinkRules(input.linkFacts);
  if (!linkRules) return decided;
  // A rule that cannot act leaves the model's own skip, so skip reasons keep reporting its judgment.
  const ruled = decideByLinkRule(input, linkRules);
  return ruled.kind === 'act' ? ruled : decided;
}

function decideByModel(input: InterventionInput): InterventionDecision {
  const { detection } = input;
  const mapped = TIER_BY_ACTION[detection.wouldAction];
  if (!mapped) return { kind: 'skip', why: 'not_an_intervention_detection', tier: null };

  if (mapped === 'contain') {
    const decided = decideContainment(input);
    if (decided.kind === 'skip') {
      const fallback = decided.why === 'below_confidence' ? decideGraduated(input, CONTAIN_FALLBACK_TIER) : null;
      return fallback?.kind === 'act' ? fallback : { ...decided, tier: 'contain' };
    }
    return {
      kind: 'act',
      tier: 'contain',
      mode: decided.mode,
      userIds: decided.userIds,
      reason: decided.reason,
      scope: SCOPE_BY_TIER.contain,
      expiresAt: null,
      policyVersion: INTERVENTION_POLICY_VERSION,
      decidedBy: 'model',
      linkRules: [],
    };
  }

  return decideGraduated(input, mapped);
}

/** The rule's tier under every gate that does not read the model's judgment. */
function decideByLinkRule(input: InterventionInput, rule: LinkRuleDecision): InterventionDecision {
  const { detection, config, now } = input;
  const tier = rule.tier;
  const skip = (why: InterventionSkipReason): InterventionDecision => ({ kind: 'skip', why, tier });
  const gated = linkRuleGate(detection, config, tier);
  if (gated) return skip(gated);
  const tierConfig = config.tiers[tier];
  const mode = effectiveTierMode(config, tier);
  // Unreachable after the gate; narrows mode for the act below.
  if (mode === 'off') return skip('tier_off');
  const named = new Set(detection.userIds);
  // Rule ids come from facts loaded for detection.userIds, so the named filter is defensive;
  // empty here means rollout excluded every account.
  const userIds = rule.userIds.filter(id => named.has(id) && rolloutBucket(id) < tierConfig.rolloutPercent);
  if (userIds.length === 0) return skip('not_in_rollout');

  return {
    kind: 'act',
    tier,
    mode,
    userIds,
    reason: truncateReason(
      `Automated ${tier} by link rule ${rule.rules.join(', ')} (policy v${INTERVENTION_POLICY_VERSION}) on ` +
        `${detection.detector} detection ${detection.id}: ${rule.reason}`
    ),
    scope: SCOPE_BY_TIER[tier],
    expiresAt: new Date(now.getTime() + tierConfig.expiryHours * HOUR_MS),
    policyVersion: INTERVENTION_POLICY_VERSION,
    decidedBy: 'link_rule',
    linkRules: rule.rules,
  };
}

function decideGraduated(input: InterventionInput, mapped: GraduatedInterventionTier): InterventionDecision {
  const { assessment, detection, config, now } = input;
  const tier: GraduatedInterventionTier = mapped === 'verify' && !input.verificationAvailable ? 'review' : mapped;
  const skip = (why: InterventionSkipReason): InterventionDecision => ({ kind: 'skip', why, tier });
  const tierConfig = config.tiers[tier];
  const mode = effectiveTierMode(config, tier);
  if (config.mode === 'off') return skip('mode_off');
  if (mode === 'off') return skip('tier_off');
  if (isReviewOnlyCompletionDetector(detection.detector)) return skip('review_only_detector');
  if (assessment.result === 'unknown' || assessment.confidence === null) return skip('evidence_unavailable');
  const age = now.getTime() - assessment.assessedAt.getTime();
  const maxAge = Math.min(tierConfig.expiryHours * HOUR_MS, MAX_EVIDENCE_AGE_MS);
  if (age > maxAge || age < -FUTURE_SKEW_MS) return skip('stale_evidence');
  if (assessment.result !== 'abuse') return skip('not_abuse');
  if (assessment.confidence < tierConfig.minConfidence) return skip('below_confidence');
  if (detection.verdict !== null) return skip('already_reviewed');
  const named = [...new Set(detection.userIds)];
  if (named.length === 0) return skip('no_accounts');
  if (named.length > config.maxAccountsPerDetection) return skip('too_many_accounts');
  const userIds = named.filter(id => rolloutBucket(id) < tierConfig.rolloutPercent);
  if (userIds.length === 0) return skip('not_in_rollout');

  return {
    kind: 'act',
    tier,
    mode,
    userIds,
    reason: containmentReason(assessment, detection, `Automated ${tier} (policy v${INTERVENTION_POLICY_VERSION})`),
    scope: SCOPE_BY_TIER[tier],
    expiresAt: new Date(now.getTime() + tierConfig.expiryHours * HOUR_MS),
    policyVersion: INTERVENTION_POLICY_VERSION,
    decidedBy: 'model',
    linkRules: [],
  };
}
