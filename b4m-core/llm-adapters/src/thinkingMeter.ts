/**
 * How fast a provider that sends no thinking count is assumed to think, for estimating a call that was
 * cut off. Each rate sits below every speed measured for that route, so the estimate stays under the
 * tokens the provider bills.
 */
export type ThinkingPace = {
  tokensPerSecond: number;
  /** Whether the clock runs from sending the request or from the provider's first stream event. */
  from: 'request' | 'stream';
  /** Time on that clock that is not thinking: connecting, queueing at the provider, starting the answer. */
  overheadMs: number;
  /**
   * Prompt tokens read per second before thinking starts, where the clock covers that too. Applied to the
   * prompt size at the start of the turn, so tool results read by later rounds are timed as thinking.
   */
  promptTokensPerSecond?: number;
  /** Estimate only when thinking text streamed, for models that may answer without thinking. */
  needsThinkingText?: boolean;
};

/** The longest span any time-based estimate covers; a call silent for longer may be stalled, not thinking. */
const MAX_TIMED_MS = 120_000;

/**
 * Thinking text the caller already counts as output is taken off the estimate at this many chars per
 * token: fewer than the tokenizers average, so the text is never counted twice.
 */
const CHARS_PER_COUNTED_TOKEN = 2.5;

const THINKING_COUNT_MODELS = /claude-(opus-4-[78]|(opus|sonnet|haiku|fable)-5)(?!\d)/;

/**
 * For Claude models that stream their thinking as text but no count of it. The text is a summary, so
 * its length says little about the tokens behind it.
 */
export const CLAUDE_THINKING_TEXT_PACE: ThinkingPace = {
  tokensPerSecond: 50,
  from: 'stream',
  overheadMs: 500,
  needsThinkingText: true,
};

/** Beta that adds a running `estimated_tokens` to Claude's thinking deltas. */
export const THINKING_COUNT_BETA = 'thinking-token-count-2026-05-13';

/** Whether this Claude streams a thinking count: Opus 4.7 and 4.8, and any 5-series model. */
export function streamsThinkingCount(model: string): boolean {
  return THINKING_COUNT_MODELS.test(model);
}

/**
 * Tracks the thinking of the provider call in flight, so a call cut off before its final usage can be
 * costed with the thinking it did. One per chat turn, set by ChatCompletionProcess and fed by the
 * adapters. Each call starts it afresh: an earlier round's thinking is in the usage that round reported.
 */
export class ThinkingMeter {
  private calling = false;
  private pace: ThinkingPace | undefined;
  private maxOutputTokens = Infinity;
  private clockStartedAt: number | undefined;
  private clockEndedAt: number | undefined;
  private stoppedAt: number | undefined;
  private counted = 0;
  private chars = 0;

  constructor(private readonly options: { signal: AbortSignal; promptTokens?: number; now?: () => number }) {
    const { signal } = options;
    if (signal.aborted) this.stoppedAt = this.now();
    else signal.addEventListener('abort', () => (this.stoppedAt = this.now()), { once: true });
  }

  /** A request is going out, a retry included. Without a `pace` only counted thinking is reported. */
  callStarted(call: { maxOutputTokens?: number; pace?: ThinkingPace }): void {
    this.calling = true;
    this.pace = call.pace;
    this.maxOutputTokens = call.maxOutputTokens ?? Infinity;
    this.clockStartedAt = call.pace?.from === 'request' ? this.now() : undefined;
    this.clockEndedAt = undefined;
    this.counted = 0;
    this.chars = 0;
  }

  streamOpened(): void {
    if (this.pace?.from === 'stream') this.clockStartedAt ??= this.now();
  }

  /** The provider's own count of thinking tokens since its last one. */
  thinkingCounted(tokens: unknown): void {
    if (typeof tokens === 'number' && Number.isFinite(tokens) && tokens > 0) this.counted += tokens;
  }

  thinkingText(chars: number): void {
    this.chars += chars;
  }

  /** The answer or a tool call began, which ends the thinking the clock measures. */
  answerStarted(): void {
    this.clockEndedAt ??= this.now();
  }

  /** The call's output was reported, thinking included, or its cost was settled some other way. */
  callFinished(): void {
    this.calling = false;
  }

  /**
   * Thinking tokens of an unfinished call that no reported usage covers; 0 once it finished.
   * `uncountedChars` is thinking text the caller left out of its own output count.
   */
  unreportedTokens(uncountedChars = 0): number {
    if (!this.calling) return 0;
    const thinking = this.counted > 0 ? this.counted : this.timedTokens();
    const alreadyCounted = Math.ceil(Math.max(0, this.chars - uncountedChars) / CHARS_PER_COUNTED_TOKEN);
    return Math.max(0, Math.floor(Math.min(thinking, this.maxOutputTokens)) - alreadyCounted);
  }

  /** The attempt failed. After a stop it still counts: that call was cut off, not refused. */
  attemptFailed(): void {
    if (!this.options.signal.aborted) this.calling = false;
  }

  private timedTokens(): number {
    const { pace, clockStartedAt, stoppedAt } = this;
    if (!pace || clockStartedAt === undefined || stoppedAt === undefined) return 0;
    if (pace.needsThinkingText && this.chars === 0) return 0;
    const elapsedMs = Math.min(this.clockEndedAt ?? stoppedAt, stoppedAt) - clockStartedAt;
    const promptMs = pace.promptTokensPerSecond
      ? ((this.options.promptTokens ?? 0) / pace.promptTokensPerSecond) * 1000
      : 0;
    const thinkingMs = Math.min(elapsedMs, MAX_TIMED_MS) - pace.overheadMs - promptMs;
    return Math.max(0, (thinkingMs / 1000) * pace.tokensPerSecond);
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }
}

/** A fetch that reports each attempt as its own call, so the waits between an SDK's retries are not timed. */
export function meteredFetch(meter: ThinkingMeter, call: Parameters<ThinkingMeter['callStarted']>[0]): typeof fetch {
  return async (input, init) => {
    meter.callStarted(call);
    try {
      const response = await globalThis.fetch(input, init);
      if (!response.ok) meter.attemptFailed();
      return response;
    } catch (error) {
      meter.attemptFailed();
      throw error;
    }
  };
}
