/**
 * The free tier's daily voice limit (voiceFreeLimits.ts): minutes of connected call time per UTC day.
 *
 * Usage is every settled call (VoiceCallModel.ts) plus the time open calls have run so far. A call with
 * a provider conversation counts what ElevenLabs recorded for it, read again on each start until that
 * record is finished, so settling a hold does not end the call's count. Any other call (Voice v2, whose
 * turns stop once its hold settles) counts from its connect signal to its last sign of life. This
 * decides starts only: settleVoiceHold.ts bills on its own rules.
 *
 * A call in progress is never cut, so a day can end over the limit by the calls that were open when it
 * was reached.
 */
import {
  TooManyRequestsError,
  VOICE_FREE_DAILY_LIMIT_ERROR_CODE,
  limitConcurrency,
  voiceFreeDailyLimitMessage,
  type IUserDocument,
} from '@bike4mind/common';
import { sessionRepository } from '@bike4mind/database/models/auth/SessionModel';
import {
  voiceCallId,
  voiceCallRepository,
  type VoiceCallUsage,
} from '@bike4mind/database/models/billing/VoiceCallModel';
import type { Logger } from '@bike4mind/observability';
import { randomUUID } from 'node:crypto';
import { isFreeTierCapUser, utcMidnight } from '../billing/freeTierDailyCapGate';
import { recordUserLimitEvent } from '../billing/userLimitEvents';
import type { ActiveSubscriptionsRequest } from '../entitlements/activeSubscriptions';
import { ConflictError } from '../utils/errors';
import {
  isConversationFinished,
  lookUpConversation,
  readProviderConversation,
  type ProviderConversation,
  type ProviderConversationReader,
} from './providerConversation';
import { PROVIDER_LOOKUP_INTERACTIVE_TIMEOUT_MS, PROVIDER_LOOKUP_MIN_MS } from './settleVoiceHold';
import { MAX_CONCURRENT_VOICE_CALLS_PER_USER, voiceUserLimitError, type VoiceCallSlotStore } from './voiceCallCapacity';
import { capEstimatedCallEnd, MAX_SESSION_SECONDS, observedCallEnd } from './voiceSessionLimits';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * How long after a call settles its provider record may still change: room for a late connect and the
 * longest call. A record still unfinished by then is taken as it stands.
 */
export const CONVERSATION_SETTLES_WITHIN_MS = 30 * 60 * 1000;

/** Bounds on one start's provider reads; a call left unread when the time is up counts from our own signals. */
const PROVIDER_READS_AT_ONCE = 5;
const PROVIDER_READS_BUDGET_MS = 4_000;

/** Longer than a start takes; a start that died holding it blocks the account's next one until it lapses. */
const START_LEASE_MS = 60 * 1000;
const startLeaseKey = (userId: string) => `voice-start:${userId}`;

type OpenHold = Awaited<ReturnType<typeof sessionRepository.findOpenAgentVoiceHoldsByUserId>>[number];
type Span = { startedAt: Date; endedAt: Date };
type CallUsage = { span: Span | null; running: boolean };
type Lookup = (conversationId: string) => Promise<ProviderConversation | null>;

const addSeconds = (date: Date, seconds: number) => new Date(date.getTime() + seconds * 1000);

function secondsSince(since: Date, span: Span | null): number {
  if (!span) return 0;
  return Math.max(0, span.endedAt.getTime() - Math.max(span.startedAt.getTime(), since.getTime())) / 1000;
}

/** What the provider's record shows of a call so far; a conversation nobody has joined spans nothing. */
function providerUsage(conversation: ProviderConversation, now: Date): CallUsage {
  const { startedAt, durationSeconds, status } = conversation;
  if (status === 'initiated') return { span: null, running: false };
  if (isConversationFinished(conversation)) {
    return { span: { startedAt, endedAt: addSeconds(startedAt, durationSeconds) }, running: false };
  }
  const latestEnd = addSeconds(startedAt, MAX_SESSION_SECONDS);
  const running = now < latestEnd;
  return { span: { startedAt, endedAt: running ? now : latestEnd }, running };
}

