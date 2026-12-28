import {
  ABUSE_ASSESSMENT_MAX_ATTEMPTS,
  ABUSE_ASSESSMENT_MAX_ACCOUNTS,
  ABUSE_ASSESSMENT_POLICY_VERSION,
  ABUSE_ASSESSMENT_EVIDENCE_VERSION,
  ABUSE_ASSESSMENT_REASON_KEYS,
  type AbuseAssessmentReasonKey,
  AbuseAssessmentConfigSchema,
  type AbuseAssessmentItem,
  SELF_ASSESSED_SHADOW_DETECTORS,
  type ShadowDetectionItem,
} from '@bike4mind/common';
import { DecisionProviderError } from '@bike4mind/utils/decisionProviders';
import { beforeEach, describe, expect, it, vi } from 'vitest';
// No global sst mock in this package; a module on the import path reads a Resource at load.
vi.mock('sst', () => ({ Resource: new Proxy({}, { get: () => ({ value: 'test', name: 'test' }) }) }));

const mocks = vi.hoisted(() => ({
  settings: { enabled: true, config: {} as Record<string, unknown> },
  providerDecide: vi.fn(),
  platformKey: vi.fn(),
  userKey: vi.fn(),
  reserveRequestCredits: vi.fn(),
  findDetection: vi.fn(),
  listUnreviewed: vi.fn(),
  listStillActive: vi.fn(async (): Promise<unknown[]> => []),
  addVerdict: vi.fn(),
  findSummaries: vi.fn(),
  loadCampaignFacts: vi.fn(async (): Promise<unknown> => null),
  findByCacheKey: vi.fn(),
  save: vi.fn(),
  callCap: vi.fn(),
  spend: vi.fn(),
  claimDedup: vi.fn(),
  acquireLease: vi.fn(),
}));

vi.mock('./requestActivity', () => ({
  collectRequestActivity: vi.fn(),
}));

vi.mock('@bike4mind/utils', async importActual => ({
  ...(await importActual<typeof import('@bike4mind/utils')>()),
  getSettingsMap: vi.fn(async () => ({})),
  getSettingsValue: (key: string) =>
    key === 'abuseAssessmentEnabled' ? mocks.settings.enabled : mocks.settings.config,
}));
vi.mock('@bike4mind/database', async importActual => ({
  ...(await importActual<typeof import('@bike4mind/database')>()),
  adminSettingsRepository: {},
  shadowDetectionRepository: {
    findById: mocks.findDetection,
    listUnreviewedSince: mocks.listUnreviewed,
    listSuspensionConfirmedStillActive: mocks.listStillActive,
    addVerdict: mocks.addVerdict,
  },
  // Only the read the summary needs: any write to an account would fail on a missing method.
  userRepository: { findRiskEvidenceSummaries: mocks.findSummaries },
  abuseAssessmentRepository: { findByCacheKey: mocks.findByCacheKey, save: mocks.save },
  cacheRepository: {
    tryIncrementWithinLimitFixedWindow: mocks.callCap,
    tryAddWithinLimitFixedWindow: mocks.spend,
    claimDedup: mocks.claimDedup,
    deleteByKey: vi.fn(async () => true),
    tryAcquireLease: mocks.acquireLease,
    releaseLease: vi.fn(async () => undefined),
  },
}));
// Account profiles have their own suite (accountProfile.test.ts).
vi.mock('./accountProfile', () => ({ loadAccountProfiles: async () => new Map() }));
// Campaign facts have their own suite (../campaignFacts/loadCampaignFacts.test.ts).
vi.mock('../campaignFacts/loadCampaignFacts', () => ({ loadCampaignFactCounts: mocks.loadCampaignFacts }));
vi.mock('../../billing/reserveRequestCredits', () => ({ reserveRequestCredits: mocks.reserveRequestCredits }));
vi.mock('../../decisions/providers', () => ({
  getDecisionProviderRegistry: () => ({
    forModel: (model: string) =>
      model === 'gpt-6-luna' ? { id: 'openai', models: ['gpt-6-luna'], decide: mocks.providerDecide } : undefined,
    models: () => ['gpt-6-luna'],
  }),
  resolvePlatformDecisionProviderKey: mocks.platformKey,
  resolveDecisionProviderKey: mocks.userKey,
  resolveCallableDecisionProviders: vi.fn(),
}));

