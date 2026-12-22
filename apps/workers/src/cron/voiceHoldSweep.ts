/**
 * Settles voice credit holds no client ever ended: a closed tab, a crashed browser, or a failed
 * connect on a client that never called the end endpoint. Without it such a hold keeps the whole
 * up-front reservation and the session keeps counting against the concurrent-call cap.
 *
 * Bills an agent call from the provider's record of it while the run's lookup budget lasts
 * (VOICE_HOLD_SWEEP_LOOKUP_BUDGET_MS), otherwise connected time up to the call's last sign of life
 * (voiceLastActivityAt: client heartbeats and provider turns), capped at the hold; a call that
 * never connected costs nothing. A realtime hold stays open for its whole call, so it is only
 * stale past the realtime hold's own window; it keeps at least what its responses billed and pays
 * the open-time floor up to the sweep (capped at the hold's window), since its activity markers
 * come only from the client. Settles through settleVoiceHold, the same claim-then-refund rule as
 * the end endpoint, so a concurrent end and a second sweep run are both no-ops. Every settlement
 * writes one voice_hold_settled line.
 *
 * The hosted handler publishes each run's settled and failed counts, which the
 * voiceStaleHoldsSettled and voiceHoldSweepFailures alarms in infra/alarms.ts watch. The
 * self-host twin calls runVoiceHoldSweep directly, so it never waits on a CloudWatch it lacks.
 *
 * Schedule: rate(5 minutes).
 */
import { StandardUnit } from '@aws-sdk/client-cloudwatch';
import { connectDB, sessionRepository } from '@bike4mind/database';
import { VOICE_METRICS, VOICE_NAMESPACE } from '@bike4mind/infra';
import { Logger } from '@bike4mind/observability';
import { withCronHeartbeat } from '@bike4mind/server-utils/status/cronHeartbeat';
import { emitMetrics } from '@bike4mind/server-utils/utils/cloudwatch';
import { Config } from '@bike4mind/server-utils/utils/config';
import { lastSeenAt, settleVoiceHold } from '@bike4mind/server-utils/voice/settleVoiceHold';
import { MAX_SESSION_SECONDS, REALTIME_VOICE_HOLD_SECONDS } from '@bike4mind/server-utils/voice/voiceSessionLimits';
import { VOICE_CALL_SLOT_SECONDS } from '@bike4mind/server-utils/voice/voiceCallCapacity';
import { readVoicePlanMinuteStatus } from '@bike4mind/server-utils/voice/voicePlanUsage';
import { Resource } from 'sst';
import { registerOrgAlertObserver } from '@bike4mind/server-utils/organizations/registerOrgAlertObserver';

registerOrgAlertObserver();

const logger = new Logger({ metadata: { service: 'voiceHoldSweep' } });

// Past the longest call plus the session token's own headroom, so a live call is never swept.
export const VOICE_HOLD_STALE_AFTER_MS = (MAX_SESSION_SECONDS + 10 * 60) * 1000;
// A realtime hold stays open for its whole call (it is billed per response), which may run this long.
export const REALTIME_VOICE_HOLD_STALE_AFTER_MS = (REALTIME_VOICE_HOLD_SECONDS + 10 * 60) * 1000;
// Per-run cap; a backlog drains over successive runs, oldest first.
export const VOICE_HOLD_SWEEP_LIMIT = 200;
// Run time the provider-record reads may use; past it the rest of the batch bills from connect beats.
// Keep well under the Lambda's 4-minute timeout (infra/cron.ts) so the run still reports its result.
export const VOICE_HOLD_SWEEP_LOOKUP_BUDGET_MS = 150_000;

export interface VoiceHoldSweepResult {
  candidates: number;
  settled: number;
  refundedCredits: number;
  alreadySettled: number;
  failed: number;
}

