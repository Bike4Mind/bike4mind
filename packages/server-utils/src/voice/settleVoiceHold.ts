import {
  CONVERSATIONAL_VOICE_MODEL_ID,
  CreditHolderType,
  ELEVENLABS_AGENT_USD_PER_MINUTE,
  type ISpendFreezeRepository,
} from '@bike4mind/common';
import { creditTransactionRepository } from '@bike4mind/database/models/billing/CreditTransactionModel';
import { newAccountSpendCapAdapters } from '@bike4mind/database/models/billing/newAccountSpendCapAdapters';
import { sessionRepository } from '@bike4mind/database/models/auth/SessionModel';
import { usageEventRepository } from '@bike4mind/database/models/billing/UsageEventModel';
import { voiceCallRepository, type VoiceCallEnded } from '@bike4mind/database/models/billing/VoiceCallModel';
import { userRepository } from '@bike4mind/database/models/auth/UserModel';
import { warmExchangeAttribution } from '@bike4mind/database/models/billing/exchangeAttribution';
import { isConnectionLostError, isTransientTransactionError, withTransaction } from '@bike4mind/db-core';
import { Logger } from '@bike4mind/observability';
import * as creditService from '@bike4mind/services/creditService';
import { recordKeySpendSafely } from '@bike4mind/services/billing/keyMonthlySpendCap';
import { keySpendMeterDb } from '../billing/keySpendMeter';
import { spendFreezeSubjectForRequest } from '../billing/spendFreezeSubject';
import { capEstimatedCallEnd, creditsForElapsed, observedCallEnd, realtimeCreditsFloor } from './voiceSessionLimits';
import { emitVoiceConnectedSeconds } from './voicePlanUsage';
import {
  PROVIDER_CONVERSATION_TIMEOUT_MS,
  isConversationFinished,
  lookUpConversation,
  providerBilledSpan,
  readProviderConversation,
  type ProviderConversationReader,
} from './providerConversation';

const logger = new Logger({ metadata: { service: 'voiceHoldSettlement' } });

/** Message of the one log line every settlement writes; aggregate on it. */
export const VOICE_HOLD_SETTLED_LOG = 'voice_hold_settled';

/**
 * Options for every voice balance transaction: the committed ledger row is what makes a repeat a
 * no-op, so it must not be readable before it is durable. Same as server/billing/grantCreditPurchase.ts.
 */
export const VOICE_TRANSACTION_OPTIONS = {
  readConcern: { level: 'snapshot' },
  writeConcern: { w: 'majority' },
} as const;

/** The same options plus this module's logger, so withTransaction reports a retry and its exhaustion. */
const VOICE_SETTLE_TRANSACTION_OPTIONS = { ...VOICE_TRANSACTION_OPTIONS, logger };

/** Thrown inside a voice transaction whose ledger key already exists, so it aborts with nothing moved. */
export class VoiceLedgerKeyTaken extends Error {
  constructor(transactionId: string) {
    super(`voice ledger row ${transactionId} already exists`);
    this.name = 'VoiceLedgerKeyTaken';
  }
}

/** Whether `err` means the transaction's ledger key was already committed by an earlier attempt. */
export function isVoiceLedgerKeyTaken(err: unknown): boolean {
  if (err instanceof VoiceLedgerKeyTaken) return true;
  const dup = err as { code?: number; keyPattern?: Record<string, number> } | null;
  return dup?.code === 11000 && dup.keyPattern?.transactionId === 1;
}

/**
 * Write a voice usage ledger row inside the caller's transaction. A duplicate `transactionId`
 * throws VoiceLedgerKeyTaken: the server has already aborted the transaction, so it cannot commit.
 */
