/**
 * The voice plan's agent minutes this cycle, and the automatic free-tier pause built on them.
 *
 * Minutes used come from our own usage records (one row per settled call, written by
 * settleVoiceHold.ts with the connected seconds), summed over the ElevenLabs billing cycle exactly as
 * the admin ElevenLabs usage view does (apps/client/pages/api/admin/elevenlabs-usage.ts). That needs no
 * provider call or key, and it moves as soon as a call settles. Calls still in progress are not in it
 * yet, so it trails the provider by at most the calls open right now.
 *
 * Readers: both voice session routes (refuseFreeVoiceWhenPlanLow) and the hold sweep, which publishes
 * the alarm metrics (apps/workers/src/cron/voiceHoldSweep.ts).
 */
import {
  ELEVENLABS_DEFAULT_DURATION_SECONDS,
  HTTPError,
  VOICE_FREE_PAUSED_ERROR_CODE,
  VOICE_FREE_PAUSED_MESSAGE,
  elevenLabsBillingCycle,
  settingsMap,
  summarizeElevenLabsPlanUsage,
  voicePlanMinuteStatus,
  type IUserDocument,
  type VoicePlanMinuteStatus,
} from '@bike4mind/common';
import { adminSettingsRepository } from '@bike4mind/database/models/infra/ops/AdminSettingsModel';
import { usageEventRepository } from '@bike4mind/database/models/billing/UsageEventModel';
import { userRepository } from '@bike4mind/database/models/auth/UserModel';
import { SCHEDULED_JOB_STAGES, VOICE_METRICS, VOICE_NAMESPACE } from '@bike4mind/infra';
import type { Logger } from '@bike4mind/observability';
import { getSettingsMap, getSettingsValue } from '@bike4mind/utils/settings';
import { recordUserLimitEvent } from '../billing/userLimitEvents';
import { resolveStage } from '../security/resolveStage';
import { emitMetric } from '../utils/cloudwatch';
import { isFreeVoiceCaller } from './voiceCallCapacity';

const PLAN_SETTINGS = [
  'elevenLabsPlanCycleStartDay',
  'elevenLabsPlanAgentMinutes',
  'elevenLabsMinutesWarnPercent',
  'elevenLabsFreeTierPausePercent',
] as const;
type PlanSetting = (typeof PLAN_SETTINGS)[number];

const planSetting = (key: PlanSetting, settings: Record<string, string>): number =>
  getSettingsValue(key, settings) ?? settingsMap[key].defaultValue ?? 0;

/** Reads the cycle's agent minutes and the thresholds fresh: one settings read and one usage aggregate. */
export async function readVoicePlanMinuteStatus(now: Date = new Date()): Promise<VoicePlanMinuteStatus> {
  const settings = await getSettingsMap(
    { adminSettings: adminSettingsRepository },
    { names: [...PLAN_SETTINGS], skipCache: true }
  );
  const thresholds = {
    planMinutes: planSetting('elevenLabsPlanAgentMinutes', settings),
    warnPercent: planSetting('elevenLabsMinutesWarnPercent', settings),
    pausePercent: planSetting('elevenLabsFreeTierPausePercent', settings),
  };
  // Nothing to compare against: skip the aggregate.
  if (thresholds.planMinutes <= 0) return voicePlanMinuteStatus({ usedMinutes: 0, ...thresholds });

  const startDay = planSetting('elevenLabsPlanCycleStartDay', settings);
  const cycle = elevenLabsBillingCycle(now, startDay);
  const rows = await usageEventRepository.providerUnitsBreakdown({
    provider: 'elevenlabs',
    ...cycle,
    defaultUnits: ELEVENLABS_DEFAULT_DURATION_SECONDS,
  });
  const summary = summarizeElevenLabsPlanUsage(rows, {
    cycle,
    startDay,
    monthlyCredits: 0,
    agentMinutes: thresholds.planMinutes,
  });
  return voicePlanMinuteStatus({ usedMinutes: summary.platform.agentMinutes, ...thresholds });
}

// ms. A call start reads the cached figure, so the aggregate runs at most once a minute per instance.
const STATUS_CACHE_TTL_MS = 60_000;
let statusCache: { value: VoicePlanMinuteStatus | null; expiresAt: number } | undefined;

