import type { ITurnDiagnostics, ITurnStop, ITurnTiming } from '@bike4mind/common';
import type { Logger } from '@bike4mind/observability';
import { emitStreamingCount } from './streamingMetrics';
import { describeTurnRetry } from './turnTiming';

/** Stable: the string to search logs for, with the quest id. */
export const CHAT_TURN_SUMMARY_MESSAGE = 'chat-turn-summary';
export const CHAT_TURN_WITHOUT_REPLY_METRIC = 'ChatTurnWithoutReply';

/**
 * No keepalive or event for this long reads as a dead stream. Only applied to adapters that report
 * keepalives; elsewhere a quiet model and a dead one look the same.
 */
export const DEAD_STREAM_AFTER_MS = 60_000;

/** The first question a debugger asks, answered. `no_reply_*` names what the turn was doing instead. */
export type TurnDiagnosis =
  | 'answered'
  | 'cut_off_mid_reply'
  | 'no_reply_refused'
  | 'no_reply_preparing'
  | 'no_reply_awaiting_model'
  | 'no_reply_thinking'
  | 'no_reply_tool_call'
  | 'no_reply_stream_dead'
  | 'no_reply_finishing'
  | 'empty_budget_spent'
  | 'empty_model_refusal'
  | 'empty_text_removed'
  | 'empty_unexplained';

export type TurnFailure = { reason: string; httpStatus?: number; providerRequestId?: string };

export type TurnSummaryFacts = {
  questId: string;
  sessionId: string;
  status?: string | null;
  stop?: ITurnStop;
  finishReason?: string | null;
  requestedModel?: string;
  model?: string;
  effort?: string;
  diagnostics: ITurnDiagnostics;
  timing?: ITurnTiming;
  firstVisibleMs?: number;
  /** Visible characters in the reply as saved, an error message included. */
  replyChars: number;
  /** Images, jobs, a pending approval: a turn with no text that still delivered something. */
  hasOtherOutput: boolean;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    cacheReadInputTokens?: number;
    cacheCreationInputTokens?: number;
  };
  creditsUsed?: number | null;
  toolCallCount: number;
  failure?: TurnFailure;
};

export function diagnoseTurn(
  facts: Pick<TurnSummaryFacts, 'stop' | 'status' | 'finishReason' | 'diagnostics' | 'replyChars' | 'hasOtherOutput'>
): TurnDiagnosis {
  const { stop, diagnostics } = facts;
  // A credit-capped turn with text is still cut off; one that never settled `done` was stopped too.
  if (stop || facts.status !== 'done') {
    if (diagnostics.charsShown > 0) return 'cut_off_mid_reply';
    if (stop?.cause === 'refused') return 'no_reply_refused';
    return silentDiagnosis(diagnostics);
  }
  if (facts.replyChars > 0 || facts.hasOtherOutput) return 'answered';
  if (diagnostics.charsShown > 0) return 'empty_text_removed';
  if (facts.finishReason === 'max_tokens' || facts.finishReason === 'length') return 'empty_budget_spent';
  if (facts.finishReason === 'refusal') return 'empty_model_refusal';
  return 'empty_unexplained';
}

function silentDiagnosis(diagnostics: ITurnDiagnostics): TurnDiagnosis {
  const { phase, reportsKeepalive, quietMs } = diagnostics;
  if (phase === 'preparing') return 'no_reply_preparing';
  if (phase === 'finishing') return 'no_reply_finishing';
  // A long tool run is quiet by nature, so it is never read as a dead stream.
  if (phase === 'tool_call') return 'no_reply_tool_call';
  if (reportsKeepalive && quietMs >= DEAD_STREAM_AFTER_MS) return 'no_reply_stream_dead';
  return phase === 'thinking' ? 'no_reply_thinking' : 'no_reply_awaiting_model';
}

/** Fixed labels and ids only: a provider's error message can quote the request. */
export function describeTurnFailure(error: unknown, model: string): TurnFailure {
  if (!(error instanceof Error)) return { reason: 'other' };
  const { reason, status, requestId } = describeTurnRetry(error, 0, model);
  return { reason, httpStatus: status, providerRequestId: requestId };
}

/** The log fields. Built from an explicit list so nothing with content can ride along. */
export function buildTurnSummary(facts: TurnSummaryFacts, now = Date.now()) {
  const { diagnostics, timing, stop, usage, failure } = facts;
  const { delivery, phaseMs, ...progress } = diagnostics;
  return {
    questId: facts.questId,
    sessionId: facts.sessionId,
    diagnosis: diagnoseTurn(facts),
    status: facts.status ?? undefined,
    stopCause: stop?.cause,
    // Stop pressed to turn ended: a large value is a stop that did not take effect promptly.
    stopToEndMs: stop ? Math.max(0, now - new Date(stop.at).getTime()) : undefined,
    finishReason: facts.finishReason ?? undefined,
    failure,
    model: facts.model,
    requestedModel: facts.requestedModel,
    effort: facts.effort,
    ...progress,
    phaseMs,
    firstVisibleMs: facts.firstVisibleMs,
    replyChars: facts.replyChars,
    hasOtherOutput: facts.hasOtherOutput,
    toolCallCount: facts.toolCallCount,
    queueMs: timing?.queueMs,
    contextBuildMs: timing?.contextBuildMs,
    semaphoreWaitMs: timing?.semaphoreWaitMs,
    totalMs: timing?.totalMs,
    fallbackHops: timing?.fallbackHops,
    retryCount: timing?.retries.length ?? 0,
    retryReasons: [...new Set(timing?.retries.map(retry => retry.reason) ?? [])],
    inputTokens: usage?.inputTokens,
    outputTokens: usage?.outputTokens,
    cacheReadTokens: usage?.cacheReadInputTokens,
    cacheWriteTokens: usage?.cacheCreationInputTokens,
    creditsUsed: facts.creditsUsed ?? undefined,
    delivery,
  };
}

/** One line per turn, plus a count when the user was left without a reply. Never throws. */
export function logTurnSummary(facts: TurnSummaryFacts, logger: Pick<Logger, 'info' | 'warn'>): void {
  try {
    const summary = buildTurnSummary(facts);
    logger.info(CHAT_TURN_SUMMARY_MESSAGE, summary);
    const answered = summary.diagnosis === 'answered' || summary.diagnosis === 'cut_off_mid_reply';
    if (!answered) emitStreamingCount(CHAT_TURN_WITHOUT_REPLY_METRIC, { Diagnosis: summary.diagnosis }, logger);
  } catch (error) {
    logger.warn('Failed to log the chat turn summary', {
      questId: facts.questId,
      errorName: error instanceof Error ? error.name : 'unknown',
    });
  }
}