export async function recordVoiceUsage(row: {
  userId: string;
  sessionId: string;
  model: string;
  credits: number;
  transactionId: string;
  /** The UserApiKey that opened the hold (voiceHoldApiKeyId); omitted for a JWT caller. */
  apiKeyId?: string | null;
  metadata?: Record<string, unknown>;
}): Promise<void> {
  const recorded = await creditTransactionRepository.createTransaction('realtime_voice_usage', {
    ownerId: row.userId,
    ownerType: CreditHolderType.User,
    credits: -Math.abs(row.credits),
    description: 'Voice usage',
    model: row.model,
    sessionId: row.sessionId,
    transactionId: row.transactionId,
    ...(row.apiKeyId ? { apiKeyId: row.apiKeyId } : {}),
    ...(row.metadata ? { metadata: row.metadata } : {}),
  });
  if (!recorded) throw new VoiceLedgerKeyTaken(row.transactionId);
}

/** Ledger key of a hold settlement: one per hold, which its session and start identify. */
export const voiceHoldSettleTransactionId = (sessionId: string, startedAt: Date) =>
  `voice-hold-settle:${sessionId}:${startedAt.toISOString()}`;

export type VoiceHold = {
  id: string;
  userId: string;
  voiceReservedCredits: number;
  voiceSessionStartedAt: Date;
  voiceConnectedAt?: Date | null;
  voiceLastActivityAt?: Date | null;
  /** The key that opened the hold, so its attribution can be cached before the settlement transaction. */
  voiceHoldApiKeyId?: string | null;
  /** The provider's conversation id bound to the hold when it opened (voiceProviderConversationId). */
  voiceProviderConversationId?: string | null;
};

export type VoiceHoldSettlementSource = 'end' | 'sweep' | 'bootstrap';

/** Where an agent call's billed time came from, for the settlement log. */
export type VoiceBillingBasis = 'provider' | 'connect_beat' | 'realtime';

export type VoiceHoldSettlement =
  { settled: false } | { settled: true; connected: boolean; chargedCredits: number; refundedCredits: number };

type AgentCallUsage = { payerId: string; connectedSeconds: number; apiKeyId?: string };

/**
 * The analytics row for a settled ElevenLabs agent call, so agent minutes count against the vendor plan like every
 * other ElevenLabs path (see elevenLabsPlanUsage.ts). Units are the connected seconds, uncapped by the hold: the
 * vendor bills the call's real length. Agent calls always run on the platform key. Also emits the call's
 * ConnectedSeconds metric (voicePlanUsage.ts). Never throws: the credits moved.
 */
async function recordAgentCallUsage(hold: VoiceHold, call: AgentCallUsage, chargedCredits: number): Promise<void> {
  try {
    await usageEventRepository.record({
      requestId: voiceHoldSettleTransactionId(hold.id, hold.voiceSessionStartedAt),
      userId: hold.userId,
      ownerId: call.payerId,
      ownerType: CreditHolderType.User,
      sessionId: hold.id,
      feature: 'voice',
      provider: 'elevenlabs',
      model: CONVERSATIONAL_VOICE_MODEL_ID,
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      units: call.connectedSeconds,
      costUsd: (call.connectedSeconds / 60) * ELEVENLABS_AGENT_USD_PER_MINUTE,
      creditsCharged: chargedCredits,
      status: 'ok',
      keySource: 'platform',
      ...(call.apiKeyId && { apiKeyId: call.apiKeyId }),
    });
  } catch (err) {
    logger.warn('failed to record voice agent usage event', { sessionId: hold.id, err });
  }
  await emitVoiceConnectedSeconds(hold.userId, call.connectedSeconds, logger);
}

/**
 * Records the finished call (VoiceCallModel.ts). Call it inside the settlement transaction: a failed
 * write throws and aborts the settlement, leaving the hold open to settle again, so a transient
 * failure never loses the row (settleVoiceHold settles without it only when a retry cannot help).
 * Idempotent by call id, so a retried transaction writes one row.
 */
export async function recordVoiceCallEnded(call: VoiceCallEnded): Promise<void> {
  await voiceCallRepository.recordEnded(call);
}

const secondsBetween = (from: Date, to: Date) => Math.max(0, Math.floor((to.getTime() - from.getTime()) / 1000));

