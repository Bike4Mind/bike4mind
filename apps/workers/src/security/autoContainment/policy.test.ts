import { describe, expect, it } from 'vitest';
import {
  ADMIN_ACTION_REASON_MAX_LENGTH,
  AutoContainmentConfigSchema,
  INTERVENTION_POLICY_VERSION,
  type LinkRuleFacts,
  RISK_EVIDENCE_VERSION,
  SHADOW_DETECTION_ACTIONS,
} from '@bike4mind/common';
import {
  containmentReason,
  decideContainment,
  decideIntervention,
  linkRulesCanAct,
  linkRulesMayOverride,
  rolloutBucket,
} from './policy';

const config = AutoContainmentConfigSchema.parse({});
const featureSummary = {
  evidenceVersion: RISK_EVIDENCE_VERSION,
  detection: {
    detector: 'youngAccountSpend' as const,
    detectorPolicyVersion: 1,
    windowMinutes: 60,
    hostingNetwork: null,
    signals: [],
  },
  accounts: [],
  accountsOmitted: 0,
  group: {
    source: 'linkedAccounts',
    version: 1,
    memberCount: 1,
    memberRefs: ['acct_1'],
    signals: [
      { key: 'sameSignupIpBlockedAccounts', value: 2 },
      { key: 'maxSettlementOverHoldRatio', value: null },
    ],
  },
};
const assessment = {
  id: 'a1',
  result: 'abuse' as const,
  confidence: 0.95,
  model: 'jev-1.13.0' as const,
  featureSummary,
};
const detection = {
  id: 'd1',
  detector: 'youngAccountSpend' as const,
  wouldAction: 'contain' as const,
  userIds: ['u1'],
  verdict: null,
  verdicts: [],
  summary: '9,000 credits in 60 minutes from a 2-hour-old account',
};

describe('decideContainment', () => {
  it.each(['completionSequence', 'completionSynchrony'] as const)(
    'never automatically contains %s evidence, even with a high AI score',
    detector => {
      expect(
        decideContainment({
          assessment: { ...assessment, confidence: 1 },
          detection: { ...detection, detector, wouldAction: 'contain' },
          config: { ...config, mode: 'enforce' },
        })
      ).toEqual({ kind: 'skip', why: 'review_only_detector' });
    }
  );

  it('contains on a confident abuse judgment of an unreviewed containment detection', () => {
    const decision = decideContainment({ assessment, detection, config });
    expect(decision).toMatchObject({ kind: 'contain', userIds: ['u1'] });
  });

  it.each([
    ['mode_off', { config: { ...config, mode: 'off' as const } }],
    ['not_abuse', { assessment: { ...assessment, result: 'insufficient_evidence' as const } }],
    ['below_confidence', { assessment: { ...assessment, confidence: 0.89 } }],
    ['below_confidence', { assessment: { ...assessment, confidence: null } }],
    ['not_a_containment_detection', { detection: { ...detection, wouldAction: 'restrict' as const } }],
    ['already_reviewed', { detection: { ...detection, verdict: 'confirmed_abuse' as const } }],
    ['no_accounts', { detection: { ...detection, userIds: [] } }],
    ['too_many_accounts', { detection: { ...detection, userIds: ['1', '2', '3', '4', '5', '6'] } }],
  ])('skips with %s', (why, override) => {
    expect(decideContainment({ assessment, detection, config, ...override })).toEqual({ kind: 'skip', why });
  });

  it('acts exactly at the confidence threshold and on a suspend detection', () => {
    expect(
      decideContainment({
        assessment: { ...assessment, confidence: 0.9 },
        detection: { ...detection, wouldAction: 'suspend' },
        config,
      }).kind
    ).toBe('contain');
  });
});