async function sweepVoiceHolds(now: Date = new Date()): Promise<VoiceHoldSweepResult> {
  const startedBefore = new Date(now.getTime() - VOICE_HOLD_STALE_AFTER_MS);
  const realtimeStartedBefore = new Date(now.getTime() - REALTIME_VOICE_HOLD_STALE_AFTER_MS);
  const holds = await sessionRepository.findStaleVoiceHolds(
    startedBefore,
    realtimeStartedBefore,
    VOICE_HOLD_SWEEP_LIMIT
  );
  const lookupDeadline = new Date(Date.now() + VOICE_HOLD_SWEEP_LOOKUP_BUDGET_MS);
  const result: VoiceHoldSweepResult = {
    candidates: holds.length,
    settled: 0,
    refundedCredits: 0,
    alreadySettled: 0,
    failed: 0,
  };

  for (const hold of holds) {
    try {
      const settlement = await settleVoiceHold(hold, lastSeenAt(hold), 'sweep', now, { lookupDeadline });
      if (!settlement.settled) {
        result.alreadySettled++;
        continue;
      }
      result.settled++;
      result.refundedCredits += settlement.refundedCredits;
    } catch (err) {
      result.failed++;
      logger.error('[voiceHoldSweep] failed to settle voice hold', { sessionId: hold.id, err });
    }
  }

  logger.info('[voiceHoldSweep] sweep complete', { ...result, capped: holds.length === VOICE_HOLD_SWEEP_LIMIT });
  return result;
}

export const runVoiceHoldSweep = withCronHeartbeat('voiceHoldSweep', sweepVoiceHolds);

/**
 * Publishes where the voice plan's agent minutes stand (voiceMetricSpecs.ts) and logs a crossed
 * threshold, once per sweep run. The 0/1 flags are computed against the admin thresholds here, so
 * the voicePlanMinutesWarning and voiceFreeTierPaused alarms (infra/alarms.ts) need no threshold of
 * their own. Never throws: a failed read must not fail the hold sweep.
 */
export async function publishVoicePlanMetrics(stage: string, now: Date = new Date()): Promise<void> {
  try {
    const [status, activeCalls] = await Promise.all([
      readVoicePlanMinuteStatus(now),
      // Same window as a call slot: a realtime hold older than that (it can run to
      // REALTIME_VOICE_HOLD_SECONDS) is not counted, so this can undercount long realtime calls.
      sessionRepository.countOpenVoiceHolds(new Date(now.getTime() - VOICE_CALL_SLOT_SECONDS * 1000)),
    ]);
    const dimensions = { Stage: stage };
    await emitMetrics(VOICE_NAMESPACE, [
      { name: VOICE_METRICS.ActiveCalls, value: activeCalls, dimensions, unit: StandardUnit.Count },
      { name: VOICE_METRICS.PlanMinutesOverWarn, value: status.overWarn ? 1 : 0, dimensions, unit: StandardUnit.Count },
      {
        name: VOICE_METRICS.FreeVoicePaused,
        value: status.freeVoicePaused ? 1 : 0,
        dimensions,
        unit: StandardUnit.Count,
      },
      // Unset plan minutes: no percent to report, rather than a misleading 0.
      ...(status.usedPercent === null
        ? []
        : [
            {
              name: VOICE_METRICS.PlanMinutesUsedPercent,
              value: status.usedPercent,
              dimensions,
              unit: StandardUnit.Percent,
            },
          ]),
    ]);
    const usage = {
      usedMinutes: Math.round(status.usedMinutes),
      planMinutes: status.planMinutes,
      usedPercent: status.usedPercent === null ? null : Math.round(status.usedPercent),
      warnPercent: status.warnPercent,
      pausePercent: status.pausePercent,
      activeCalls,
    };
    if (status.freeVoicePaused) {
      logger.warn('[voiceHoldSweep] voice plan minutes over the pause threshold; free voice paused', usage);
    } else if (status.overWarn) {
      logger.warn('[voiceHoldSweep] voice plan minutes over the warning threshold', usage);
    }
  } catch (err) {
    logger.error('[voiceHoldSweep] failed to publish voice plan metrics', { err });
  }
}

export async function handler(): Promise<VoiceHoldSweepResult> {
  const stage = Resource.App.stage;
  const publish = (settled: number, failed: number) =>
    emitMetrics(VOICE_NAMESPACE, [
      { name: VOICE_METRICS.HoldSweepSettled, value: settled, dimensions: { Stage: stage }, unit: StandardUnit.Count },
      { name: VOICE_METRICS.HoldSweepFailed, value: failed, dimensions: { Stage: stage }, unit: StandardUnit.Count },
    ]);

  let result: VoiceHoldSweepResult;
  try {
    await connectDB(Config.MONGODB_URI.replace('%STAGE%', stage));
    result = await runVoiceHoldSweep();
  } catch (err) {
    // A run that never reached the holds emits nothing otherwise, and notBreaching reads that as OK.
    await publish(0, 1);
    throw err;
  }
  await publish(result.settled, result.failed);
  // After the sweep, so the calls it just settled count toward the cycle's minutes.
  await publishVoicePlanMetrics(stage);
  return result;
}