/**
 * When an agent call's billing starts: its first connect signal, but no later than the hold's
 * connect deadline (VOICE_CONNECT_GRACE_SECONDS after it opened), so a call whose connect is never
 * reported is still billed from there. Null when there is neither.
 */
export function agentBillingStart(
  connectedAt: Date | null | undefined,
  connectBy: Date | null | undefined
): Date | null {
  const times = [connectedAt, connectBy].filter((time): time is Date => time != null).map(time => new Date(time));
  if (times.length === 0) return null;
  return new Date(Math.min(...times.map(time => time.getTime())));
}

/** The connected time our own signals show for a settled agent call: empty when no connect was observed. */
function localUsageSpan(connectedAt: Date | null, billedFrom: Date, observedEnd: Date, billedEnd: Date) {
  if (!connectedAt) return { startedAt: billedFrom, endedAt: billedFrom };
  const startedAt = new Date(connectedAt);
  return {
    startedAt,
    endedAt: capEstimatedCallEnd(startedAt, observedEnd > billedEnd ? observedEnd : billedEnd),
  };
}

/** Below this much of a lookup deadline left, settlement skips the provider read: it could not finish. */
export const PROVIDER_LOOKUP_MIN_MS = 500;

/** Read timeout (ms) for the end endpoint and a bootstrap, which hold a user's request open on it. */
export const PROVIDER_LOOKUP_INTERACTIVE_TIMEOUT_MS = 2_000;

export type ProviderLookupDeps = {
  readConversation?: ProviderConversationReader;
  /** The caller's own budget for provider reads (the sweep's run time); each read is cut to fit it. */
  lookupDeadline?: Date;
};

/**
 * The connected span the provider's record bills, when the record can decide it: read before the
 * settlement transaction (no network inside it), and used only if the claim confirms the same id.
 */
async function lookUpProviderSpan(
  hold: VoiceHold,
  source: VoiceHoldSettlementSource,
  now: Date,
  deps: ProviderLookupDeps
): Promise<{ conversationId: string; startedAt: Date; seconds: number; finished: boolean } | null> {
  const conversationId = hold.voiceProviderConversationId;
  if (!conversationId) return null;
  const fallBack = (reason: string) => {
    logger.warn('voice provider record unavailable, billing from connect beat', { sessionId: hold.id, reason });
    return null;
  };
  let timeoutMs = source === 'sweep' ? PROVIDER_CONVERSATION_TIMEOUT_MS : PROVIDER_LOOKUP_INTERACTIVE_TIMEOUT_MS;
  if (deps.lookupDeadline) {
    const remainingMs = deps.lookupDeadline.getTime() - Date.now();
    if (remainingMs < PROVIDER_LOOKUP_MIN_MS) return fallBack('lookup budget spent');
    timeoutMs = Math.min(timeoutMs, remainingMs);
  }
  const lookup = await lookUpConversation(deps.readConversation ?? readProviderConversation, conversationId, timeoutMs);
  if (lookup.kind === 'unavailable') return fallBack(lookup.reason);
  // Only the end endpoint settles at the call's own end. A sweep or a bootstrap can run long after
  // it, when a record still running is stale on the provider's side and billing it to `now` would
  // charge up to the whole hold.
  if (source !== 'end' && lookup.conversation.status === 'in-progress') {
    return fallBack(`still in progress at ${source}`);
  }
  const span = providerBilledSpan(lookup.conversation, now);
  return span ? { conversationId, ...span, finished: isConversationFinished(lookup.conversation) } : null;
}

