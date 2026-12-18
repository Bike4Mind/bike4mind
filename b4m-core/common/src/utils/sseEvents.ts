/**
 * SSE event types and helpers for CLI/API completions (ChatCompletion service and CLI client).
 */
import type { CompletionSseErrorCode } from '../schemas/cliCompletions';
import type { StreamChannel } from './streamVisibility';
import type { TurnUsage } from '../models';

export interface SSEContentEvent {
  type: 'content' | 'tool_use';
  text: string;
  tools?: Array<{
    name: string;
    arguments?: string;
    id?: string;
    /** Gemini only. A client running its own tool loop echoes it on the matching `tool_use` block. */
    thought_signature?: string;
  }>;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    /** Subset of outputTokens, not additive. Absent when the provider reported none. */
    reasoningTokens?: number;
    /** Anthropic-style cache token deltas */
    cacheReadInputTokens?: number;
    cacheCreationInputTokens?: number;
    /** The part of cacheCreationInputTokens written with the 1-hour TTL. */
    cacheWrite1hInputTokens?: number;
  };
  /**
   * Credit usage information for real-time display
   */
  credits?: {
    used?: number; // Credits used for this completion so far
    usdCost?: number; // USD cost for this completion
  };
  /**
   * The complete assistant message content including thinking blocks.
   * Required for Anthropic extended thinking when tools are used.
   */
  thinking?: unknown[];
  /**
   * How the backend honored the request's `response_format`. Mirrors the
   * `X-B4M-Response-Format-Mode` HTTP header semantics for the SSE channel.
   */
  responseFormatMode?: 'native' | 'tool_use' | 'best-effort';
  /**
   * Why generation stopped, on the terminal event of a stream. Normalized to the
   * `CompletionInfo.stopReason` vocabulary (see llm-adapters/stopReason.ts), so
   * 'max_tokens' means the reply was CUT OFF rather than finished. Without this on the
   * wire a truncated answer is indistinguishable from a complete one, which is exactly
   * how a starved output budget stayed invisible to CLI users. Absent on interim
   * chunks and whenever the provider reports nothing.
   */
  stopReason?: string;
  /** See CompletionInfo.toolStarted. First-party only: buildPublicSSEEvent does not forward it. */
  toolStarted?: ToolStarted;
}

/** A tool call the model has begun writing; its arguments are still streaming. */
export interface ToolStarted {
  name: string;
  id?: string;
}

export interface SSEErrorEvent {
  type: 'error';
  message: string;
  /** Correlation ID for this request, when available. */
  requestId?: string;
  /**
   * Machine-readable classifier (see COMPLETION_SSE_ERROR_CODES): a billing code or a provider
   * code. Absent for unclassified errors - clients must treat it as optional.
   */
  code?: CompletionSseErrorCode;
}

/**
 * Meta event - carries the request's correlation ID. Emitted as the first
 * non-keepalive event on a stream so callers can correlate a failure with
 * server logs.
 */
export interface SSEMetaEvent {
  type: 'meta';
  requestId: string;
}

/** A provider content block to echo back verbatim; see CompletionProviderBlockEventSchema. */
export interface ProviderBlock {
  provider: 'anthropic';
  block: Record<string, unknown>;
}

export interface SSEProviderBlockEvent extends ProviderBlock {
  type: 'provider_block';
}

/** Sent once after the ledger commits, before `[DONE]`; see CompletionSettledEventSchema. */
export interface SSESettledEvent {
  type: 'settled';
  requestId: string;
  creditsCharged: number;
  usdCost?: number;
  runId?: string;
}

export type SSEEvent = SSEContentEvent | SSEErrorEvent | SSEMetaEvent | SSEProviderBlockEvent | SSESettledEvent;