/** Test-only: drop the in-process status cache between cases. */
export const __resetVoicePlanStatusCache = (): void => {
  statusCache = undefined;
};

/** The cached status, or null when it could not be read (fail open: the pause is a cost guard, not a gate). */
async function cachedVoicePlanMinuteStatus(logger: Logger): Promise<VoicePlanMinuteStatus | null> {
  const now = Date.now();
  if (statusCache && statusCache.expiresAt > now) return statusCache.value;
  let value: VoicePlanMinuteStatus | null = null;
  try {
    value = await readVoicePlanMinuteStatus(new Date(now));
  } catch (error) {
    // Cached below, so an outage costs one failed read (and one line) per TTL.
    logger.warn('[voice-plan] plan minute usage unavailable; not pausing free voice', {
      err: error instanceof Error ? error.message : String(error),
    });
  }
  statusCache = { value, expiresAt: now + STATUS_CACHE_TTL_MS };
  return value;
}

export const voiceFreePausedError = (): HTTPError => {
  const error = new HTTPError(403, VOICE_FREE_PAUSED_MESSAGE, { errorCode: VOICE_FREE_PAUSED_ERROR_CODE });
  // The pause doing its job, so errorHandler logs it at warn, not error.
  error.expected = true;
  return error;
};

/**
 * Refuses a free account's voice call start (403 voice_free_paused) while the cycle's agent minutes are
 * at or above `elevenLabsFreeTierPausePercent` of the plan. Paid accounts and admins pass. It lifts on
 * its own when the cycle rolls over or an admin raises the plan minutes or the threshold (or sets it
 * to 0), within the cache TTL. The entitlement read happens only while paused.
 *
 * Callers: apps/client/pages/api/voice/realtime/sessions.ts and
 * apps/client/pages/api/v1/voice/sessions/index.ts, before the platform call cap and any provider call.
 */
export async function refuseFreeVoiceWhenPlanLow(params: {
  user: IUserDocument;
  logger: Logger;
  route: 'realtime' | 'v2';
}): Promise<void> {
  const { user, logger, route } = params;
  const status = await cachedVoicePlanMinuteStatus(logger);
  if (!status?.freeVoicePaused) return;
  // An entitlement outage lets the call through rather than refusing paid accounts.
  if (!(await isFreeVoiceCaller(user, logger, { onReadFailure: 'paid' }))) return;
  logger.warn('[voice-plan] free voice call refused: plan minutes over the pause threshold', {
    route,
    userId: user.id,
    usedMinutes: Math.round(status.usedMinutes),
    planMinutes: status.planMinutes,
    pausePercent: status.pausePercent,
  });
  await recordUserLimitEvent({ userId: user.id, kind: 'voice_free_paused' });
  throw voiceFreePausedError();
}

/**
 * Emits a settled call's connected seconds (Lumina5/Voice ConnectedSeconds, dimensions Stage and
 * Tier: free | paid), so free-tier minutes can be told apart from paid ones. Only on the long-lived
 * stages (SCHEDULED_JOB_STAGES), so previews add no metric series. Never throws: the call is already
 * settled. Caller: settleVoiceHold.ts, after the usage row is recorded.
 */
export async function emitVoiceConnectedSeconds(
  userId: string,
  connectedSeconds: number,
  logger: Logger
): Promise<void> {
  const stage = resolveStage();
  if (connectedSeconds <= 0 || !SCHEDULED_JOB_STAGES.includes(stage)) return;
  try {
    const user = await userRepository.findById(userId);
    // A deleted caller has no plan left to read; count the minutes as free, the tier the pause guards.
    const tier = !user || (await isFreeVoiceCaller(user, logger)) ? 'free' : 'paid';
    await emitMetric(
      VOICE_NAMESPACE,
      VOICE_METRICS.ConnectedSeconds,
      connectedSeconds,
      { Stage: stage, Tier: tier },
      'Seconds'
    );
  } catch (error) {
    logger.warn('[voice-plan] could not emit connected seconds', {
      userId,
      err: error instanceof Error ? error.message : String(error),
    });
  }
}
