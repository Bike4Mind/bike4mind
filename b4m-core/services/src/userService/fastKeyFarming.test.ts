import { describe, expect, it } from 'vitest';
import {
  FAST_KEY_FARMING_THRESHOLDS,
  evaluateFastKeyCorroboration,
  evaluateFastKeyFarming,
  type FastKeyCorroborationFacts,
  type FastKeyFarmingFacts,
} from './fastKeyFarming';

const SIGNED_UP = new Date('2026-12-08T10:00:00Z');
const after = (minutes: number) => new Date(SIGNED_UP.getTime() + minutes * 60_000);
const { mfaWithinMinutes, keyWithinMinutes } = FAST_KEY_FARMING_THRESHOLDS;

const farming: FastKeyFarmingFacts = {
  signedUpAt: SIGNED_UP,
  selfServeFree: true,
  mfaEnrolledAt: after(3),
  firstApiKeyAt: after(4),
  nonApiUsageEvents: 0,
};

describe('evaluateFastKeyFarming', () => {
  it('fires on 2FA and a key soon after signup with no usage outside the API', () => {
    expect(evaluateFastKeyFarming(farming)).toEqual({
      triggered: true,
      minutesToMfa: 3,
      minutesToKey: 4,
      explanation: expect.stringContaining('no usage outside the API'),
    });
  });

  it('fires exactly at both thresholds, not a minute past either', () => {
    const atLimits = { ...farming, mfaEnrolledAt: after(mfaWithinMinutes), firstApiKeyAt: after(keyWithinMinutes) };
    expect(evaluateFastKeyFarming(atLimits).triggered).toBe(true);
    expect(evaluateFastKeyFarming({ ...atLimits, mfaEnrolledAt: after(mfaWithinMinutes + 1) }).triggered).toBe(false);
    expect(evaluateFastKeyFarming({ ...atLimits, firstApiKeyAt: after(keyWithinMinutes + 1) }).triggered).toBe(false);
  });

  it.each([
    ['a paid or organization account', { selfServeFree: false }, 'Not a self-serve free account'],
    ['no 2FA', { mfaEnrolledAt: null }, '2FA not enrolled'],
    ['no API key', { firstApiKeyAt: null }, 'No API key created'],
    ['any usage outside the API', { nonApiUsageEvents: 1 }, '1 usage events outside the API'],
  ] as const)('does not fire with %s', (_case, change, explanation) => {
    expect(evaluateFastKeyFarming({ ...farming, ...change })).toMatchObject({ triggered: false, explanation });
  });

  it('uses the thresholds it is given', () => {
    const strict = { mfaWithinMinutes: 2, keyWithinMinutes: 2 };
    expect(evaluateFastKeyFarming(farming, strict).triggered).toBe(false);
  });
});

