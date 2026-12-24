import { describe, expect, it } from 'vitest';
import { voiceFreeDailyLimitMessage, voicePlanMinuteStatus } from './voicePlanMinutes';

const status = (usedMinutes: number, overrides: Partial<Parameters<typeof voicePlanMinuteStatus>[0]> = {}) =>
  voicePlanMinuteStatus({ usedMinutes, planMinutes: 200, warnPercent: 70, pausePercent: 90, ...overrides });

describe('voiceFreeDailyLimitMessage', () => {
  it('names one minute in the singular and any other limit in the plural', () => {
    expect(voiceFreeDailyLimitMessage(1)).toBe("You've used today's 1 free voice minute. It resets at 00:00 UTC.");
    expect(voiceFreeDailyLimitMessage(2)).toBe("You've used today's 2 free voice minutes. They reset at 00:00 UTC.");
  });
});

describe('voicePlanMinuteStatus', () => {
  it('is neither warning nor paused below the warn threshold', () => {
    expect(status(100)).toMatchObject({ usedPercent: 50, overWarn: false, freeVoicePaused: false });
  });

  it('warns from exactly the warn threshold', () => {
    expect(status(139.9)).toMatchObject({ overWarn: false });
    expect(status(140)).toMatchObject({ usedPercent: 70, overWarn: true, freeVoicePaused: false });
  });

  it('pauses free voice from exactly the pause threshold, still warning', () => {
    expect(status(179.9)).toMatchObject({ freeVoicePaused: false });
    expect(status(180)).toMatchObject({ usedPercent: 90, overWarn: true, freeVoicePaused: true });
  });

  it('keeps counting past 100% so burst minutes stay visible', () => {
    expect(status(300).usedPercent).toBe(150);
  });

  it('turns each threshold off at 0', () => {
    expect(status(199, { warnPercent: 0 })).toMatchObject({ overWarn: false, freeVoicePaused: true });
    expect(status(199, { pausePercent: 0 })).toMatchObject({ overWarn: true, freeVoicePaused: false });
  });

  it('turns both off while the plan minutes are unset', () => {
    expect(status(5000, { planMinutes: 0 })).toMatchObject({
      usedPercent: null,
      overWarn: false,
      freeVoicePaused: false,
    });
  });

  it('lifts the pause when the plan minutes are raised', () => {
    expect(status(180, { planMinutes: 1000 })).toMatchObject({ usedPercent: 18, freeVoicePaused: false });
  });
});