export interface CompletionInfo {
  toolsUsed?: Array<{
    name: string;
    arguments?: string;
    id?: string;
    thought_signature?: string;
  }>;
  inputTokens?: number;
  outputTokens?: number;
  /** Subset of outputTokens, not additive. Absent when the provider reported none. */
  reasoningTokens?: number;
  /** Anthropic-style cache token deltas */
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  /** The part of cacheCreationInputTokens written with the 1-hour TTL. */
  cacheWrite1hInputTokens?: number;
  /** Per-provider-request breakdown, for settlement only; buildSSEEvent never forwards it. */
  turnUsage?: TurnUsage[];
  /**
   * Credit usage information
   */
  creditsUsed?: number;
  usdCost?: number;
  /**
   * The complete assistant message content including thinking blocks.
   * Required for Anthropic extended thinking when tools are used.
   */
  thinking?: unknown[];
  /**
   * How the backend honored response_format ('native' | 'tool_use' | 'best-effort').
   */
  responseFormatMode?: 'native' | 'tool_use' | 'best-effort';
  /**
   * Why generation stopped, in the vocabulary normalized by llm-adapters/stopReason.ts.
   * Mirrored onto SSEContentEvent.stopReason by buildSSEEvent.
   */
  stopReason?: string;
  /**
   * Set when this chunk is NOT the assistant's prose reply - reasoning, or a raw tool
   * artifact. buildSSEEvent drops the text of a reasoning frame; buildPublicSSEEvent also
   * drops tool-artifact text. See {@link StreamChannel}.
   */
  channel?: StreamChannel;
  /**
   * Set on the frame an adapter emits the moment the provider opens a tool call, long before
   * the call is complete: a large tool input (a whole file) takes the model tens of seconds to
   * write, and the finished call in `toolsUsed` arrives only at the end. Lets a client name
   * what is coming instead of showing a silence. Carries no text.
   */
  toolStarted?: ToolStarted;
  /**
   * Set, alone, on the frame an adapter emits for a provider-run block (Anthropic tool search).
   * The completions routes send it as its own `provider_block` event via buildProviderBlockEvent.
   */
  providerBlock?: ProviderBlock;
}

export function buildProviderBlockEvent(providerBlock: ProviderBlock): SSEProviderBlockEvent {
  return { type: 'provider_block', provider: providerBlock.provider, block: providerBlock.block };
}

/** The completions frame for one adapter callback: a provider block frame when it carries one, else buildSSEEvent. */
export function buildCompletionStreamEvent(
  text: (string | null | undefined)[],
  info?: CompletionInfo
): SSEContentEvent | SSEProviderBlockEvent {
  return info?.providerBlock ? buildProviderBlockEvent(info.providerBlock) : buildSSEEvent(text, info);
}

/**
 * Build SSE event from LLM completion callback
 * @param text - Sparse array indexed by the provider's content-block/choice index (may
 *   contain null/undefined/holes). NOT [thinking, response] - see
 *   {@link resolveResponseText} for the real shape. This positional read (with a joined
 *   fallback for index 2+) is kept for the authenticated API/CLI streams that already depend
 *   on it; anonymous callers use {@link buildPublicSSEEvent}, which resolves the whole array.
 *   Either way the text of a reasoning-tagged frame is dropped.
 * @param info - Completion metadata (tools, usage)
 * @returns SSE event object
 */
