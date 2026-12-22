import { describe, expect, it } from 'vitest';
import { computePoolMaxCredits, GearPromotion } from './GearPromotionModel';

describe('computePoolMaxCredits', () => {
  it('covers every recipient when no first-N limit is set', () => {
    expect(computePoolMaxCredits({ amount: 250, recipients: 2_400 })).toBe(600_000);
  });

  it('covers only the first N people when that is fewer than the recipients', () => {
    expect(computePoolMaxCredits({ amount: 100, recipients: 2_400, maxClaims: 500 })).toBe(50_000);
    expect(computePoolMaxCredits({ amount: 100, recipients: 300, maxClaims: 500 })).toBe(30_000);
  });

  it('has no audience ceiling, and never computes a zero cap', () => {
    expect(computePoolMaxCredits({ amount: 1_000, recipients: 1_000_000 })).toBe(1_000_000_000);
    expect(computePoolMaxCredits({ amount: 250, recipients: 0 })).toBe(250);
  });
});

describe('GearPromotion timeZone', () => {
  const base = {
    key: 'voice-dec',
    campaignRef: { channel: 'email', id: 'job-1' },
    trigger: { kind: 'action', action: 'b4m.voice.session_completed', params: {} },
    reward: { kind: 'credits', amount: 500 },
    pool: { maxClaims: null, recipients: 0, maxCredits: 0 },
    startsAt: new Date('2026-12-14T18:00:00Z'),
    endsAt: new Date('2026-12-21T18:00:00Z'),
  };
  const zoneError = (timeZone?: string) =>
    new GearPromotion({ ...base, ...(timeZone === undefined ? {} : { timeZone }) }).validateSync()?.errors.timeZone;

  it('stores no zone when none is given, so the row reads as the legacy default', () => {
    expect(zoneError()).toBeUndefined();
    expect(new GearPromotion(base).timeZone).toBeUndefined();
  });

  it('accepts an IANA zone and refuses one Intl does not know or in the wrong case', () => {
    expect(zoneError('America/New_York')).toBeUndefined();
    expect(zoneError('Mars/Base')).toBeDefined();
    expect(zoneError('utc')).toBeDefined();
  });
});