describe('decideContainment on a confirmed detection', () => {
  const confirmedBy = (source: 'suspension' | 'review') => ({
    ...detection,
    userIds: ['u1', 'u2', 'u3'],
    verdict: 'confirmed_abuse' as const,
    verdicts: [
      { verdict: 'confirmed_abuse' as const, reason: 'r', reviewerId: 'admin', reviewedAt: new Date(0), source },
    ],
  });

  it.each(['shadow', 'enforce'] as const)(
    'decides only the still-active members, in shadow, when a suspension confirmed it and the mode is %s',
    mode => {
      expect(
        decideContainment({
          assessment,
          detection: confirmedBy('suspension'),
          config: { ...config, mode },
          stillActiveUserIds: ['u2', 'u3'],
        })
      ).toMatchObject({ kind: 'contain', mode: 'shadow', userIds: ['u2', 'u3'] });
    }
  );

  it('skips once no member is active', () => {
    expect(
      decideContainment({ assessment, detection: confirmedBy('suspension'), config, stillActiveUserIds: [] })
    ).toEqual({ kind: 'skip', why: 'already_reviewed' });
  });

  it("leaves an admin's own verdict final, even with members still active", () => {
    expect(
      decideContainment({ assessment, detection: confirmedBy('review'), config, stillActiveUserIds: ['u2'] })
    ).toEqual({ kind: 'skip', why: 'already_reviewed' });
  });
});

describe('containmentReason', () => {
  it('cites the judgment, the detection and the linked-account evidence', () => {
    const reason = containmentReason(assessment, detection);
    expect(reason).toContain('abuse assessment a1 (jev-1.13.0, confidence 0.95)');
    expect(reason).toContain('youngAccountSpend detection d1');
    expect(reason).toContain('sameSignupIpBlockedAccounts=2, maxSettlementOverHoldRatio=unknown');
  });

  it('stays within the admin reason limit', () => {
    const reason = containmentReason(assessment, { ...detection, summary: 'x'.repeat(2_000) });
    expect(reason.length).toBe(ADMIN_ACTION_REASON_MAX_LENGTH);
    expect(reason.endsWith('...')).toBe(true);
  });
});