export function buildSSEEvent(text: (string | null | undefined)[], info?: CompletionInfo): SSEContentEvent {
  // A reasoning-tagged frame is never reply prose, and no caller of this builder (the public
  // completions API, its WebSocket twin, the CLI) shows it: blank its text so tagged reasoning
  // never reaches an API consumer. Usage, tools and thinking blocks still ride the frame. Families
  // that inline reasoning untagged (inlinesReasoningIntoText) are not covered by this. Text at
  // index 2+ (after a tool search's server blocks) falls through to the joined array.
  const textContent = info?.channel === 'reasoning' ? '' : text[1] || text[0] || resolveResponseText(text);

  const event: SSEContentEvent = {
    type: info?.toolsUsed && info.toolsUsed.length > 0 ? 'tool_use' : 'content',
    text: textContent,
  };

  if (info?.toolsUsed && info.toolsUsed.length > 0) {
    // Project rather than pass the array through by reference: toolsUsed is re-emitted on
    // every streaming callback (not just the terminal one), and once a backend attaches a
    // returnValue (up to several KB, see recordToolResult) that reference would put the full
    // tool output on every SSE frame. SSEContentEvent.tools is the declared wire contract and
    // stays narrow regardless of what CompletionInfo.toolsUsed later grows.
    event.tools = info.toolsUsed.map(t => ({
      name: t.name,
      arguments: t.arguments,
      id: t.id,
      ...(typeof t.thought_signature === 'string' && t.thought_signature
        ? { thought_signature: t.thought_signature }
        : {}),
    }));
  }

  if (
    info?.inputTokens !== undefined ||
    info?.outputTokens !== undefined ||
    info?.reasoningTokens !== undefined ||
    info?.cacheReadInputTokens !== undefined ||
    info?.cacheCreationInputTokens !== undefined
  ) {
    event.usage = {
      inputTokens: info.inputTokens,
      outputTokens: info.outputTokens,
      ...(info.reasoningTokens !== undefined ? { reasoningTokens: info.reasoningTokens } : {}),
      cacheReadInputTokens: info.cacheReadInputTokens,
      cacheCreationInputTokens: info.cacheCreationInputTokens,
      ...(info.cacheWrite1hInputTokens ? { cacheWrite1hInputTokens: info.cacheWrite1hInputTokens } : {}),
    };
  }

  if (info?.creditsUsed !== undefined || info?.usdCost !== undefined) {
    event.credits = {
      used: info.creditsUsed,
      usdCost: info.usdCost,
    };
  }

  if (info?.thinking && info.thinking.length > 0) {
    event.thinking = info.thinking;
  }

  if (info?.responseFormatMode) {
    event.responseFormatMode = info.responseFormatMode;
  }

  if (info?.stopReason) {
    event.stopReason = info.stopReason;
  }

  if (info?.toolStarted) {
    event.toolStarted = { name: info.toolStarted.name, id: info.toolStarted.id };
  }

  return event;
}

/**
 * Resolve the response text carried by ONE adapter callback.
 *
 * `text` is a SPARSE array indexed by the provider's content-block/choice index - never
 * [thinking, response]. Every streaming backend declares its `streamedText` INSIDE the
 * `for await` over provider events (anthropic, openai, gemini, kimi, deepseek, xai,
 * bedrock), so one callback populates exactly the index the provider used - 2 or higher as
 * soon as two blocks precede the text, which a fixed [1]/[0] read drops entirely. The lone
 * dense shape is the non-streaming anthropic path, which pushes one entry per response text
 * block.
 *
 * Rule: join every populated entry in index order. It drops nothing at any index, and it
 * cannot merge channels - reasoning arrives on its own callback, tagged (see
 * CompletionInfo.channel), and is never pushed at all in the non-streaming path (thinking
 * blocks carry `.thinking`, not `.text`).
 */
function resolveResponseText(text: (string | null | undefined)[]): string {
  let out = '';
  for (const entry of text) {
    if (entry) out += entry;
  }
  return out;
}

/**
 * Build an SSE event for an ANONYMOUS/public caller (e.g. the embed chat widget).
 * Allowlists only what such a caller may see - assistant text plus usage/credit
 * accounting - and drops server-internal reasoning metadata: tool calls
 * (`toolsUsed` names + model-chosen arguments), extended-thinking blocks
 * (`thinking`), and `responseFormatMode`. It also withholds `usdCost` (raw
 * provider dollar cost): an anonymous widget visitor is not the account
 * holder, so the owner's model economics stay private; `creditsUsed` is the
 * only consumption signal forwarded. This is a redaction contract, so it
 * allowlists forward: any field later added to CompletionInfo stays hidden from
 * public surfaces until deliberately surfaced here.
 *
 * It does NOT scan the text. Non-reply frames are dropped on the adapter's channel tag, and
 * models that cannot be separated that way are refused before the stream opens - see
 * {@link reasoningChannelOf}. Scanning for `<think>` here would be worse than
 * useless: a model is free to write the token in its ANSWER (ask one to explain the tag),
 * and escapeThinkMarkers defangs marker-shaped text inside REASONING only, so treating it
 * as a marker truncates a legitimate paid reply. A new public caller must run the same
 * model gate before it streams.
 */