/**
 * Settle a voice credit hold for a call that ended at `endedAt`. The one settlement rule shared by
 * POST /api/v1/voice/sessions/{id}/end, the stale hold sweep (apps/workers/src/cron/voiceHoldSweep.ts)
 * and a fresh bootstrap over an open hold; the realtime closing frame
 * (server/websocket/voiceSessionEnded.ts) applies the same realtime rule inline.
 *
 * An ElevenLabs hold is billed connected time, capped at the hold and no less than the minimum it
 * opened with. The time is the duration ElevenLabs recorded for the hold's conversation
 * (voiceProviderConversationId, providerConversation.ts) whenever that record can be read. Without
 * it (no id, a lookup failure or timeout, a conversation the provider has not seen start, or one a
 * sweep or bootstrap finds still running, and any lookup past the caller's `lookupDeadline`) it
 * runs from voiceConnectedAt (or its connect deadline, if that is earlier: agentBillingStart) to
 * `endedAt`, and a call that ends before its billing starts costs nothing. A realtime hold (billed
 * per response) keeps at least what its responses drew from it and never less than the hold's own
 * rate over the time it was open by the server's clock, up to `now` (capped at the hold's window):
 * a realtime client drives its own activity markers, so a silent one must not settle at its last
 * frame for free.
 *
 * Refunds and the ledger row go to the user who paid the hold's reserve (voiceHoldUserId), falling
 * back to `hold.userId` for a hold opened before that was recorded.
 *
 * The claim, the refund, the ledger row and the finished-call row commit in one transaction. The
 * claim matches the hold's start, so of concurrent or repeated settlers exactly one moves credits and
 * the others get `settled: false`; a failure leaves the hold open, unchanged, for the sweep to settle.
 * The row also says what the free daily voice limit counts (voiceDailyLimit.ts), which never moves the
 * bill: a call whose finished provider record was not read keeps its conversation id, charged or not.
 * A finished-call row that fails for a reason a retry cannot fix (not transient, not a lost
 * connection) is logged and the hold settles once more without it, so one bad row never holds the
 * refund back or turns the sweep into an endless retry.
 */