describe('decideIntervention', () => {
  const NOW = new Date('2026-11-24T10:00:00Z');
  const HOUR_MS = 60 * 60 * 1000;
  const allOn = (mode: 'shadow' | 'enforce' = 'enforce', rolloutPercent = 100) =>
    AutoContainmentConfigSchema.parse({
      mode: 'shadow',
      tiers: Object.fromEntries(
        (['limit', 'verify', 'holdGrant', 'review'] as const).map(tier => [tier, { mode, rolloutPercent }])
      ),
    });
  const fresh = { ...assessment, assessedAt: new Date(NOW.getTime() - HOUR_MS) };
  const decide = (
    over: {
      assessment?: Partial<typeof fresh>;
      detection?: Partial<typeof detection> | { wouldAction: (typeof SHADOW_DETECTION_ACTIONS)[number] };
      config?: ReturnType<typeof allOn>;
      verificationAvailable?: boolean;
    } = {}
  ) =>
    decideIntervention({
      assessment: { ...fresh, ...over.assessment },
      detection: { ...detection, wouldAction: 'restrict', ...over.detection },
      config: over.config ?? allOn(),
      now: NOW,
      verificationAvailable: over.verificationAvailable ?? true,
    });

  it.each([
    ['contain', 'contain'],
    ['suspend', 'contain'],
    ['restrict', 'review'],
    ['confirmHold', 'holdGrant'],
    ['limit', 'limit'],
    ['verify', 'verify'],
    ['blockIp', null],
    ['releaseHold', null],
    ['none', null],
  ] as const)('maps wouldAction %s to tier %s', (wouldAction, tier) => {
    const decision = decide({ detection: { wouldAction } });
    if (tier === null) {
      expect(decision).toEqual({ kind: 'skip', why: 'not_an_intervention_detection', tier: null });
    } else {
      expect(decision).toMatchObject({ kind: 'act', tier });
    }
  });

  it('covers every detection action in the table', () => {
    for (const wouldAction of SHADOW_DETECTION_ACTIONS) {
      expect(decide({ detection: { wouldAction } }).kind).toMatch(/^(act|skip)$/);
    }
  });

  it.each(['limit', 'verify', 'confirmHold', 'restrict'] as const)(
    'honors tier mode off, shadow and enforce for %s',
    wouldAction => {
      expect(decide({ detection: { wouldAction }, config: AutoContainmentConfigSchema.parse({}) })).toMatchObject({
        kind: 'skip',
        why: 'tier_off',
      });
      expect(decide({ detection: { wouldAction }, config: allOn('shadow') })).toMatchObject({ mode: 'shadow' });
      expect(decide({ detection: { wouldAction }, config: allOn('enforce') })).toMatchObject({ mode: 'enforce' });
      expect(decide({ detection: { wouldAction }, config: { ...allOn(), mode: 'off' } })).toMatchObject({
        kind: 'skip',
        why: 'mode_off',
      });
    }
  );

  it('falls back from verify to review when no verification flow is available', () => {
    expect(decide({ detection: { wouldAction: 'verify' }, verificationAvailable: false })).toMatchObject({
      kind: 'act',
      tier: 'review',
    });
  });

  it('keeps unknown, stale and not-abuse evidence apart, and never treats missing evidence as clean', () => {
    expect(decide({ assessment: { result: 'unknown' } })).toMatchObject({ why: 'evidence_unavailable' });
    expect(decide({ assessment: { confidence: null } })).toMatchObject({ why: 'evidence_unavailable' });
    expect(decide({ assessment: { assessedAt: new Date(NOW.getTime() - 25 * HOUR_MS) } })).toMatchObject({
      why: 'stale_evidence',
    });
    expect(decide({ assessment: { result: 'insufficient_evidence' } })).toMatchObject({ why: 'not_abuse' });
    expect(decide({ assessment: { result: 'legitimate_automation' } })).toMatchObject({ why: 'not_abuse' });
  });

  it('bounds evidence age by the tier expiry and rejects an assessment from the future', () => {
    const config = AutoContainmentConfigSchema.parse({
      mode: 'shadow',
      tiers: { review: { mode: 'enforce', rolloutPercent: 100, expiryHours: 2 } },
    });
    const at = (offsetMs: number) => ({ assessedAt: new Date(NOW.getTime() + offsetMs) });
    expect(decide({ config, assessment: at(-3 * HOUR_MS) })).toMatchObject({ why: 'stale_evidence' });
    expect(decide({ config, assessment: at(-HOUR_MS) }).kind).toBe('act');
    expect(decide({ config, assessment: at(10 * 60 * 1000) })).toMatchObject({ why: 'stale_evidence' });
    expect(decide({ config, assessment: at(60 * 1000) }).kind).toBe('act');
  });

  it('acts exactly at the tier threshold and skips just below it', () => {
    expect(decide({ assessment: { confidence: 0.9 } }).kind).toBe('act');
    expect(decide({ assessment: { confidence: 0.89 } })).toMatchObject({ why: 'below_confidence' });
  });

  it.each([
    ['already_reviewed', { verdict: 'legitimate_human' as const }],
    ['no_accounts', { userIds: [] }],
    ['too_many_accounts', { userIds: ['1', '2', '3', '4', '5', '6'] }],
  ])('skips with %s', (why, over) => {
    expect(decide({ detection: over })).toMatchObject({ kind: 'skip', why, tier: 'review' });
  });

  it('dedupes accounts and stamps tier, scope, policy version, expiry and reason', () => {
    const decision = decide({ detection: { wouldAction: 'limit', userIds: ['u1', 'u1'] } });
    expect(decision).toMatchObject({
      kind: 'act',
      tier: 'limit',
      userIds: ['u1'],
      scope: 'ai_spend',
      policyVersion: INTERVENTION_POLICY_VERSION,
      expiresAt: new Date(NOW.getTime() + 72 * HOUR_MS),
      decidedBy: 'model',
      linkRules: [],
    });
    expect(
      decision.kind === 'act' &&
        decision.reason.startsWith(`Automated limit (policy v${INTERVENTION_POLICY_VERSION}): `)
    ).toBe(true);
    expect(decide({ detection: { wouldAction: 'confirmHold' } })).toMatchObject({ scope: 'signup_grant' });
  });

  it('applies rollout per account with a stable bucket', () => {
    expect(decide({ config: allOn('enforce', 0) })).toMatchObject({ kind: 'skip', why: 'not_in_rollout' });
    const ids = Array.from({ length: 40 }, (_, i) => `user-${i}`);
    expect(ids.map(rolloutBucket)).toEqual(ids.map(rolloutBucket));
    const config = AutoContainmentConfigSchema.parse({
      mode: 'shadow',
      maxAccountsPerDetection: 25,
      tiers: { review: { mode: 'enforce', rolloutPercent: 50 } },
    });
    const named = ids.slice(0, 20);
    const decision = decide({ config, detection: { userIds: named } });
    const expected = named.filter(id => rolloutBucket(id) < 50);
    expect(expected.length).toBeGreaterThan(0);
    expect(expected.length).toBeLessThan(named.length);
    expect(decision).toMatchObject({ kind: 'act', userIds: expected });
  });

  it('decides Contain exactly as decideContainment does, with no expiry', () => {
    const contain = decide({ detection: { wouldAction: 'contain' } });
    expect(contain).toMatchObject({ kind: 'act', tier: 'contain', mode: 'shadow', scope: 'account', expiresAt: null });
    expect(contain.kind === 'act' && contain.reason).toBe(containmentReason(fresh, detection));
    expect(
      decide({ detection: { wouldAction: 'contain' }, assessment: { assessedAt: new Date(0), confidence: 0.95 } }).kind
    ).toBe('act');
  });

  describe('Contain fallback', () => {
    const withLimit = (limit: Record<string, unknown>) =>
      AutoContainmentConfigSchema.parse({ mode: 'shadow', tiers: { limit: { rolloutPercent: 100, ...limit } } });
    const belowContain = { detection: { wouldAction: 'contain' as const }, assessment: { confidence: 0.8 } };

    it('offers an abuse judgment below Contain minConfidence to the limit tier', () => {
      expect(decide({ ...belowContain, config: withLimit({ mode: 'shadow', minConfidence: 0.7 }) })).toMatchObject({
        kind: 'act',
        tier: 'limit',
        mode: 'shadow',
        scope: 'ai_spend',
      });
    });

    it.each([
      ['the tier is off (the default)', { mode: 'off', minConfidence: 0.7 }],
      ['the judgment is below the tier minConfidence too', { mode: 'shadow', minConfidence: 0.85 }],
      ['the account is outside the rollout', { mode: 'shadow', minConfidence: 0.7, rolloutPercent: 0 }],
    ])('keeps the Contain skip when %s', (_label, limit) => {
      expect(decide({ ...belowContain, config: withLimit(limit) })).toEqual({
        kind: 'skip',
        why: 'below_confidence',
        tier: 'contain',
      });
    });

    it('never falls back on a judgment that is not abuse', () => {
      const config = withLimit({ mode: 'shadow', minConfidence: 0.7 });
      expect(
        decide({ ...belowContain, assessment: { confidence: 0.8, result: 'insufficient_evidence' }, config })
      ).toEqual({
        kind: 'skip',
        why: 'not_abuse',
        tier: 'contain',
      });
    });
  });
});

