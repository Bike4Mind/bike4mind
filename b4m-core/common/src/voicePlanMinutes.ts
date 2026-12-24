import type { ElevenLabsPlanUsage } from './elevenLabsPlanUsage';

// The 403 voice_free_paused text. It lifts when the plan cycle rolls over, which need not be a calendar month.
export const VOICE_FREE_PAUSED_MESSAGE = 'Voice is paused for free accounts for now. Upgrade to keep talking.';

/** The 429 voice_free_daily_limit text; `limitMinutes` is the freeTierDailyVoiceMinutes setting. */
export const voiceFreeDailyLimitMessage = (limitMinutes: number): string =>
  limitMinutes === 1
    ? "You've used today's 1 free voice minute. It resets at 00:00 UTC."
    : `You've used today's ${limitMinutes} free voice minutes. They reset at 00:00 UTC.`;

/**
 * Where the voice plan's agent minutes stand this cycle against the admin thresholds
 * (`elevenLabsMinutesWarnPercent`, `elevenLabsFreeTierPausePercent`). Shared by the free-tier pause
 * (packages/server-utils/src/voice/voicePlanUsage.ts), the hold sweep that publishes the alarm metrics
 * (apps/workers/src/cron/voiceHoldSweep.ts) and the admin ElevenLabs usage view, so all three agree.
 */
export type VoicePlanMinuteStatus = {
  usedMinutes: number;
  /** The plan's agent minutes per cycle; 0 means unset, which turns both thresholds off. */
  planMinutes: number;
  /** Share of the plan used, 0-100+ (not capped: burst minutes can take it past 100); null when the plan is unset. */
  usedPercent: number | null;
  warnPercent: number;
  pausePercent: number;
  overWarn: boolean;
  freeVoicePaused: boolean;
};

export type VoicePlanMinuteInputs = {
  usedMinutes: number;
  planMinutes: number;
  /** 0 turns the warning off. */
  warnPercent: number;
  /** 0 turns the free-tier pause off. */
  pausePercent: number;
};

const reached = (usedPercent: number | null, thresholdPercent: number): boolean =>
  usedPercent !== null && thresholdPercent > 0 && usedPercent >= thresholdPercent;

export function voicePlanMinuteStatus(inputs: VoicePlanMinuteInputs): VoicePlanMinuteStatus {
  const { usedMinutes, planMinutes, warnPercent, pausePercent } = inputs;
  const usedPercent = planMinutes > 0 ? (usedMinutes / planMinutes) * 100 : null;
  return {
    usedMinutes,
    planMinutes,
    usedPercent,
    warnPercent,
    pausePercent,
    overWarn: reached(usedPercent, warnPercent),
    freeVoicePaused: reached(usedPercent, pausePercent),
  };
}

/** The voice plan figures the admin ElevenLabs usage view adds to the cycle summary. */
export type ElevenLabsVoicePlanStatus = {
  minutes: VoicePlanMinuteStatus;
  /** Open voice holds right now; null for a past cycle. */
  activeCalls: number | null;
  /** Thresholds describe the cycle in progress only; a past cycle shows its usage without them. */
  currentCycle: boolean;
};

export type ElevenLabsUsageResponse = ElevenLabsPlanUsage & { voice: ElevenLabsVoicePlanStatus };