import {
  ABUSE_ASSESSMENT_QUESTION,
  ABUSE_ASSESSMENT_REASON_QUESTIONS,
  assessShadowDetection,
  readReasons,
  replayAbuseAssessments,
  summarizeDetection,
  sweepAbuseAssessments,
} from './abuseAssessment';
import { collectRequestActivity } from './requestActivity';

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never;
const DETECTION_ID = '65f000000000000000000001';

const detection: ShadowDetectionItem = {
  id: DETECTION_ID,
  detector: 'signupNetworkBurst',
  policyVersion: 1,
  wouldAction: 'contain',
  summary: '3 signups from one network',
  userIds: ['65f0000000000000000000a1'],
  network: { ip: '203.0.113.7', asn: 64500, asnOrg: 'Example', country: 'ZZ', hosting: true },
  signals: [{ key: 'signups', label: 'Signups', observed: 3, threshold: 3 }],
  windowMinutes: 180,
  detectedAt: new Date('2026-11-01T12:00:00Z'),
  group: null,
  payment: null,
  verdict: null,
  verdicts: [],
  revision: 0,
};

// The reason questions follow the judgment, one predicate per ABUSE_ASSESSMENT_REASON_KEYS entry.
const reasonAnswers = (byKey: Partial<Record<AbuseAssessmentReasonKey, number>> = {}) =>
  ABUSE_ASSESSMENT_REASON_KEYS.map(key => ({ type: 'predicate', probability: byKey[key] ?? 0.1 }));

const answer = (
  probabilities: Record<string, number>,
  reasons: Partial<Record<AbuseAssessmentReasonKey, number>> = {}
) => ({
  model: 'gpt-6-luna',
  answers: [{ type: 'choice', probabilities }, ...reasonAnswers(reasons)],
  usage: { inputTokens: 900, outputTokens: 5 },
});

const run = () =>
  assessShadowDetection({ detectionId: DETECTION_ID, trigger: 'admin', requestedBy: 'admin-1', logger });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.settings.enabled = true;
  mocks.settings.config = AbuseAssessmentConfigSchema.parse({ model: 'gpt-6-luna', dailyBudgetUsd: 1 });
  mocks.platformKey.mockResolvedValue('platform-key');
  mocks.findDetection.mockResolvedValue(detection);
  mocks.findSummaries.mockResolvedValue([]);
  vi.mocked(collectRequestActivity).mockResolvedValue({ status: 'failed' });
  mocks.findByCacheKey.mockResolvedValue(null);
  mocks.callCap.mockResolvedValue({ success: true, count: 1, expiresAt: new Date() });
  mocks.spend.mockResolvedValue({ success: true, count: 1, expiresAt: new Date() });
  mocks.claimDedup.mockResolvedValue({ claimed: true });
  mocks.acquireLease.mockResolvedValue(true);
  mocks.providerDecide.mockResolvedValue(
    answer({ abuse: 0.7, legitimate_automation: 0.1, insufficient_evidence: 0.2 })
  );
  mocks.save.mockImplementation(async ({ cacheKey: _cacheKey, ...item }) => ({ id: 'aa1', attempts: 1, ...item }));
});

describe('the assessment question', () => {
  it('explains the shared-device group signals and asks about them as a reason', () => {
    expect(ABUSE_ASSESSMENT_QUESTION.instructions).toContain('maxAccountsOnOneDevice');
    expect(ABUSE_ASSESSMENT_QUESTION.instructions).toContain('accountsOnSharedDevice');
    expect(ABUSE_ASSESSMENT_REASON_QUESTIONS.map(question => question.name)).toContain('reason_sharedDevice');
  });

  it('keeps a household-sized shared-device count from reaching abuse on one timing or onboarding signal', () => {
    expect(ABUSE_ASSESSMENT_QUESTION.instructions).toContain(
      'a count of two or three needs more than one timing or onboarding signal beside it'
    );
  });

  it('keeps abstention for missing or conflicting facts, not for agreeing independent signals', () => {
    expect(ABUSE_ASSESSMENT_QUESTION.instructions).not.toContain('When in doubt');
    expect(ABUSE_ASSESSMENT_QUESTION.instructions).toContain('do not abstain when several independent signals agree');
  });
});