describe('decideIntervention link rules', () => {
  const NOW = new Date('2026-11-24T10:00:00Z');
  const HOUR_MS = 60 * 60 * 1000;
  const fresh = { ...assessment, assessedAt: new Date(NOW.getTime() - HOUR_MS) };
  const abstained = { ...fresh, result: 'insufficient_evidence' as const, confidence: 0.6 };
  const tiersOn = (over: Record<string, unknown> = {}) =>
    AutoContainmentConfigSchema.parse({
      mode: 'shadow',
      tiers: {
        limit: { mode: 'shadow', rolloutPercent: 100 },
        holdGrant: { mode: 'shadow', rolloutPercent: 100 },
        review: { mode: 'shadow', rolloutPercent: 100 },
      },
      ...over,
    });
  const facts = (over: Partial<LinkRuleFacts> = {}): LinkRuleFacts => ({
    userId: 'u1',
    paying: false,
    partnerDomain: false,
    creditsSpent: 40,
    ownedDomainCluster: { domain: 'example.com', accounts: 3, spenders: 2 },
    adminHeldDomain: null,
    bannedSameDevice: 0,
    spendKnown: true,
    campaign: null,
    ...over,
  });
  const decide = (
    over: {
      assessment?: Partial<typeof fresh>;
      detection?: Partial<typeof detection>;
      config?: ReturnType<typeof tiersOn>;
      linkFacts?: LinkRuleFacts[] | null;
    } = {}
  ) =>
    decideIntervention({
      assessment: { ...abstained, ...over.assessment },
      detection: { ...detection, wouldAction: 'limit', ...over.detection },
      config: over.config ?? tiersOn(),
      now: NOW,
      verificationAvailable: false,
      linkFacts: over.linkFacts === undefined ? [facts()] : over.linkFacts,
    });

  it('acts on the rule tier when the model abstains, recording who decided and which rule', () => {
    const decision = decide();
    expect(decision).toMatchObject({
      kind: 'act',
      tier: 'limit',
      mode: 'shadow',
      userIds: ['u1'],
      scope: 'ai_spend',
      decidedBy: 'link_rule',
      linkRules: ['sharedOwnedDomain'],
      policyVersion: INTERVENTION_POLICY_VERSION,
      expiresAt: new Date(NOW.getTime() + 72 * HOUR_MS),
    });
    expect(decision.kind === 'act' && decision.reason).toMatch(
      new RegExp(
        String.raw`^Automated limit by link rule sharedOwnedDomain \(policy v${INTERVENTION_POLICY_VERSION}\) on youngAccountSpend detection d1: 3 accounts on example\.com, 2 spent credits$`
      )
    );
  });

  it('holds the grant when only an unspent account fires, whatever tier the detection maps to', () => {
    expect(decide({ linkFacts: [facts({ creditsSpent: 0 })] })).toMatchObject({
      kind: 'act',
      tier: 'holdGrant',
      scope: 'signup_grant',
      decidedBy: 'link_rule',
    });
  });

  it('holds the grant end to end when a zero-spend account shares a device with banned accounts', () => {
    const decision = decide({ linkFacts: [facts({ creditsSpent: 0, bannedSameDevice: 2 })] });
    expect(decision).toMatchObject({
      kind: 'act',
      tier: 'holdGrant',
      scope: 'signup_grant',
      decidedBy: 'link_rule',
      linkRules: ['bannedSameDevice', 'sharedOwnedDomain'],
      policyVersion: INTERVENTION_POLICY_VERSION,
      expiresAt: new Date(NOW.getTime() + 72 * HOUR_MS),
    });
    expect(decision.kind === 'act' && decision.reason).toMatch(
      new RegExp(
        String.raw`^Automated holdGrant by link rule bannedSameDevice, sharedOwnedDomain \(policy v${INTERVENTION_POLICY_VERSION}\) on youngAccountSpend detection d1: same device as 2 banned account\(s\), no spend yet`
      )
    );
  });

  it.each([
    ['unknown', { result: 'unknown' as const, confidence: null }],
    ['stale', { result: 'abuse' as const, assessedAt: new Date(NOW.getTime() - 25 * HOUR_MS) }],
    ['below confidence', { result: 'abuse' as const, confidence: 0.5 }],
  ])('overrides a %s model judgment', (_label, over) => {
    expect(decide({ assessment: over })).toMatchObject({ kind: 'act', decidedBy: 'link_rule' });
  });

  it.each([
    ['confident', { confidence: 0.9 }],
    ['unconfident', { confidence: 0.2 }],
    ['stale', { assessedAt: new Date(NOW.getTime() - 25 * HOUR_MS) }],
    ['confidence-less', { confidence: null }],
  ])('never overrides a %s legitimate_automation judgment', (_label, over) => {
    const decision = decide({ assessment: { result: 'legitimate_automation', ...over } });
    expect(decision).toMatchObject({ kind: 'skip', tier: 'limit' });
  });

  it('never overrides a legitimate_automation judgment on a contain detection', () => {
    const decision = decide({
      detection: { wouldAction: 'contain' },
      assessment: { result: 'legitimate_automation', confidence: 0.9 },
      linkFacts: [facts({ bannedSameDevice: 4, adminHeldDomain: 'held.example' })],
    });
    expect(decision).toEqual({ kind: 'skip', why: 'not_abuse', tier: 'contain' });
  });

  it("decides on the rule tier when the detection's own mapped tier is off", () => {
    const limitOnly = tiersOn({ tiers: { limit: { mode: 'shadow', rolloutPercent: 100 } } });
    expect(decide({ detection: { wouldAction: 'restrict' }, config: limitOnly })).toMatchObject({
      kind: 'act',
      tier: 'limit',
      decidedBy: 'link_rule',
      linkRules: ['sharedOwnedDomain'],
    });
  });

  describe('on an accountCampaign detection', () => {
    const campaignDetection = { detector: 'accountCampaign' as const, wouldAction: 'contain' as const };
    const member = facts({ creditsSpent: 0, ownedDomainCluster: null, campaign: { directMembers: 3, axes: 3 } });

    it.each([
      ['not_abuse', { result: 'insufficient_evidence' as const, confidence: 0.9 }],
      ['below_confidence', { result: 'abuse' as const, confidence: 0.5 }],
    ])('holds the grant of a direct member on every axis when the model skips with %s', (_label, over) => {
      expect(decide({ detection: campaignDetection, assessment: over, linkFacts: [member] })).toMatchObject({
        kind: 'act',
        tier: 'holdGrant',
        userIds: ['u1'],
        decidedBy: 'link_rule',
        linkRules: ['campaignMember'],
      });
    });

    it('never overrides a legitimate_automation judgment', () => {
      const decision = decide({
        detection: campaignDetection,
        assessment: { result: 'legitimate_automation', confidence: 0.9 },
        linkFacts: [member],
      });
      expect(decision).toMatchObject({ kind: 'skip' });
    });
  });

  it('keeps a model act as decided by the model, with no rules recorded', () => {
    expect(decide({ assessment: { result: 'abuse', confidence: 0.95 } })).toMatchObject({
      kind: 'act',
      tier: 'limit',
      decidedBy: 'model',
      linkRules: [],
    });
  });

  it.each([
    ['tier_off', { config: tiersOn({ tiers: { holdGrant: { mode: 'shadow', rolloutPercent: 100 } } }) }, 'tier_off'],
    ['not_in_rollout', { config: tiersOn({ tiers: { limit: { mode: 'shadow', rolloutPercent: 0 } } }) }, 'not_abuse'],
    ['already_reviewed', { detection: { verdict: 'legitimate_human' as const } }, 'not_abuse'],
    ['too_many_accounts', { detection: { userIds: ['u1', '2', '3', '4', '5', '6'] } }, 'not_abuse'],
    ['mode_off', { config: tiersOn({ mode: 'off' }) }, 'mode_off'],
  ])('keeps the model skip when the rule tier fails the non-model gate %s', (_gate, over, why) => {
    expect(decide(over)).toEqual({ kind: 'skip', why, tier: 'limit' });
  });

  it("reports the model's own skip, not the rule tier's, when the rule cannot act", () => {
    const limitOff = tiersOn({ tiers: { holdGrant: { mode: 'shadow' }, review: { mode: 'shadow' } } });
    expect(decide({ detection: { wouldAction: 'restrict' }, config: limitOff })).toEqual({
      kind: 'skip',
      why: 'not_abuse',
      tier: 'review',
    });
  });

  it('never acts on an account the detection does not name', () => {
    expect(decide({ linkFacts: [facts({ userId: 'stranger' })] })).toEqual({
      kind: 'skip',
      why: 'not_abuse',
      tier: 'limit',
    });
  });

  it('keeps the model skip when link rules are disabled, not loaded, or none fires', () => {
    const modelSkip = { kind: 'skip', why: 'not_abuse', tier: 'limit' };
    expect(decide({ config: tiersOn({ linkRules: { enabled: false } }) })).toEqual(modelSkip);
    expect(decide({ linkFacts: null })).toEqual(modelSkip);
    expect(decide({ linkFacts: [facts({ paying: true })] })).toEqual(modelSkip);
  });

  describe('linkRulesMayOverride', () => {
    const input = (over: { assessment?: Partial<typeof fresh>; config?: ReturnType<typeof tiersOn> } = {}) => ({
      assessment: { ...abstained, ...over.assessment },
      detection: { ...detection, wouldAction: 'limit' as const },
      config: over.config ?? tiersOn(),
    });

    it('asks for facts only after an overridable model skip', () => {
      expect(linkRulesMayOverride(input(), { kind: 'skip', why: 'not_abuse', tier: 'limit' })).toBe(true);
      expect(linkRulesMayOverride(input(), { kind: 'skip', why: 'tier_off', tier: 'review' })).toBe(true);
      expect(linkRulesMayOverride(input(), { kind: 'skip', why: 'mode_off' })).toBe(false);
      expect(linkRulesMayOverride(input(), decide({ assessment: { result: 'abuse', confidence: 0.95 } }))).toBe(false);
    });

    it('never asks for facts against a legitimate_automation judgment, or when no rule tier is on', () => {
      const skip = { kind: 'skip', why: 'not_abuse', tier: 'limit' } as const;
      expect(linkRulesMayOverride(input({ assessment: { result: 'legitimate_automation' } }), skip)).toBe(false);
      const rulesOff = tiersOn({ tiers: { review: { mode: 'shadow' } } });
      expect(linkRulesMayOverride(input({ config: rulesOff }), skip)).toBe(false);
    });
  });

  it('never lets a rule override a review-only detector', () => {
    expect(decide({ detection: { detector: 'completionSequence' } })).toEqual({
      kind: 'skip',
      why: 'review_only_detector',
      tier: 'limit',
    });
  });

  describe('on a contain detection', () => {
    const contain = { wouldAction: 'contain' as const };

    it('still Contains on a confident abuse judgment, decided by the model', () => {
      expect(decide({ detection: contain, assessment: { result: 'abuse', confidence: 0.95 } })).toMatchObject({
        kind: 'act',
        tier: 'contain',
        decidedBy: 'model',
        linkRules: [],
      });
    });

    it('offers a link rule only a graduated tier, never Contain', () => {
      const ruleFacts = [facts({ bannedSameDevice: 4, adminHeldDomain: 'held.example' })];
      for (const assessmentOver of [
        { result: 'insufficient_evidence' as const, confidence: 0.6 },
        { result: 'abuse' as const, confidence: 0.5 },
        { result: 'unknown' as const, confidence: null },
      ]) {
        const decision = decide({ detection: contain, assessment: assessmentOver, linkFacts: ruleFacts });
        expect(decision).toMatchObject({ kind: 'act', tier: 'limit', decidedBy: 'link_rule' });
      }
    });
  });
});

