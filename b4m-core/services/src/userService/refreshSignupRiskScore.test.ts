import { describe, it, expect, vi, beforeEach } from 'vitest';
import { settingsMap, type ISignupRiskScore, type SignupDomainReview } from '@bike4mind/common';
import { invalidateSettingsCache } from '@bike4mind/utils';
import {
  emailSubdomainHost,
  refreshSignupRiskScore,
  type RefreshSignupRiskScoreAdapters,
} from './refreshSignupRiskScore';
import { SIGNUP_BURST_HOLD_REASONS } from './signupBurstDetector';

const SIGNED_UP = new Date('2026-10-20T10:00:00Z');
const NOW = new Date('2026-10-21T10:00:00Z');
const WEIGHTS = settingsMap.signupRiskScoring.defaultValue.weights;

const setup = ({
  user = {},
  firstKeyAt = null as Date | null,
  spent = 0,
  settings = {} as Record<string, unknown>,
  review = null as SignupDomainReview | null,
  hostSignups = { total: 1, banned: 0 },
} = {}) => {
  const setRiskScore = vi.fn(async (_userId: string, _riskScore: ISignupRiskScore) => undefined);
  const creditsSpentByUser = vi.fn(async () => spent);
  const warn = vi.fn();
  const findReview = vi.fn(async (_domain: string) => review);
  const countSignupsOnEmailHost = vi.fn(async (_host: string, _from: Date, _to: Date) => hostSignups);
  const adapters: RefreshSignupRiskScoreAdapters = {
    db: {
      users: {
        findById: vi.fn(async (id: string) =>
          id === 'gone' ? null : { id, email: 'jane.doe@example.com', createdAt: SIGNED_UP, ...user }
        ),
        setRiskScore,
        countSignupsOnEmailHost,
      } as unknown as RefreshSignupRiskScoreAdapters['db']['users'],
      userApiKeys: { findFirstCreatedAtByUserId: vi.fn(async () => firstKeyAt) },
      usageEvents: { creditsSpentByUser },
      adminSettings: {
        findAll: vi.fn(async () =>
          Object.entries(settings).map(([settingName, settingValue]) => ({ settingName, settingValue }))
        ),
        findBySettingNames: vi.fn(async (names: string[]) =>
          names.filter(n => n in settings).map(n => ({ settingName: n, settingValue: settings[n] }))
        ),
        findBySettingName: vi.fn(async (name: string) =>
          name in settings ? { settingName: name, settingValue: settings[name] } : null
        ),
      } as unknown as RefreshSignupRiskScoreAdapters['db']['adminSettings'],
      signupDomainReviews: { findReview },
    },
    logger: { warn },
    now: NOW,
  };
  const stored = () => setRiskScore.mock.calls[0]?.[1];
  return { adapters, setRiskScore, creditsSpentByUser, countSignupsOnEmailHost, findReview, warn, stored };
};