export async function settleVoiceHold(
  hold: VoiceHold,
  endedAt: Date,
  source: VoiceHoldSettlementSource,
  now: Date = new Date(),
  deps: ProviderLookupDeps = {}
): Promise<VoiceHoldSettlement> {
  const reserved = hold.voiceReservedCredits;
  const providerSpan = await lookUpProviderSpan(hold, source, now, deps);
  const billing: { basis?: VoiceBillingBasis } = {};
  let settlement: VoiceHoldSettlement;
  // Set by the claimer of an ElevenLabs hold, for the usage event written after the transaction commits.
  let agentCall: AgentCallUsage | null = null;
  // The ledger row this settlement wrote, metered onto its API key once the transaction commits.
  // A holder, not a `let`: control-flow analysis does not see the assignment inside the callback.
  const metered: { keySpend?: { apiKeyId: string | null | undefined; credits: number } } = {};
  // Set when the finished-call row failed, so the catch can tell that failure from the rest.
  const rowWrite: { error?: unknown } = {};
  await warmExchangeAttribution(hold.voiceHoldApiKeyId);
  const settleInTransaction = (recordRow: boolean) =>
    withTransaction(async (): Promise<VoiceHoldSettlement> => {
      agentCall = null;
      delete metered.keySpend;
      delete rowWrite.error;
      delete billing.basis;
      const claimed = await sessionRepository.claimVoiceHold(hold.id, hold.voiceSessionStartedAt);
      if (!claimed) return { settled: false };

      const { billedCredits } = claimed;
      const payerId = claimed.payerId ?? hold.userId;
      let chargedCredits: number;
      let connected: boolean;
      // The claim's own copy is current; the caller's read can predate the call's connect signal.
      const connectedAt = claimed.connectedAt ?? hold.voiceConnectedAt ?? null;
      let billedFrom: Date | null = connectedAt ? new Date(connectedAt) : null;
      let billedUntil = endedAt;
      // Backstop only: openVoiceHold rewrites the id in the same update that moves the start, so a
      // replaced hold already fails the claim above and a claimed hold cannot carry another id.
      const provider =
        providerSpan && claimed.providerConversationId === providerSpan.conversationId ? providerSpan : null;
      if (billedCredits !== null) {
        billing.basis = 'realtime';
        chargedCredits = Math.max(
          Math.min(billedCredits, reserved),
          realtimeCreditsFloor(reserved, secondsBetween(hold.voiceSessionStartedAt, now))
        );
        connected = chargedCredits > 0;
      } else {
        let connectedSeconds: number;
        if (provider) {
          billing.basis = 'provider';
          billedFrom = provider.startedAt;
          billedUntil = new Date(provider.startedAt.getTime() + provider.seconds * 1000);
          connected = provider.seconds > 0;
          connectedSeconds = provider.seconds;
        } else {
          billing.basis = 'connect_beat';
          billedFrom = agentBillingStart(connectedAt, claimed.connectBy);
          // Only an /end sees the call stop, so only it can show a call ended before its billing
          // started; a sweep or bootstrap with no connect signal ends at the hold's own start.
          const endedBeforeBilling =
            source === 'end' && claimed.connectBy != null && claimed.connectBy.getTime() >= endedAt.getTime();
          connected = connectedAt != null || (billedFrom != null && !endedBeforeBilling);
          connectedSeconds = connected && billedFrom ? secondsBetween(billedFrom, endedAt) : 0;
        }
        const minimum = Math.min(reserved, claimed.minimumCredits ?? 0);
        chargedCredits = connected ? Math.max(minimum, creditsForElapsed(reserved, connectedSeconds)) : 0;
        agentCall = connected ? { payerId, connectedSeconds, apiKeyId: claimed.apiKeyId ?? undefined } : null;
      }

      const openConversationId =
        billedCredits === null && !provider?.finished ? (claimed.providerConversationId ?? null) : null;
      // A bootstrap can settle a call that is still running, past the last beat it is billed to.
      const usageEndedAt =
        billing.basis === 'connect_beat' && source !== 'end' && connectedAt
          ? observedCallEnd(new Date(connectedAt), claimed.lastActivityAt ?? hold.voiceLastActivityAt, now)
          : null;
      const hasUncountedUsage =
        openConversationId !== null || (usageEndedAt !== null && usageEndedAt.getTime() > billedUntil.getTime());
      // Kept only for its conversation: a call with no connected time so far spans nothing.
      if (!connected && hasUncountedUsage) billedFrom = billedUntil = new Date(hold.voiceSessionStartedAt);

      // From the first connected signal on either path (an agent ping, a realtime billed response),
      // not the hold's start: a realtime hold pays its open-time floor even if it never connected.
      if (recordRow && billedFrom && (chargedCredits > 0 || hasUncountedUsage)) {
        const rowEndedAt = billedUntil.getTime() < billedFrom.getTime() ? billedFrom : billedUntil;
        // Billing can start at the connect deadline; the daily limit counts only observed connected time.
        const usage =
          billing.basis === 'connect_beat'
            ? localUsageSpan(connectedAt, billedFrom, usageEndedAt ?? rowEndedAt, rowEndedAt)
            : {
                startedAt: billedFrom,
                endedAt: provider && !provider.finished ? capEstimatedCallEnd(billedFrom, rowEndedAt) : rowEndedAt,
              };
        try {
          await recordVoiceCallEnded({
            userId: hold.userId,
            sessionId: hold.id,
            provider: billedCredits !== null ? 'openai' : 'elevenlabs',
            connectedAt: billedFrom,
            endedAt: rowEndedAt,
            chargedCredits,
            holdStartedAt: new Date(hold.voiceSessionStartedAt),
            ...(usage.startedAt.getTime() !== billedFrom.getTime() ? { usageStartedAt: usage.startedAt } : {}),
            ...(usage.endedAt.getTime() !== rowEndedAt.getTime() ? { usageEndedAt: usage.endedAt } : {}),
            ...(openConversationId ? { openConversationId } : {}),
          });
        } catch (err) {
          rowWrite.error = err;
          throw err;
        }
      }

      // Responses billed past the hold already left the balance, so a settlement only ever refunds.
      const refundedCredits = Math.max(0, reserved - chargedCredits);
      if (refundedCredits > 0) {
        await userRepository.incrementCredits(payerId, refundedCredits);
      }
      // Each realtime response wrote its own row, so only the charge they did not cover is new usage.
      const unrecorded = Math.max(0, chargedCredits - (billedCredits ?? 0));
      if (unrecorded > 0) {
        await recordVoiceUsage({
          userId: payerId,
          sessionId: hold.id,
          model: billedCredits !== null ? 'openai-realtime' : CONVERSATIONAL_VOICE_MODEL_ID,
          credits: unrecorded,
          transactionId: voiceHoldSettleTransactionId(hold.id, hold.voiceSessionStartedAt),
          apiKeyId: claimed.apiKeyId,
        });
        metered.keySpend = { apiKeyId: claimed.apiKeyId, credits: unrecorded };
      }
      return { settled: true, connected, chargedCredits, refundedCredits };
    }, VOICE_SETTLE_TRANSACTION_OPTIONS);
  try {
    try {
      settlement = await settleInTransaction(true);
    } catch (err) {
      const retryable = isTransientTransactionError(err) || isConnectionLostError(err);
      if (rowWrite.error !== err || retryable) throw err;
      logger.error('failed to record finished voice call, settling without it', { sessionId: hold.id, err });
      settlement = await settleInTransaction(false);
    }
  } catch (err) {
    if (isVoiceLedgerKeyTaken(err)) return { settled: false };
    throw err;
  }

  if (settlement.settled && metered.keySpend) {
    await recordKeySpendSafely(metered.keySpend.apiKeyId, metered.keySpend.credits, keySpendMeterDb, logger);
  }
  if (settlement.settled && agentCall) {
    await recordAgentCallUsage(hold, agentCall, settlement.chargedCredits);
  }
  if (settlement.settled) {
    logger.info(VOICE_HOLD_SETTLED_LOG, {
      source,
      userId: hold.userId,
      sessionId: hold.id,
      holdCredits: reserved,
      chargedCredits: settlement.chargedCredits,
      refundedCredits: settlement.refundedCredits,
      connected: settlement.connected,
      billingBasis: billing.basis,
    });
  }
  return settlement;
}