async function openHoldUsage(hold: OpenHold, now: Date, lookUp: Lookup): Promise<CallUsage> {
  const conversation = hold.voiceProviderConversationId ? await lookUp(hold.voiceProviderConversationId) : null;
  if (conversation) return providerUsage(conversation, now);
  if (!hold.voiceConnectedAt) return { span: null, running: false };
  return {
    span: {
      startedAt: hold.voiceConnectedAt,
      endedAt: observedCallEnd(hold.voiceConnectedAt, hold.voiceLastActivityAt, now),
    },
    running: false,
  };
}

async function settledCallUsage(call: VoiceCallUsage, now: Date, lookUp: Lookup, logger: Logger): Promise<CallUsage> {
  const own: CallUsage = { span: { startedAt: call.startedAt, endedAt: call.endedAt }, running: false };
  if (!call.openConversationId) return own;
  const conversation = await lookUp(call.openConversationId);
  if (!conversation) return own;

  let usage = providerUsage(conversation, now);
  if (!isConversationFinished(conversation)) {
    if (now.getTime() - call.settledUntil.getTime() < CONVERSATION_SETTLES_WITHIN_MS) return usage;
    // A record that never finished: the duration it reached, else what our own signals showed.
    if (conversation.status === 'in-progress') {
      const { startedAt, durationSeconds } = conversation;
      usage =
        durationSeconds > 0
          ? {
              span: { startedAt, endedAt: capEstimatedCallEnd(startedAt, addSeconds(startedAt, durationSeconds)) },
              running: false,
            }
          : own;
    }
  }
  try {
    await voiceCallRepository.recordUsageSpan(
      call.callId,
      usage.span ?? { startedAt: call.startedAt, endedAt: call.startedAt }
    );
  } catch (error) {
    // The next start reads the provider's record again.
    logger.warn('[voice-daily-limit] failed to store a call span', { callId: call.callId, err: errorText(error) });
  }
  return usage;
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

async function readUsage(
  userId: string,
  since: Date,
  now: Date,
  read: ProviderConversationReader,
  logger: Logger
): Promise<{ usedSeconds: number; callsOpen: number }> {
  const limitReads = limitConcurrency(PROVIDER_READS_AT_ONCE);
  const readsEndAt = Date.now() + PROVIDER_READS_BUDGET_MS;
  let unread = 0;
  const lookUp: Lookup = conversationId =>
    limitReads(async () => {
      const remainingMs = readsEndAt - Date.now();
      if (remainingMs < PROVIDER_LOOKUP_MIN_MS) {
        unread += 1;
        return null;
      }
      const timeoutMs = Math.min(PROVIDER_LOOKUP_INTERACTIVE_TIMEOUT_MS, remainingMs);
      const lookup = await lookUpConversation(read, conversationId, timeoutMs);
      if (lookup.kind === 'found') return lookup.conversation;
      logger.warn('[voice-daily-limit] provider record unavailable; counting our own signals', {
        reason: lookup.reason,
      });
      return null;
    });
  // A call that began before `since` can run past it.
  const from = new Date(since.getTime() - CONVERSATION_SETTLES_WITHIN_MS);
  // Holds first: a call that settles between the two reads is then in both, and only its row counts.
  const holds = await sessionRepository.findOpenAgentVoiceHoldsByUserId(userId, from);
  const calls = await voiceCallRepository.findUsageSince(userId, 'elevenlabs', from);
  const holdsOpen = await sessionRepository.countActiveVoiceSessionsByUserId(userId);
  const settledIds = new Set(calls.map(call => call.callId));
  // Open calls, then the newest settled ones: the reads that matter most if the time runs out.
  const [open, settled] = await Promise.all([
    Promise.all(
      holds
        .filter(hold => !settledIds.has(voiceCallId(hold.sessionId, hold.voiceSessionStartedAt)))
        .map(hold => openHoldUsage(hold, now, lookUp))
    ),
    Promise.all(calls.toReversed().map(call => settledCallUsage(call, now, lookUp, logger))),
  ]);
  if (unread > 0)
    logger.warn('[voice-daily-limit] out of time for provider records; counting our own signals', { unread });
  return {
    usedSeconds: [...settled, ...open].reduce((total, usage) => total + secondsSince(since, usage.span), 0),
    callsOpen: holdsOpen + settled.filter(usage => usage.running).length,
  };
}

/** Lets the account's next start in. Safe to call more than once; never throws. */
export type FreeVoiceAdmission = { release: () => Promise<void> };

const UNLIMITED: FreeVoiceAdmission = { release: async () => {} };

/**
 * Admits a free account's voice call start, or refuses it: 429 voice_free_daily_limit (Retry-After the
 * next UTC midnight) once it has used `limitMinutes` today, 403 voice_user_limit while the provider
 * still runs as many of its calls as one account may have open, and 409 while another of its starts is
 * in progress. Starts are taken one at a time so each one sees the hold of the one before: call
 * `release` once the hold is open or the start has failed. A refusal has already released.
 *
 * Paid accounts, admins and developers pass. No-op at 0, and while credits are not enforced: such calls
 * leave no usage records. Fails open on a read error.
 *
 * Callers: apps/client/pages/api/voice/realtime/sessions.ts and
 * apps/client/pages/api/v1/voice/sessions/index.ts, before any provider call or credit hold.
 */
export async function admitFreeVoiceCall(params: {
  user: IUserDocument;
  /** Request memo for the tier lookup, so it reuses the request's subscription reads. */
  req?: ActiveSubscriptionsRequest;
  limitMinutes: number;
  enforceCredits: boolean;
  store: VoiceCallSlotStore;
  logger: Logger;
  route: 'realtime' | 'v2';
  now?: Date;
  readConversation?: ProviderConversationReader;
}): Promise<FreeVoiceAdmission> {
  const { user, req, limitMinutes, enforceCredits, store, logger, route } = params;
  if (!enforceCredits || limitMinutes <= 0) return UNLIMITED;
  const admitUnread = (error: unknown) =>
    logger.warn('[voice-daily-limit] usage or plan unavailable; admitting the call', {
      route,
      userId: user.id,
      err: errorText(error),
    });

  const leaseId = randomUUID();
  let leased: boolean;
  try {
    if (!(await isFreeTierCapUser(user, req, { strict: true }))) return UNLIMITED;
    leased = await store.tryAcquireLease(startLeaseKey(user.id), leaseId, 1, START_LEASE_MS);
  } catch (error) {
    admitUnread(error);
    return UNLIMITED;
  }
  if (!leased) throw new ConflictError('Another voice call is starting on this account; retry');
  const release = async () => {
    try {
      await store.releaseLease(startLeaseKey(user.id), leaseId);
    } catch (error) {
      logger.warn('[voice-daily-limit] failed to release a start; it lapses on its own', { err: errorText(error) });
    }
  };

  const read = params.readConversation ?? readProviderConversation;
  let now = params.now ?? new Date();
  let startOfDay = utcMidnight(now);
  let usage: Awaited<ReturnType<typeof readUsage>>;
  try {
    usage = await readUsage(user.id, startOfDay, now, read, logger);
    const checkedAt = params.now ?? new Date();
    // A lookup can straddle midnight. Re-evaluate in the new window before refusing a start.
    if (checkedAt.getTime() >= startOfDay.getTime() + DAY_MS) {
      now = checkedAt;
      startOfDay = utcMidnight(now);
      usage = await readUsage(user.id, startOfDay, now, read, logger);
    } else {
      now = checkedAt;
    }
  } catch (error) {
    admitUnread(error);
    return { release };
  }
  const { usedSeconds, callsOpen } = usage;
  if (usedSeconds >= limitMinutes * 60) {
    await release();
    const usedMinutes = Math.floor(usedSeconds / 60);
    await recordUserLimitEvent({
      userId: user.id,
      kind: 'voice_free_daily_limit',
      details: { capMinutes: limitMinutes, usedMinutes },
    });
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
  if (callsOpen >= MAX_CONCURRENT_VOICE_CALLS_PER_USER) {
    await release();
    throw voiceUserLimitError();
  }
  return { release };
}