describe('readReasons', () => {
  const predicates = (byKey: Partial<Record<AbuseAssessmentReasonKey, number>>) =>
    ABUSE_ASSESSMENT_REASON_KEYS.map(key => ({
      type: 'predicate' as const,
      name: key,
      probability: byKey[key] ?? 0.2,
    }));

  it('keeps the three strongest reasons the model leans toward, strongest first', () => {
    expect(
      readReasons(
        predicates({
          anonymizedNetwork: 0.91,
          generatedLookingEmail: 0.6,
          rushedOnboarding: 0.83,
          linkedAccounts: 0.7,
          ordinaryUse: 0.59,
        })
      )
    ).toEqual([
      { key: 'anonymizedNetwork', probability: 0.91 },
      { key: 'rushedOnboarding', probability: 0.83 },
      { key: 'linkedAccounts', probability: 0.7 },
    ]);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, -0.1, 1.1])(
    'discards an unusable reason probability %s',
    probability => {
      expect(readReasons([{ type: 'predicate', name: 'signupBurst', probability }])).toEqual([]);
    }
  );

  it('keeps nothing when no factor clears the bar, and skips unusable answers', () => {
    expect(readReasons(predicates({}))).toEqual([]);
    expect(readReasons([{ type: 'refusal', name: 'x' }, undefined])).toEqual([]);
  });
});