/**
 * Open a fresh call's hold and take its reserve in one transaction, so neither lands without the
 * other. Resolves false, with nothing moved, when a concurrent bootstrap opened the session's hold
 * first. A null reserve (credits not enforced) opens the hold without touching the balance.
 *
 * The caller's balance pre-check reads the user before the provider call, so it can be stale by
 * now (another call's reserve, a chat debit). The reserve is therefore re-checked against the
 * balance inside the transaction: a reserve the balance no longer covers throws `unaffordable()`
 * and the transaction aborts with nothing moved. A reserve that would take a new account over its
 * spend cap is refused before anything opens, with the cap's 422 `insufficient_credits`.
 *
 * A frozen user, organization or API key is refused first, with nothing moved, even when credits are
 * not enforced. Settlement never checks the freeze: a call already running still closes and refunds.
 */
export async function reserveVoiceHold(args: {
  userId: string;
  sessionId: string;
  priorStartedAt: Date | null;
  reservedCredits: number | null;
  startedAt: Date;
  realtime: boolean;
  /** The least the hold settles for once connected. */
  minimumCredits?: number | null;
  /** Billing starts no later than this long after `startedAt`, connect signal or not. */
  connectGraceSeconds?: number;
  /** The provider's id for this call's conversation, learned server-side; settlement bills its record. */
  providerConversationId?: string;
  /** The UserApiKey that authenticated the bootstrap; every ledger row billed against the hold names it. */
  apiKeyId?: string;
  /** The call's lease in the platform call cap (voiceCallCapacity.ts), stored so its end frees it. */
  callSlotId?: string | null;
  unaffordable: () => Error;
  /** Organization the caller spends under, for the spend freeze check. */
  organizationId: string | null;
  /** Server-derived from the API key. No longer read by the spend freeze check, which keeps the acting user. */
  apiKeyBillingOwnerType?: CreditHolderType;
  spendFreezes: Pick<ISpendFreezeRepository, 'findActiveForSubject'>;
  /** The apps pass theirs, which alert LiveOps on a refusal; this package cannot import them. */
  newAccountSpendCap?: creditService.NewAccountSpendCapAdapters;
}): Promise<boolean> {
  await creditService.assertSpendNotFrozen(
    spendFreezeSubjectForRequest(
      {
        user: { id: args.userId },
        apiKeyInfo: args.apiKeyId ? { keyId: args.apiKeyId } : undefined,
      },
      args.organizationId
    ),
    { db: { spendFreezes: args.spendFreezes } }
  );
  if (args.reservedCredits) {
    const user = await userRepository.findById(args.userId);
    if (user) {
      await creditService.assertNewAccountSpendWithinCap(
        { user, requestedCredits: args.reservedCredits, billedToOrganization: false },
        args.newAccountSpendCap ?? newAccountSpendCapAdapters
      );
    }
  }
  return withTransaction(async () => {
    const opened = await sessionRepository.openVoiceHold(args.sessionId, args.priorStartedAt, {
      voiceReservedCredits: args.reservedCredits,
      voiceSessionStartedAt: args.startedAt,
      realtime: args.realtime,
      payerId: args.userId,
      minimumCredits: args.minimumCredits,
      ...(args.connectGraceSeconds != null
        ? { connectBy: new Date(args.startedAt.getTime() + args.connectGraceSeconds * 1000) }
        : {}),
      ...(args.apiKeyId ? { apiKeyId: args.apiKeyId } : {}),
      callSlotId: args.callSlotId,
      ...(args.providerConversationId ? { providerConversationId: args.providerConversationId } : {}),
    });
    if (!opened) return false;
    if (args.reservedCredits) {
      const after = await userRepository.incrementCredits(args.userId, -args.reservedCredits);
      if ((after?.currentCredits ?? 0) < 0) throw args.unaffordable();
      // Inside the transaction, so a refusal aborts the debit and the opened hold with it.
      await creditService.assertInterventionSpendAllowed(
        { userId: args.userId, credits: args.reservedCredits },
        { users: userRepository, window: args.newAccountSpendCap?.interventionSpendWindow }
      );
    }
    return true;
  }, VOICE_SETTLE_TRANSACTION_OPTIONS);
}

