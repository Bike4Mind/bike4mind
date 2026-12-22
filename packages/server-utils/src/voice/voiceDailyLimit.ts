/**
 * The free tier's daily voice limit: `freeTierDailyVoiceMinutes` of connected call time per UTC day.
 *
 * Usage is finished calls (VoiceCallModel.ts) plus the time open calls have run so far. A call in
 * progress is never cut, so a day can end over the limit by the calls that were open when it was reached.
 */
import {
  TooManyRequestsError,
  VOICE_FREE_DAILY_LIMIT_ERROR_CODE,
  voiceFreeDailyLimitMessage,
  type IUserDocument,
} from '@bike4mind/common';
import { sessionRepository } from '@bike4mind/database/models/auth/SessionModel';
import { voiceCallRepository } from '@bike4mind/database/models/billing/VoiceCallModel';
import type { Logger } from '@bike4mind/observability';
import { isFreeTierCapUser, utcMidnight } from '../billing/freeTierDailyCapGate';
import type { ActiveSubscriptionsRequest } from '../entitlements/activeSubscriptions';
import { agentBillingStart } from './settleVoiceHold';
import { VOICE_CALL_SLOT_SECONDS } from './voiceCallCapacity';
import { MAX_SESSION_SECONDS } from './voiceSessionLimits';

const DAY_MS = 24 * 60 * 60 * 1000;

type OpenHold = Awaited<ReturnType<typeof sessionRepository.findOpenAgentVoiceHoldsByUserId>>[number];

/** Seconds an open call has been connected since `since`, on the same start its settlement bills from. */
function openCallSeconds(hold: OpenHold, since: Date, now: Date): number {
  const start = agentBillingStart(hold.voiceConnectedAt, hold.voiceConnectBy);
  if (!start) return 0;
  // Past the slot lifetime the call cannot still be running: nobody ended it, so it stopped when last seen.
  const mayBeRunning = now.getTime() - hold.voiceSessionStartedAt.getTime() < VOICE_CALL_SLOT_SECONDS * 1000;
  const lastSeen = hold.voiceLastActivityAt ?? hold.voiceConnectedAt ?? hold.voiceSessionStartedAt;
  const end = Math.min((mayBeRunning ? now : lastSeen).getTime(), start.getTime() + MAX_SESSION_SECONDS * 1000);
  return Math.max(0, end - Math.max(start.getTime(), since.getTime())) / 1000;
}

async function voiceSecondsUsedSince(userId: string, since: Date, now: Date): Promise<number> {
  // Finished first: a call that settles between the two reads is then missed, never counted twice.
  const finished = await voiceCallRepository.sumConnectedSecondsSince(userId, 'elevenlabs', since);
  const open = await sessionRepository.findOpenAgentVoiceHoldsByUserId(
    userId,
    new Date(since.getTime() - VOICE_CALL_SLOT_SECONDS * 1000)
  );
  return open.reduce((total, hold) => total + openCallSeconds(hold, since, now), finished);
}

/**
 * Refuses a free account's voice call start (429 voice_free_daily_limit, Retry-After the next UTC
 * midnight) once it has used `limitMinutes` today. Paid accounts, admins and developers pass. No-op at
 * 0, and while credits are not enforced: such calls leave no usage records. Fails open on a read error.
 *
 * Callers: apps/client/pages/api/voice/realtime/sessions.ts and
 * apps/client/pages/api/v1/voice/sessions/index.ts, before any provider call or credit hold.
 */
export async function refuseFreeVoiceOverDailyLimit(params: {
  user: IUserDocument;
  /** Request memo for the tier lookup, so it reuses the request's subscription reads. */
  req?: ActiveSubscriptionsRequest;
  limitMinutes: number;
  enforceCredits: boolean;
  logger: Logger;
  route: 'realtime' | 'v2';
  now?: Date;
}): Promise<void> {
  const { user, req, limitMinutes, enforceCredits, logger, route, now = new Date() } = params;
  if (!enforceCredits || limitMinutes <= 0) return;
  const startOfDay = utcMidnight(now);
  let usedSeconds: number;
  try {
    usedSeconds = await voiceSecondsUsedSince(user.id, startOfDay, now);
    if (usedSeconds < limitMinutes * 60) return;
    if (!(await isFreeTierCapUser(user, req, { strict: true }))) return;
  } catch (error) {
    logger.warn('[voice-daily-limit] usage or plan unavailable; admitting the call', {
      route,
      userId: user.id,
      err: error instanceof Error ? error.message : String(error),
    });
    return;
  }
  logger.info('[voice-daily-limit] free voice call refused: daily minutes used', {
    route,
    userId: user.id,
    usedSeconds: Math.round(usedSeconds),
    limitMinutes,
  });
  throw new TooManyRequestsError(voiceFreeDailyLimitMessage(limitMinutes), {
    errorCode: VOICE_FREE_DAILY_LIMIT_ERROR_CODE,
    retryAfter: Math.ceil((startOfDay.getTime() + DAY_MS - now.getTime()) / 1000),
  });
}