describe('assessShadowDetection', () => {
  it('collects request evidence for the target accounts and forwards it to the provider summary', async () => {
    await assessShadowDetection({ detectionId: DETECTION_ID, trigger: 'admin', requestedBy: 'admin-1', logger });
    expect(collectRequestActivity).toHaveBeenCalledWith(detection.userIds[0], detection.detectedAt, logger);
    const saved = mocks.save.mock.calls[0][0];
    expect(saved.featureSummary.accounts[0].requests).toEqual({ status: 'failed' });
    expect(JSON.stringify(mocks.providerDecide.mock.calls)).toContain('"requests":{"status":"failed"}');
  });
  it('asks the reason questions in the same call and stores the strongest as fixed keys', async () => {
    mocks.providerDecide.mockResolvedValue(
      answer(
        { abuse: 0.7, legitimate_automation: 0.1, insufficient_evidence: 0.2 },
        { signupBurst: 0.88, anonymizedNetwork: 0.75 }
      )
    );
    await run();
    expect(mocks.providerDecide).toHaveBeenCalledTimes(1);
    expect(mocks.providerDecide.mock.calls[0][0].questions).toHaveLength(1 + ABUSE_ASSESSMENT_REASON_QUESTIONS.length);
    expect(mocks.save.mock.calls[0][0]).toMatchObject({
      policyVersion: ABUSE_ASSESSMENT_POLICY_VERSION,
      reasons: [
        { key: 'signupBurst', probability: 0.88 },
        { key: 'anonymizedNetwork', probability: 0.75 },
      ],
    });
  });

  it('records an unknown result when the provider omits the required reason answers', async () => {
    mocks.providerDecide.mockResolvedValue({
      ...answer({ abuse: 0.7, legitimate_automation: 0.1, insufficient_evidence: 0.2 }),
      answers: [
        { type: 'choice', probabilities: { abuse: 0.7, legitimate_automation: 0.1, insufficient_evidence: 0.2 } },
      ],
    });
    await run();
    expect(mocks.save.mock.calls[0][0]).toMatchObject({
      result: 'unknown',
      failure: 'malformed_response',
      reasons: [],
    });
  });

  it('stores no reasons with an unknown result', async () => {
    mocks.providerDecide.mockResolvedValue({
      ...answer({}),
      answers: [{ type: 'refusal' }, ...reasonAnswers({ signupBurst: 0.9 })],
    });
    await run();
    expect(mocks.save.mock.calls[0][0]).toMatchObject({ result: 'unknown', reasons: [] });
  });

  it('records a typed judgment with its versions, paid by the platform and not the assessed user', async () => {
    const outcome = await run();

    expect(outcome).toMatchObject({
      status: 'assessed',
      cached: false,
      item: { result: 'abuse', model: 'gpt-6-luna' },
    });
    const saved = mocks.save.mock.calls[0][0];
    expect(saved).toMatchObject({
      detectionId: DETECTION_ID,
      result: 'abuse',
      failure: null,
      policyVersion: ABUSE_ASSESSMENT_POLICY_VERSION,
      evidenceVersion: ABUSE_ASSESSMENT_EVIDENCE_VERSION,
      modelVersion: 'gpt-6-luna',
      trigger: 'admin',
      requestedBy: 'admin-1',
    });
    expect(saved.probabilities).toContainEqual({ value: 'abuse', probability: 0.7 });
    expect(mocks.platformKey).toHaveBeenCalledWith('openai', logger);
    expect(mocks.providerDecide.mock.calls[0][1]).toMatchObject({ apiKey: 'platform-key' });
    expect(mocks.userKey).not.toHaveBeenCalled();
    expect(mocks.reserveRequestCredits).not.toHaveBeenCalled();
    expect(mocks.addVerdict).not.toHaveBeenCalled();
  });

  it('requires independent misuse evidence and does not treat prior AI guesses as training labels', async () => {
    await run();
    const question = JSON.stringify(mocks.providerDecide.mock.calls[0][0]);
    expect(question).toContain('Legitimate schedulers');
    expect(question).toContain('not proven request start order');
    expect(question).toContain('Require independent evidence of misuse');
    expect(question).toContain('Never treat the detector name or an earlier AI guess as a ground-truth label');
  });

  it('sends only the pseudonymous summary to the provider', async () => {
    await run();
    const wire = JSON.stringify(mocks.providerDecide.mock.calls[0][0].input);
    expect(wire).not.toContain('203.0.113.7');
    expect(wire).not.toContain('65f0000000000000000000a1');
    expect(mocks.providerDecide.mock.calls[0][0].safetyIdentifier).toBeUndefined();
  });

  it.each([
    ['disabled', () => (mocks.settings.enabled = false)],
    ['no_model', () => (mocks.settings.config = AbuseAssessmentConfigSchema.parse({}))],
    ['model_not_callable', () => mocks.platformKey.mockResolvedValue(null)],
  ])('makes no provider call when %s', async (reason, arrange) => {
    arrange();
    expect(await run()).toEqual({ status: 'skipped', reason });
    expect(mocks.providerDecide).not.toHaveBeenCalled();
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it('refuses before the provider when the budget or call cap is spent', async () => {
    mocks.spend.mockResolvedValue({ success: false, count: 1_000_000, expiresAt: new Date() });
    expect(await run()).toEqual({ status: 'skipped', reason: 'budget_exhausted' });
    mocks.callCap.mockResolvedValue({ success: false, count: 100, expiresAt: new Date() });
    expect(await run()).toEqual({ status: 'skipped', reason: 'call_cap_reached' });
    expect(mocks.providerDecide).not.toHaveBeenCalled();
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it('meters the worst-case cost against the platform budget in micro-USD', async () => {
    await run();
    const [key, amount, limit] = mocks.spend.mock.calls[0];
    expect(key).toBe('abuseAssessment:spendMicroUsd');
    expect(amount).toBeGreaterThan(0);
    expect(limit).toBe(1_000_000);
  });

  it('returns a cached judgment for unchanged evidence without calling the provider', async () => {
    mocks.findByCacheKey.mockResolvedValue({ result: 'legitimate_automation', attempts: 1 } as AbuseAssessmentItem);
    expect(await run()).toMatchObject({ status: 'assessed', cached: true });
    expect(mocks.providerDecide).not.toHaveBeenCalled();
  });

  describe('on a campaign the hourly sweep keeps rewriting', () => {
    const memberIds = Array.from({ length: ABUSE_ASSESSMENT_MAX_ACCOUNTS + 2 }, (_, index) =>
      (0x65f0000000000000000000b0n + BigInt(index)).toString(16)
    );
    const campaign = (ids: readonly string[], rankedBy: 'signup' | 'links'): ShadowDetectionItem => {
      const members = ids.map((userId, index) => ({
        userId,
        membership: 'direct' as const,
        linkCount: rankedBy === 'links' ? ids.length - index : 1,
        signedUpAt: new Date(Date.UTC(2026, 10, 1, 0, index)),
      }));
      // The record lists members by link count, which the scan recomputes every sweep.
      const listed = rankedBy === 'links' ? [...members].reverse() : members;
      return {
        ...detection,
        detector: 'accountCampaign',
        userIds: listed.map(member => member.userId),
        group: {
          policyVersion: 1,
          window: { from: detection.detectedAt, to: detection.detectedAt },
          firstObservedAt: detection.detectedAt,
          lastObservedAt: detection.detectedAt,
          members: listed,
          links: [],
          evidence: [],
          ignored: [],
          unknown: { fingerprint: 0, network: 0 },
          truncated: false,
          totals: { direct: listed.length, transitive: 0, links: 0 },
        },
      };
    };

    beforeEach(() => {
      const stored = new Map<string, AbuseAssessmentItem>();
      mocks.findByCacheKey.mockImplementation(async (key: string) => stored.get(key) ?? null);
      mocks.save.mockImplementation(
        async ({ cacheKey, ...item }: Omit<AbuseAssessmentItem, 'id' | 'attempts'> & { cacheKey: string }) => {
          const saved: AbuseAssessmentItem = { ...item, id: `assessment-${stored.size}`, attempts: 1 };
          stored.set(cacheKey, saved);
          return saved;
        }
      );
    });

    it('makes no new provider call when only the member ranking changed', async () => {
      mocks.findDetection.mockResolvedValueOnce(campaign(memberIds, 'signup'));
      expect(await run()).toMatchObject({ status: 'assessed', cached: false });
      mocks.findDetection.mockResolvedValueOnce(campaign(memberIds, 'links'));
      expect(await run()).toMatchObject({ status: 'assessed', cached: true });
      expect(mocks.providerDecide).toHaveBeenCalledTimes(1);
      const earliestSignups = memberIds.slice(0, ABUSE_ASSESSMENT_MAX_ACCOUNTS);
      expect(mocks.findSummaries.mock.calls.map(([ids]) => ids)).toEqual([earliestSignups, earliestSignups]);
    });

    it('asks again when an account joins, even past the summary cap', async () => {
      mocks.findDetection.mockResolvedValueOnce(campaign(memberIds, 'signup'));
      await run();
      const joined = [...memberIds, '65f0000000000000000000ff'];
      mocks.findDetection.mockResolvedValueOnce(campaign(joined, 'signup'));
      expect(await run()).toMatchObject({ status: 'assessed', cached: false });
      expect(mocks.providerDecide).toHaveBeenCalledTimes(2);
    });
  });

  it('retries an unknown result until the attempt cap', async () => {
    mocks.findByCacheKey.mockResolvedValue({
      result: 'unknown',
      attempts: 1,
      assessedAt: new Date(),
    } as AbuseAssessmentItem);
    expect(await run()).toMatchObject({ status: 'assessed', item: { result: 'abuse' } });

    mocks.findByCacheKey.mockResolvedValue({
      result: 'unknown',
      attempts: ABUSE_ASSESSMENT_MAX_ATTEMPTS,
      assessedAt: new Date(),
    } as AbuseAssessmentItem);
    expect(await run()).toEqual({ status: 'skipped', reason: 'attempts_exhausted' });
    expect(mocks.providerDecide).toHaveBeenCalledTimes(1);
  });

  it('retries an unknown result one attempt short of the cap and refuses at the cap', async () => {
    mocks.findByCacheKey.mockResolvedValue({
      result: 'unknown',
      attempts: ABUSE_ASSESSMENT_MAX_ATTEMPTS - 1,
      assessedAt: new Date(),
    } as AbuseAssessmentItem);
    expect(await run()).toMatchObject({ status: 'assessed', item: { result: 'abuse' } });
    expect(mocks.providerDecide).toHaveBeenCalledTimes(1);
  });

  it('retries an exhausted unknown once it is more than a day old', async () => {
    mocks.findByCacheKey.mockResolvedValue({
      result: 'unknown',
      attempts: ABUSE_ASSESSMENT_MAX_ATTEMPTS,
      assessedAt: new Date(Date.now() - 25 * 60 * 60 * 1000),
    } as AbuseAssessmentItem);
    expect(await run()).toMatchObject({ status: 'assessed', item: { result: 'abuse' } });
    expect(mocks.providerDecide).toHaveBeenCalledTimes(1);
  });

  it('returns the judgment another caller stored between the first read and the claim', async () => {
    mocks.findByCacheKey
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ result: 'abuse', attempts: 1 } as AbuseAssessmentItem);
    expect(await run()).toMatchObject({ status: 'assessed', cached: true, item: { result: 'abuse' } });
    expect(mocks.providerDecide).not.toHaveBeenCalled();
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it('refuses a zero budget without touching the call counter or the provider', async () => {
    mocks.settings.config = AbuseAssessmentConfigSchema.parse({ model: 'gpt-6-luna', dailyBudgetUsd: 0 });
    expect(await run()).toEqual({ status: 'skipped', reason: 'budget_exhausted' });
    expect(mocks.callCap).not.toHaveBeenCalled();
    expect(mocks.providerDecide).not.toHaveBeenCalled();
  });

  it.each([
    [
      'provider_overloaded',
      () => mocks.providerDecide.mockRejectedValue(new DecisionProviderError('overloaded', 'busy', { status: 503 })),
    ],
    [
      'provider_rejected',
      () =>
        mocks.providerDecide.mockRejectedValue(new DecisionProviderError('rejected_key', 'bad key', { status: 401 })),
    ],
    ['malformed_response', () => mocks.providerDecide.mockResolvedValue(answer({ abuse: 0.9, made_up: 0.9 }))],
    [
      'refused',
      () =>
        mocks.providerDecide.mockResolvedValue({ ...answer({}), answers: [{ type: 'refusal' }, ...reasonAnswers()] }),
    ],
  ])('stores unknown with %s, never a judgment', async (failure, arrange) => {
    arrange();
    expect(await run()).toMatchObject({ status: 'assessed', item: { result: 'unknown', failure, probabilities: [] } });
  });

  it('skips a detection another run is already assessing', async () => {
    mocks.claimDedup.mockResolvedValue({ claimed: false });
    expect(await run()).toEqual({ status: 'skipped', reason: 'in_flight' });
    mocks.claimDedup.mockResolvedValue({ claimed: true });
    mocks.acquireLease.mockResolvedValue(false);
    expect(await run()).toEqual({ status: 'skipped', reason: 'busy' });
    expect(mocks.providerDecide).not.toHaveBeenCalled();
  });

  it('skips a self-assessed detection without metering or calling the provider', async () => {
    mocks.findDetection.mockResolvedValue({ ...detection, detector: 'signupDomainHold', wouldAction: 'confirmHold' });

    expect(await run()).toEqual({ status: 'skipped', reason: 'self_assessed' });
    expect(mocks.findSummaries).not.toHaveBeenCalled();
    expect(mocks.callCap).not.toHaveBeenCalled();
    expect(mocks.spend).not.toHaveBeenCalled();
    expect(mocks.providerDecide).not.toHaveBeenCalled();
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it('assesses without group evidence when its producer fails', async () => {
    const outcome = await assessShadowDetection({
      detectionId: DETECTION_ID,
      trigger: 'admin',
      requestedBy: null,
      logger,
      deps: { groupEvidence: async () => Promise.reject(new Error('cluster store down')) },
    });
    expect(outcome).toMatchObject({ status: 'assessed', item: { featureSummary: { group: null } } });
  });

  it('logs and skips group evidence of an invalid shape, still assessing', async () => {
    const warn = vi.fn();
    const outcome = await assessShadowDetection({
      detectionId: DETECTION_ID,
      trigger: 'admin',
      requestedBy: null,
      logger: { info: vi.fn(), warn, error: vi.fn(), debug: vi.fn() } as never,
      deps: { groupEvidence: async () => ({ unexpectedKey: 1 }) as never },
    });
    expect(outcome).toMatchObject({ status: 'assessed', item: { featureSummary: { group: null } } });
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe('sweepAbuseAssessments', () => {
  it('does nothing until the sweep and a rollout are configured', async () => {
    expect(await sweepAbuseAssessments({ logger })).toEqual({ status: 'disabled' });
    expect(mocks.listUnreviewed).not.toHaveBeenCalled();
  });

  it('stops the run once the budget is spent', async () => {
    mocks.settings.config = AbuseAssessmentConfigSchema.parse({
      model: 'gpt-6-luna',
      dailyBudgetUsd: 1,
      sweepEnabled: true,
      sweepRolloutPercent: 100,
    });
    mocks.listUnreviewed.mockResolvedValue([detection, { ...detection, id: '65f000000000000000000002' }]);
    mocks.spend.mockResolvedValue({ success: false, count: 0, expiresAt: new Date() });

    const result = await sweepAbuseAssessments({ logger });
    expect(result).toMatchObject({ status: 'stopped', skipped: { budget_exhausted: 1 } });
    expect(mocks.providerDecide).not.toHaveBeenCalled();
  });

  describe('with the sweep on', () => {
    const OTHER_ID = '65f000000000000000000002';
    const sweepConfig = (maxAssessmentsPerSweep: number) =>
      AbuseAssessmentConfigSchema.parse({
        model: 'gpt-6-luna',
        dailyBudgetUsd: 1,
        sweepEnabled: true,
        sweepRolloutPercent: 100,
        maxAssessmentsPerSweep,
      });

    beforeEach(() => {
      mocks.listUnreviewed.mockResolvedValue([detection, { ...detection, id: OTHER_ID }]);
    });

    it('counts only fresh assessments toward the cap, so a cache hit does not crowd out older ones', async () => {
      mocks.settings.config = sweepConfig(1);
      mocks.findByCacheKey.mockResolvedValueOnce({ result: 'abuse', attempts: 1 } as AbuseAssessmentItem);

      const result = await sweepAbuseAssessments({ logger });

      expect(result).toMatchObject({ status: 'success', considered: 2, cached: 1, assessed: 1, errors: 0 });
      expect(mocks.providerDecide).toHaveBeenCalledTimes(1);
    });

    it('excludes self-assessed detectors in the query, before the row limit applies', async () => {
      mocks.settings.config = sweepConfig(5);

      await sweepAbuseAssessments({ logger });

      expect(mocks.listUnreviewed).toHaveBeenCalledWith(expect.any(Date), 50, {
        excludeDetectors: SELF_ASSESSED_SHADOW_DETECTORS,
      });
    });

    it('assesses suspension-confirmed detections with active accounts after the unreviewed ones, under one cap', async () => {
      mocks.settings.config = sweepConfig(2);
      mocks.listUnreviewed.mockResolvedValue([detection]);
      mocks.listStillActive.mockResolvedValueOnce([
        { ...detection, id: OTHER_ID },
        { ...detection, id: '65f000000000000000000003' },
      ]);

      const result = await sweepAbuseAssessments({ logger });

      expect(result).toMatchObject({ assessed: 2 });
      expect(mocks.findDetection.mock.calls.map(([id]) => id)).toEqual([detection.id, OTHER_ID]);
    });

    it('still assesses the unreviewed detections when the confirmed ones cannot be read', async () => {
      mocks.settings.config = sweepConfig(5);
      mocks.listStillActive.mockRejectedValueOnce(new Error('timed out'));

      expect(await sweepAbuseAssessments({ logger })).toMatchObject({ status: 'success', assessed: 2 });
    });

    it('counts a failing detection as an error and carries on with the next', async () => {
      mocks.settings.config = sweepConfig(5);
      mocks.findDetection.mockRejectedValueOnce(new Error('db down'));

      const result = await sweepAbuseAssessments({ logger });

      expect(result).toMatchObject({ status: 'success', considered: 2, errors: 1, assessed: 1 });
    });

    it('hands every judgment, cached included, to afterAssessment and survives its failure', async () => {
      mocks.settings.config = sweepConfig(5);
      mocks.findByCacheKey.mockResolvedValueOnce({ result: 'abuse', attempts: 1 } as AbuseAssessmentItem);
      const afterAssessment = vi.fn().mockRejectedValueOnce(new Error('contain failed')).mockResolvedValue(undefined);

      const result = await sweepAbuseAssessments({ logger, deps: { afterAssessment } });

      expect(afterAssessment).toHaveBeenCalledTimes(2);
      expect(result).toMatchObject({ status: 'success', considered: 2, cached: 1, assessed: 1, errors: 1 });
    });

    it('stops when settings reloaded after a fresh assessment show the feature off', async () => {
      mocks.settings.config = sweepConfig(5);
      mocks.providerDecide.mockImplementation(async () => {
        mocks.settings.enabled = false;
        return answer({ abuse: 0.7, legitimate_automation: 0.1, insufficient_evidence: 0.2 });
      });

      const result = await sweepAbuseAssessments({ logger });

      expect(result).toMatchObject({ status: 'stopped', considered: 1, assessed: 1 });
      expect(mocks.providerDecide).toHaveBeenCalledTimes(1);
    });
  });
});

describe('replayAbuseAssessments', () => {
  it('stops with no_model, without a provider call, when enabled with a budget but no model configured', async () => {
    mocks.settings.config = AbuseAssessmentConfigSchema.parse({ model: null, dailyBudgetUsd: 1 });
    const result = await replayAbuseAssessments({
      examples: [{ id: DETECTION_ID, label: null, summary: {} as never }],
      models: ['gpt-6-luna'],
      logger,
    });
    expect(result).toEqual({ status: 'stopped', reason: 'no_model', rows: [] });
    expect(mocks.providerDecide).not.toHaveBeenCalled();
  });

  it('returns per-example outputs next to the label without storing them', async () => {
    const summary = (await run()).status === 'assessed' ? mocks.save.mock.calls[0][0].featureSummary : null;
    mocks.save.mockClear();

    const result = await replayAbuseAssessments({
      examples: [{ id: DETECTION_ID, label: 'confirmed_abuse', summary }],
      models: ['gpt-6-luna'],
      logger,
    });
    expect(result).toEqual({
      status: 'completed',
      reason: null,
      rows: [expect.objectContaining({ exampleId: DETECTION_ID, label: 'confirmed_abuse', result: 'abuse' })],
    });
    expect(mocks.save).not.toHaveBeenCalled();
  });
});

describe('summarizeDetection', () => {
  const profile = {
    signupMethod: 'email' as const,
    signupNetwork: { asnKnown: true, hosting: false, datacenter: false, anonymousIp: false, ja4Present: false },
    email: null,
    minutesToTwoFactor: null,
    minutesToFirstSpend: null,
    spend: null,
    linkedAccounts: null,
  };
  const summaries = [{ id: '65f0000000000000000000a1', createdAt: new Date('2026-11-01T10:00:00Z'), summary: null }];

  it('attaches each loaded profile to its account', async () => {
    mocks.findSummaries.mockResolvedValue(summaries);
    const loadProfiles = vi.fn(async () => new Map([['65f0000000000000000000a1', profile]]));
    const summary = await summarizeDetection(detection, logger, { loadAccountProfiles: loadProfiles });
    expect(loadProfiles).toHaveBeenCalledWith(detection.userIds);
    expect(collectRequestActivity).toHaveBeenCalledWith(detection.userIds[0], detection.detectedAt, logger);
    expect(summary.accounts[0].profile).toEqual(profile);
    expect(summary.accounts[0].requests).toEqual({ status: 'failed' });
  });

  it('bounds both profile and request reads to the accounts retained in the provider summary', async () => {
    const userIds = Array.from({ length: ABUSE_ASSESSMENT_MAX_ACCOUNTS + 1 }, (_, index) =>
      (0x65f0000000000000000000a0n + BigInt(index)).toString(16)
    );
    const loadProfiles = vi.fn(async () => new Map());
    const summary = await summarizeDetection({ ...detection, userIds }, logger, {
      loadAccountProfiles: loadProfiles,
    });
    const keptIds = userIds.slice(0, ABUSE_ASSESSMENT_MAX_ACCOUNTS);
    expect(loadProfiles).toHaveBeenCalledWith(keptIds);
    expect(mocks.findSummaries).toHaveBeenCalledWith(keptIds);
    expect(collectRequestActivity).toHaveBeenCalledTimes(ABUSE_ASSESSMENT_MAX_ACCOUNTS);
    expect(collectRequestActivity).not.toHaveBeenCalledWith(userIds.at(-1), expect.anything(), logger);
    expect(summary.accounts).toHaveLength(ABUSE_ASSESSMENT_MAX_ACCOUNTS);
  });

  it('counts campaign facts over every account, the ones past the cap included, with the replay cutoff', async () => {
    const facts = {
      accounts: ABUSE_ASSESSMENT_MAX_ACCOUNTS + 1,
      sameUsernamePatternAccounts: 9,
      sameThrowawayDomainAccounts: null,
      sameNonPublicDomainAccounts: 9,
      suspendedForAbuseAccounts: 2,
    };
    mocks.loadCampaignFacts.mockResolvedValueOnce(facts);
    const userIds = Array.from({ length: ABUSE_ASSESSMENT_MAX_ACCOUNTS + 1 }, (_, index) =>
      (0x65f0000000000000000000a0n + BigInt(index)).toString(16)
    );
    const suspendedBefore = new Date('2026-11-01T00:00:00Z');
    const summary = await summarizeDetection({ ...detection, userIds }, logger, { suspendedBefore });
    expect(mocks.loadCampaignFacts).toHaveBeenLastCalledWith(userIds, { suspendedBefore, logger });
    expect(summary.campaignFacts).toEqual(facts);
  });

  it('assesses without campaign facts, and warns, when they cannot be loaded', async () => {
    mocks.loadCampaignFacts.mockRejectedValueOnce(new Error('timeout'));
    const summary = await summarizeDetection(detection, logger);
    expect(summary.campaignFacts).toBeNull();
    expect((logger as unknown as { warn: ReturnType<typeof vi.fn> }).warn).toHaveBeenCalledWith(
      expect.stringContaining('campaign facts failed'),
      expect.objectContaining({ detectionId: DETECTION_ID, errorName: 'Error' })
    );
  });

  it('assesses without profiles, and warns, when the profile load fails', async () => {
    mocks.findSummaries.mockResolvedValue(summaries);
    const summary = await summarizeDetection(detection, logger, {
      loadAccountProfiles: async () => {
        throw new Error('timeout');
      },
    });
    expect(summary.accounts[0].profile).toBeNull();
    expect(summary.accounts[0].requests).toEqual({ status: 'failed' });
    expect((logger as unknown as { warn: ReturnType<typeof vi.fn> }).warn).toHaveBeenCalledWith(
      expect.stringContaining('account profiles failed'),
      expect.objectContaining({ detectionId: DETECTION_ID, errorName: 'Error' })
    );
  });
});
