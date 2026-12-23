/**
 * CloudWatch namespace and metric names for voice metrics. The hold sweep ones are emitted by
 * apps/workers/src/cron/voiceHoldSweep.ts; the voiceStaleHoldsSettled and voiceHoldSweepFailures
 * alarms in infra/alarms.ts watch them. CallRefusedAtCapacity is emitted by
 * packages/server-utils/src/voice/voiceCallCapacity.ts (dimension Pool: all | free).
 *
 * Plan minutes (dimension Stage), published by the hold sweep each run: ActiveCalls (open voice
 * holds), PlanMinutesUsedPercent (only while plan minutes are set), and the 0/1 flags
 * PlanMinutesOverWarn and FreeVoicePaused, which the voicePlanMinutesWarning and voiceFreeTierPaused
 * alarms watch, so the thresholds live in admin settings rather than in the alarms. ConnectedSeconds
 * (dimensions Stage, Tier: free | paid) is emitted per settled call by
 * packages/server-utils/src/voice/voicePlanUsage.ts.
 *
 * Renaming a value starts a new CloudWatch series and orphans the existing history.
 */
export const VOICE_NAMESPACE = 'Lumina5/Voice';

export const VOICE_METRICS = {
  HoldSweepSettled: 'HoldSweepSettled',
  HoldSweepFailed: 'HoldSweepFailed',
  CallRefusedAtCapacity: 'CallRefusedAtCapacity',
  ConnectedSeconds: 'ConnectedSeconds',
  ActiveCalls: 'ActiveCalls',
  PlanMinutesUsedPercent: 'PlanMinutesUsedPercent',
  PlanMinutesOverWarn: 'PlanMinutesOverWarn',
  FreeVoicePaused: 'FreeVoicePaused',
} as const;

export type VoiceMetricName = (typeof VOICE_METRICS)[keyof typeof VOICE_METRICS];
