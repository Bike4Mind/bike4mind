import {
  DEGENERATE_FINISH_REASON,
  isProviderRefusalStopReason,
  TRUNCATED_FINISH_REASON,
  unwrapToolErrorText,
  type UsageEventStatus,
} from '@bike4mind/common';

/**
 * What a reply that stopped early carries: the user-facing warning, and the outcome recorded
 * on its billing row.
 *
 * Extracted from ChatCompletionProcess for the same reason as elisionStamp - that module is a
 * large orchestrator best tested indirectly, and this is the only thing standing between a
 * degenerate turn and a row that looks like a clean, fully-valued success.
 *
 * Pure: no I/O, no logging.
 */

export const TRUNCATION_WARNING =
  'Response was truncated against the output-token limit (max_tokens). Large artifacts may be incomplete.';

/**
 * Deliberately does not advise continuing: resuming from a degenerated tail is the very thing
 * that tends to reproduce the loop. Kept in step with the client banner copy in PromptReplies.
 */
export const DEGENERATE_WARNING =
  'Generation was stopped early because the response began repeating itself, so this reply is ' +
  'incomplete. Rephrase the request rather than asking to continue.';

export interface EarlyStopStamp {
  warning: string;
  /**
   * A degeneration abort still burned real provider tokens, so the row prices normally, but
   * 'degenerate' is what a future refund sweep would filter on. Truncation stays 'ok': the user got every
   * token they paid for, just not a finished answer.
   */
  usageEventStatus: UsageEventStatus;
}

/** Null for a clean finish, an absent reason, or any reason this layer does not classify. */
export function buildEarlyStopStamp(finishReason: string | undefined | null): EarlyStopStamp | null {
  if (finishReason === TRUNCATED_FINISH_REASON) {
    return { warning: TRUNCATION_WARNING, usageEventStatus: 'ok' };
  }
  if (finishReason === DEGENERATE_FINISH_REASON) {
    return { warning: DEGENERATE_WARNING, usageEventStatus: 'degenerate' };
  }
  return null;
}

/**
 * The status a settled call's UsageEvent records for how generation ended. A refusal carries no
 * early-stop warning (the model's own reply explains it) but must still count toward the admin
 * Spend tab's Refusal Rate.
 */
export function usageEventStatusForFinish(finishReason: string | undefined | null): UsageEventStatus {
  if (isProviderRefusalStopReason(finishReason)) return 'refusal';
  return buildEarlyStopStamp(finishReason)?.usageEventStatus ?? 'ok';
}

/** Appended as its own reply slot when a tool-loop turn finishes without writing an answer. */
export const INCOMPLETE_ANSWER_NOTICE = 'The response ended before an answer was written. Please try again.';

/** The max_tokens variant: the output budget ran out (usually on reasoning) before the answer. */
export const TRUNCATED_ANSWER_NOTICE =
  'The response hit the output length limit before an answer was written. Please try again, or ask for a shorter answer.';

/** A turn that called no tool and ended with no text, for any reason not covered by the other notices. */
export const EMPTY_REPLY_NOTICE = 'The model finished without writing a reply. Please try again.';

/** A provider refusal that came with no text of its own. */
export const EMPTY_REFUSAL_NOTICE = 'The model declined to answer this request. Try rephrasing it.';

const turnUsedCredits = (credits: number) =>
  `This turn used ${credits.toLocaleString('en-US')} ${credits === 1 ? 'credit' : 'credits'}.`;

/** Appended to an empty turn that was charged. A stopped turn has no other server notice, so it says that too. */
export function chargedEmptyTurnNotice(credits: number, stopped: boolean): string {
  const charge = `${turnUsedCredits(credits)} Empty replies are free only up to a daily limit.`;
  return stopped ? `Stopped before the reply started. ${charge}` : charge;
}

/** Appended to the error reply of a turn that was charged. */
export function chargedErroredTurnNotice(credits: number): string {
  return `${turnUsedCredits(credits)} Replies that end in an error are free only up to a daily limit.`;
}

/** Cap on the tool error text shown in the failed-tool notice. */
export const TOOL_FAILED_NOTICE_MAX_CHARS = 500;

function toolFailedNotice({ name, message }: { name: string; message: string }): string {
  let text = unwrapToolErrorText(message).trim();
  if (!text) return INCOMPLETE_ANSWER_NOTICE;
  if (text.length > TOOL_FAILED_NOTICE_MAX_CHARS) text = `${text.slice(0, TOOL_FAILED_NOTICE_MAX_CHARS)}...`;
  return `The ${name} tool failed: ${text}`;
}

export interface AnswerCompletenessInput {
  /** A stopped turn ended because the user asked it to, so an empty answer is expected. */
  stopped: boolean;
  toolCallCount: number;
  /** Visible (non-reasoning) characters streamed after the last tool call was requested. */
  visibleCharsAfterLastToolCall: number;
  stopReason: string | undefined | null;
  /**
   * A tool delivered a non-text result this turn: a file (image, audio, music, spreadsheet),
   * or a pendingAction the user must act on (model picker, MCP confirmation). That is the
   * answer even with no caption, and "please try again" would re-run a paid generation.
   */
  producedNonTextDeliverable: boolean;
  /**
   * The turn ended because its last tool round only called tools flagged endsTurnAfterText,
   * which the adapter does only after the round streamed answer text, so the answer precedes the call.
   */
  endedOnAnswerTool: boolean;
  /** Set when the last tool call failed; shown in place of the generic notice. */
  lastToolError?: { name: string; message: string };
}

/**
 * The notice for a turn that ended on the success path without an answer, or null. A stopped turn
 * gets none: the client says it was stopped before the reply started.
 */
export function buildIncompleteAnswerNotice(input: AnswerCompletenessInput): string | null {
  // Also suppresses the max_tokens variant: the truncation banner (TRUNCATION_WARNING) still
  // shows, and the deliverable is intact, so only the retry advice would be wrong.
  if (input.stopped || input.producedNonTextDeliverable || input.visibleCharsAfterLastToolCall > 0) return null;
  if (input.endedOnAnswerTool) return null;
  if (input.stopReason === TRUNCATED_FINISH_REASON) return TRUNCATED_ANSWER_NOTICE;
  if (isProviderRefusalStopReason(input.stopReason)) return EMPTY_REFUSAL_NOTICE;
  if (input.toolCallCount > 0) {
    return input.lastToolError ? toolFailedNotice(input.lastToolError) : INCOMPLETE_ANSWER_NOTICE;
  }
  return EMPTY_REPLY_NOTICE;
}