describe('refreshSignupRiskScore', () => {
  // getSettingsMap caches per process; each case stores its own settings.
  beforeEach(() => invalidateSettingsCache());

  it('stores a zero score with state none for an account with no signals', async () => {
    const { adapters, setRiskScore } = setup();

    await refreshSignupRiskScore('u1', adapters);

    expect(setRiskScore).toHaveBeenCalledWith('u1', { score: 0, signals: [], computedAt: NOW, reviewState: 'none' });
  });

  it('measures the first key and the first-day spend from the signup time', async () => {
    const { adapters, creditsSpentByUser, stored } = setup({
      firstKeyAt: new Date(SIGNED_UP.getTime() + 10 * 60 * 1000),
      spent: 400,
    });

    await refreshSignupRiskScore('u1', adapters);

    expect(creditsSpentByUser).toHaveBeenCalledWith('u1', SIGNED_UP, new Date('2026-10-21T10:00:00Z'));
    expect(stored()?.signals.map(s => [s.signal, s.reason])).toEqual([
      ['quickApiKey', 'First API key created 10 minutes after signup'],
      ['fastSpend', '400 credits spent in the first 24 hours'],
    ]);
  });

  describe('burst cohort', () => {
    const burst = (overrides: Partial<SignupDomainReview> = {}): SignupDomainReview => ({
      domain: 'example.net',
      status: 'held_pending_review',
      reason: SIGNUP_BURST_HOLD_REASONS.generated,
      triggeredAt: new Date('2026-10-20T12:00:00Z'),
      cohortUserIds: ['u1', 'u2'],
      sampleEmails: [],
      signupCount: 2,
      ...overrides,
    });
    const burstSignal = async (review: SignupDomainReview | null, user: Record<string, unknown> = {}) => {
      const { adapters, stored, findReview } = setup({ review, user: { email: 'merlin@a.example.net', ...user } });
      await refreshSignupRiskScore('u1', adapters);
      return { flagged: !!stored()?.signals.some(s => s.signal === 'burstCohort'), findReview };
    };

    it('flags an account in the cohort of a held burst, looked up by its registrable domain', async () => {
      const { flagged, findReview } = await burstSignal(burst());

      expect(flagged).toBe(true);
      expect(findReview).toHaveBeenCalledWith('example.net');
    });

    it('flags a later signup on the held domain', async () => {
      const { flagged } = await burstSignal(burst({ cohortUserIds: ['u2'] }), {
        createdAt: new Date('2026-10-20T13:00:00Z'),
      });

      expect(flagged).toBe(true);
    });

    it.each([
      ['an account from before the burst', burst({ cohortUserIds: ['u2'] })],
      ['a burst an admin released', burst({ status: 'released' })],
      ['a domain-reputation hold', burst({ reason: 'disposable-list' })],
      ['no hold on the domain', null],
    ])('leaves %s unflagged', async (_label, review) => {
      expect((await burstSignal(review)).flagged).toBe(false);
    });
  });

  describe('email subdomain', () => {
    it('counts signups on the email subdomain within the window either side of signup', async () => {
      const { adapters, countSignupsOnEmailHost, stored } = setup({
        user: { email: 'qzxkvwplt@Box.Example.net' },
        hostSignups: { total: 10, banned: 2 },
        firstKeyAt: new Date(SIGNED_UP.getTime() + 9 * 1000),
      });

      await refreshSignupRiskScore('u1', adapters);

      expect(countSignupsOnEmailHost).toHaveBeenCalledWith(
        'box.example.net',
        new Date('2026-10-19T10:00:00Z'),
        new Date('2026-10-21T10:00:00Z')
      );
      expect(stored()?.signals.map(s => s.signal)).toEqual([
        'emailSubdomainBurst',
        'bannedEmailSubdomainSibling',
        'instantApiKey',
        'quickApiKey',
      ]);
      expect(stored()?.reviewState).toBe('pending');
    });

    it('uses the configured window', async () => {
      const { adapters, countSignupsOnEmailHost } = setup({
        user: { email: 'a@box.example.net' },
        settings: { signupRiskScoring: { emailSubdomainWindowHours: 4 } },
      });

      await refreshSignupRiskScore('u1', adapters);

      expect(countSignupsOnEmailHost).toHaveBeenCalledWith(
        'box.example.net',
        new Date('2026-10-20T06:00:00Z'),
        new Date('2026-10-20T14:00:00Z')
      );
    });

    it('skips the lookup for an email on a bare registrable domain', async () => {
      const { adapters, countSignupsOnEmailHost, stored } = setup({ hostSignups: { total: 50, banned: 5 } });

      await refreshSignupRiskScore('u1', adapters);

      expect(countSignupsOnEmailHost).not.toHaveBeenCalled();
      expect(stored()).toMatchObject({ score: 0, reviewState: 'none' });
    });
  });

  it('reads the datacenter flag from the signup metadata', async () => {
    const { adapters, stored } = setup({ user: { signupMeta: { isDatacenter: true } } });

    await refreshSignupRiskScore('u1', adapters);

    expect(stored()?.signals.map(s => s.signal)).toEqual(['datacenterNetwork']);
  });

  it('reads the edge labels from the signup metadata once their weights are set', async () => {
    const signupMeta = { wafAnonIp: true, wafBotSignal: true };
    const weighted = setup({
      user: { signupMeta },
      settings: { signupRiskScoring: JSON.stringify({ weights: { wafAnonIp: 12, wafBotSignal: 18 } }) },
    });
    await refreshSignupRiskScore('u1', weighted.adapters);
    expect(weighted.stored()).toMatchObject({ score: 30, reviewState: 'none' });
    expect(weighted.stored()?.signals.map(s => s.signal)).toEqual(['wafAnonIp', 'wafBotSignal']);

    invalidateSettingsCache();
    const unweighted = setup({ user: { signupMeta } });
    await refreshSignupRiskScore('u1', unweighted.adapters);
    expect(unweighted.stored()).toMatchObject({ score: 0, signals: [] });
  });

  it.each([
    ['a disposable domain', 'someone@mailinator.com', {}],
    ['an admin-blocked domain', 'someone@blocked.example', { blockedEmailDomains: ['blocked.example'] }],
    [
      'a disposable domain with the disposable block turned off',
      'someone@mailinator.com',
      { blockDisposableEmails: false },
    ],
  ])('counts %s as a risky domain', async (_label, email, settings) => {
    const { adapters, stored } = setup({ user: { email }, settings });

    await refreshSignupRiskScore('u1', adapters);

    expect(stored()?.signals.map(s => s.signal)).toEqual(['riskyDomain']);
  });

  it('proposes pending at the review threshold, using the stored scoring setting', async () => {
    const { adapters, stored } = setup({
      user: { email: 'someone@mailinator.com', signupMeta: { isDatacenter: true } },
      settings: {
        signupRiskScoring: JSON.stringify({ reviewThreshold: WEIGHTS.riskyDomain + WEIGHTS.datacenterNetwork }),
      },
    });

    await refreshSignupRiskScore('u1', adapters);

    expect(stored()).toMatchObject({ score: WEIGHTS.riskyDomain + WEIGHTS.datacenterNetwork, reviewState: 'pending' });
  });

  it('proposes pending below the threshold while the signup grant policy holds the tranche for review', async () => {
    const grant = { stage: 'signup', signupCredits: 500, unlockCredits: 500, creditsReleased: 0 };
    const { adapters, stored } = setup({
      user: { signupGrant: grant, signupGrantAssessment: { band: 'review', status: 'evaluated' } },
    });

    await refreshSignupRiskScore('u1', adapters);

    expect(stored()).toMatchObject({ score: 0, reviewState: 'pending', reviewCause: 'grant_hold' });
  });

  it('names no grant cause when the score needs review as well', async () => {
    const grant = { stage: 'signup', signupCredits: 500, unlockCredits: 500, creditsReleased: 0 };
    const { adapters, stored } = setup({
      user: {
        email: 'someone@mailinator.com',
        signupGrant: grant,
        signupGrantAssessment: { band: 'review', status: 'evaluated' },
      },
      settings: { signupRiskScoring: JSON.stringify({ reviewThreshold: WEIGHTS.riskyDomain }) },
    });

    await refreshSignupRiskScore('u1', adapters);

    expect(stored()?.reviewState).toBe('pending');
    expect(stored()).not.toHaveProperty('reviewCause');
  });

  it('leaves state none once the held tranche has been paid', async () => {
    const grant = { stage: 'signup', signupCredits: 500, unlockCredits: 500, creditsReleased: 500 };
    const { adapters, stored } = setup({
      user: { signupGrant: grant, signupGrantAssessment: { band: 'review', status: 'evaluated' } },
    });

    await refreshSignupRiskScore('u1', adapters);

    expect(stored()?.reviewState).toBe('none');
  });

  it('scores an account with no email without a domain signal', async () => {
    const { adapters, stored } = setup({ user: { email: null } });

    await refreshSignupRiskScore('u1', adapters);

    expect(stored()).toMatchObject({ score: 0, reviewState: 'none' });
  });

  it('does nothing for a user that no longer exists', async () => {
    const { adapters, setRiskScore } = setup();

    await refreshSignupRiskScore('gone', adapters);

    expect(setRiskScore).not.toHaveBeenCalled();
  });

  it('logs a failure at warn and never throws', async () => {
    const { adapters, setRiskScore, warn } = setup();
    setRiskScore.mockRejectedValueOnce(new Error('write failed'));

    await expect(refreshSignupRiskScore('u1', adapters)).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith('Signup risk score refresh failed', { userId: 'u1', error: 'write failed' });
  });
});

describe('emailSubdomainHost', () => {
  it.each([
    ['a@box.example.net', 'box.example.net'],
    ['a@Inner.Box.Example.COM.', 'inner.box.example.com'],
    ['a@dept.example.co.uk', 'dept.example.co.uk'],
  ])('returns the subdomain host of %s', (email, host) => expect(emailSubdomainHost(email)).toBe(host));

  it.each(['a@example.com', 'a@example.co.uk', 'a@localhost', 'no-at-sign', ''])('returns null for %j', email =>
    expect(emailSubdomainHost(email)).toBeNull()
  );
});