describe('linkRulesCanAct', () => {
  const on = (over: Record<string, unknown> = {}) =>
    AutoContainmentConfigSchema.parse({
      mode: 'shadow',
      tiers: { limit: { mode: 'shadow' }, holdGrant: { mode: 'shadow' } },
      ...over,
    });
  const limitDetection = { ...detection, wouldAction: 'limit' as const };

  it('is true when rules are enabled and a rule tier is on', () => {
    expect(linkRulesCanAct(limitDetection, on())).toBe(true);
  });

  it('is true when only one of the rule tiers is on', () => {
    expect(
      linkRulesCanAct(limitDetection, on({ tiers: { limit: { mode: 'off' }, holdGrant: { mode: 'shadow' } } }))
    ).toBe(true);
  });

  it.each([
    ['link rules are disabled', limitDetection, on({ linkRules: { enabled: false } })],
    ['the mode is off', limitDetection, on({ mode: 'off' })],
    ['the detector is review-only', { ...limitDetection, detector: 'completionSequence' as const }, on()],
    ['an admin verdict exists', { ...limitDetection, verdict: 'legitimate_human' as const }, on()],
    ['the action is unmapped', { ...limitDetection, wouldAction: 'none' as const }, on()],
    ['no accounts are named', { ...limitDetection, userIds: [] }, on()],
    [
      'too many accounts are named',
      { ...limitDetection, userIds: ['a', 'b', 'c'] },
      on({ maxAccountsPerDetection: 2 }),
    ],
    ['both rule tiers are off', limitDetection, on({ tiers: { limit: { mode: 'off' }, holdGrant: { mode: 'off' } } })],
  ])('is false when %s', (_name, subject, cfg) => {
    expect(linkRulesCanAct(subject, cfg)).toBe(false);
  });
});