describe('evaluateFastKeyCorroboration', () => {
  const DAY_MINUTES = 24 * 60;
  const NOW = after(4 * DAY_MINUTES);
  const api = (minute: number, credits = 0) => ({ at: after(minute), credits, apiEvents: 1, nonApiEvents: 0 });
  const web = (minute: number) => ({ at: after(minute), credits: 0, apiEvents: 0, nonApiEvents: 1 });
  const account = (overrides: Partial<FastKeyCorroborationFacts> = {}): FastKeyCorroborationFacts => ({
    signedUpAt: SIGNED_UP,
    linkDetectors: [],
    sameMailboxAccounts: 0,
    grant: { creditsReleased: 1000, inviteBonusPaid: 0 },
    paying: false,
    usage: [],
    ...overrides,
  });
  const signals = (overrides: Partial<FastKeyCorroborationFacts>, now = NOW) =>
    evaluateFastKeyCorroboration(account(overrides), now).signals;

  it('is not corroborated by an idle account or modest API use', () => {
    expect(evaluateFastKeyCorroboration(account(), NOW)).toMatchObject({ corroborated: false, signals: [] });
    expect(signals({ usage: [api(10, 100), api(500, 100)] })).toEqual([]);
  });

  it('is corroborated by a linking detector or a shared mailbox, naming each', () => {
    const linked = evaluateFastKeyCorroboration(
      account({ linkDetectors: ['accountCampaign'], sameMailboxAccounts: 2 }),
      NOW
    );
    expect(linked).toMatchObject({ corroborated: true, signals: ['link'], linkKinds: 2 });
    expect(linked.explanation).toContain('account campaign, same mailbox');
    expect(signals({ sameMailboxAccounts: 1 })).toEqual(['link']);
  });

  describe('spend beyond the signup grants', () => {
    // Spread out so no hour holds a burst, with web use so no API-only signal holds.
    const spread = (total: number) => [...[0, 1, 2, 3].map(n => api(n * 120, total / 4)), web(600)];

    it('needs more than the released grant and invite bonus together', () => {
      const grant = { creditsReleased: 1000, inviteBonusPaid: 200 };
      expect(signals({ grant, usage: spread(1200) })).toEqual([]);
      const beyond = evaluateFastKeyCorroboration(account({ grant, usage: spread(1500) }), NOW);
      expect(beyond).toMatchObject({ signals: ['spendBeyondGrants'], spendGrantShare: 1.25 });
      expect(beyond.explanation).toBe('Backed by: spent 1500 credits against 1200 granted at signup');
      expect(signals({ grant, usage: spread(1204) })).toEqual(['spendBeyondGrants']);
    });

    it('does not hold for a paying account or one that has no signup grant record', () => {
      expect(
        signals({ usage: spread(4000), paying: true, grant: { creditsReleased: 1500, inviteBonusPaid: 0 } })
      ).not.toContain('spendBeyondGrants');
      expect(signals({ usage: spread(4000), grant: null })).toEqual([]);
    });
  });

  describe('API-only spend at any pace', () => {
    // Two halves two hours apart, so no hour holds a burst.
    const halves = (total: number) => [api(10, total / 2), api(130, total / 2)];

    it('holds at 80% of the signup grants, invite bonus included', () => {
      const result = evaluateFastKeyCorroboration(account({ usage: halves(800) }), NOW);
      expect(result.signals).toEqual(['apiOnlySpend']);
      expect(result.explanation).toBe('Backed by: spent 80% of its signup grants, only through the API');
      expect(signals({ usage: halves(798) })).toEqual([]);

      const grant = { creditsReleased: 1000, inviteBonusPaid: 200 };
      expect(signals({ grant, usage: halves(960) })).toEqual(['apiOnlySpend']);
      expect(signals({ grant, usage: halves(958) })).toEqual([]);
    });

    it('does not hold with usage outside the API, for a paying account, or without a grant to measure', () => {
      const usage = halves(1000);
      expect(signals({ usage: [...usage, web(600)] })).toEqual([]);
      expect(signals({ usage, paying: true })).toEqual([]);
      expect(signals({ usage, grant: null })).toEqual([]);
      expect(signals({ usage: [], grant: { creditsReleased: 0, inviteBonusPaid: 0 } })).toEqual([]);
    });
  });

  describe('API-only burst', () => {
    it('holds at 60% of the released grant within 60 minutes, across clock hours', () => {
      expect(signals({ usage: [api(50, 300), api(109, 300)] })).toEqual(['apiOnlyBurst']);
      expect(signals({ usage: [api(50, 300), api(109, 299)] })).toEqual([]);
      expect(signals({ usage: [api(50, 300), api(110, 300)] })).toEqual([]);
    });

    it('finds a burst that starts after earlier spend', () => {
      const result = evaluateFastKeyCorroboration(account({ usage: [api(0, 100), api(300, 400), api(320, 250)] }), NOW);
      expect(result.signals).toEqual(['apiOnlyBurst']);
      expect(result.peakBurstGrantShare).toBeCloseTo(0.65);
      expect(result.explanation).toBe(
        'Backed by: spent 65% of its released grant within 60 minutes, only through the API'
      );
    });

    it('is a share of the released grant alone, and needs one', () => {
      const usage = [api(10, 700)];
      expect(signals({ usage, grant: { creditsReleased: 1000, inviteBonusPaid: 500 } })).toEqual(['apiOnlyBurst']);
      expect(
        evaluateFastKeyCorroboration(
          account({ usage: [api(10, 1)], grant: { creditsReleased: 0, inviteBonusPaid: 100 } }),
          NOW
        )
      ).toMatchObject({ signals: [], peakBurstGrantShare: null });
    });
  });

  describe('sustained API-only use', () => {
    const dailyUse = (credits: number) => [0, 1, 2].map(day => api(day * DAY_MINUTES + 10, credits));
    const daily = dailyUse(40);

    it('holds with API use on each of the first three days once the account is 72 hours old', () => {
      const sustained = evaluateFastKeyCorroboration(account({ usage: daily }), after(3 * DAY_MINUTES));
      expect(sustained.signals).toEqual(['sustainedApiOnly']);
      expect(sustained.explanation).toBe('Backed by: used only the API, on each of its first 3 days');
      expect(signals({ usage: daily }, after(3 * DAY_MINUTES - 1))).toEqual([]);
    });

    it('counts use in the signup minute, whose row starts before signup, as the first day', () => {
      expect(signals({ usage: [api(-0.5), ...daily] })).toEqual(['sustainedApiOnly']);
    });

    it('needs a tenth of the signup grants spent, when there is a grant to measure', () => {
      const grant = { creditsReleased: 900, inviteBonusPaid: 300 };
      expect(signals({ grant, usage: dailyUse(40) })).toEqual(['sustainedApiOnly']);
      expect(signals({ grant, usage: dailyUse(39) })).toEqual([]);
      expect(signals({ grant: null, usage: dailyUse(1) })).toEqual(['sustainedApiOnly']);
    });

    it('does not hold with a day missing, even when used later', () => {
      expect(signals({ usage: [daily[0], daily[1], api(3 * DAY_MINUTES + 10, 40)] })).toEqual([]);
    });
  });

  it('drops the API-only signals on one event outside the API, but not a link', () => {
    const usage = [api(10, 700), api(DAY_MINUTES + 10), api(2 * DAY_MINUTES + 10)];
    expect(signals({ usage })).toEqual(['apiOnlyBurst', 'sustainedApiOnly']);

    const mixed = evaluateFastKeyCorroboration(
      account({ usage: [...usage, web(3 * DAY_MINUTES)], linkDetectors: ['signupNetworkBurst'] }),
      NOW
    );
    expect(mixed).toMatchObject({ signals: ['link'], nonApiUsageEvents: 1 });
  });
});