/** When a call nobody closed was last seen alive: its last activity, else its connect, else its start. */
export function lastSeenAt(hold: VoiceHold): Date {
  return hold.voiceLastActivityAt ?? hold.voiceConnectedAt ?? hold.voiceSessionStartedAt;
}

/**
 * Settle a session's open hold, if any, up to when the call was last seen alive. A fresh call writes
 * its new hold over the session's, so an earlier call that never closed (a closed tab sends no end
 * request or closing frame) must be settled first or its reservation is lost.
 */
export async function settlePriorVoiceHold(session: {
  id: string;
  userId: string;
  voiceReservedCredits?: number | null;
  voiceSessionStartedAt?: Date | null;
  voiceConnectedAt?: Date | null;
  voiceLastActivityAt?: Date | null;
  voiceHoldApiKeyId?: string | null;
  voiceProviderConversationId?: string | null;
}): Promise<VoiceHoldSettlement> {
  if (session.voiceReservedCredits == null || session.voiceSessionStartedAt == null) return { settled: false };
  const hold: VoiceHold = {
    id: session.id,
    userId: session.userId,
    voiceReservedCredits: session.voiceReservedCredits,
    voiceSessionStartedAt: new Date(session.voiceSessionStartedAt),
    voiceConnectedAt: session.voiceConnectedAt ?? null,
    voiceLastActivityAt: session.voiceLastActivityAt ?? null,
    voiceHoldApiKeyId: session.voiceHoldApiKeyId ?? null,
    voiceProviderConversationId: session.voiceProviderConversationId ?? null,
  };
  return settleVoiceHold(hold, lastSeenAt(hold), 'bootstrap');
}