export function buildPublicSSEEvent(text: (string | null | undefined)[], info?: CompletionInfo): SSEContentEvent {
  // A tagged frame is reasoning or a raw tool artifact, never the reply. Its usage still
  // counts, so the frame is kept and only its text is dropped. Structural, not a content
  // scan: the adapter marked it at the emit site, where the two were still distinguishable.
  const responseOnly: (string | null | undefined)[] = ['', info?.channel ? '' : resolveResponseText(text)];
  if (!info) return buildSSEEvent(responseOnly, undefined);
  // Allowlist forward (not denylist): explicitly name the fields a public caller may
  // see, so a field later added to CompletionInfo stays hidden until surfaced HERE.
  // Everything not listed (toolsUsed, thinking, responseFormatMode, usdCost, and
  // any future addition) is dropped by omission.
  const safeInfo: CompletionInfo = {
    inputTokens: info.inputTokens,
    outputTokens: info.outputTokens,
    reasoningTokens: info.reasoningTokens,
    cacheReadInputTokens: info.cacheReadInputTokens,
    cacheCreationInputTokens: info.cacheCreationInputTokens,
    cacheWrite1hInputTokens: info.cacheWrite1hInputTokens,
    creditsUsed: info.creditsUsed,
  };
  return buildSSEEvent(responseOnly, safeInfo);
}

/**
 * Format error as SSE event
 * @param error - Error object or message
 * @param requestId - Correlation ID to attach, when available
 * @param code - Machine-readable classifier to attach, when the caller resolved one
 * @returns SSE error event
 */
export function formatSSEError(error: unknown, requestId?: string, code?: CompletionSseErrorCode): SSEErrorEvent {
  const message = error instanceof Error ? error.message : 'Internal server error';
  return {
    type: 'error',
    message,
    ...(requestId && { requestId }),
    ...(code && { code }),
  };
}

/**
 * Build the SSE meta event carrying the request's correlation ID.
 * Emit as the first non-keepalive event on a stream.
 * @param requestId - The request's correlation ID
 * @returns SSE meta event
 */
export function buildMetaEvent(requestId: string): SSEMetaEvent {
  return { type: 'meta', requestId };
}

/**
 * The settlement receipt for a first-party (account-holder) stream. Carries `usdCost`, so a public
 * surface that withholds it (see buildPublicSSEEvent) must not send this event.
 */
export function buildSettledEvent(settlement: {
  requestId: string;
  creditsCharged: number;
  usdCost?: number;
  runId?: string;
}): SSESettledEvent {
  return {
    type: 'settled',
    requestId: settlement.requestId,
    creditsCharged: settlement.creditsCharged,
    ...(settlement.usdCost !== undefined && { usdCost: settlement.usdCost }),
    ...(settlement.runId !== undefined && { runId: settlement.runId }),
  };
}

/**
 * Serialize SSE event to data string
 * @param event - SSE event object
 * @returns Formatted SSE data string (e.g., "data: {...}\n\n")
 */
export function serializeSSEEvent(event: SSEEvent): string {
  return `data: ${JSON.stringify(event)}\n\n`;
}

/**
 * SSE [DONE] signal
 */
export const SSE_DONE_SIGNAL = 'data: [DONE]\n\n';

/**
 * SSE keep-alive comment.
 *
 * Per the WHATWG SSE spec (§9.2), any line starting with `:` is a comment and is
 * completely ignored by the EventSource parser - no event is dispatched, no client-side
 * handling is required.
 *
 * Send periodically (every ~25s) to beat CloudFront's default 30s origin response timeout.
 * Without this, CloudFront returns a 504 if no bytes arrive within its idle window.
 */
export const SSE_KEEPALIVE = ': keep-alive\n\n';
