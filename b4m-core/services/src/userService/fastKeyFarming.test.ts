import { describe, expect, it } from 'vitest';
import { FAST_KEY_FARMING_THRESHOLDS, evaluateFastKeyFarming, type FastKeyFarmingFacts } from './fastKeyFarming';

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
