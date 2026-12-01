import { Logger } from '@bike4mind/observability';

/**
 * Attaches a tool call's outcome onto its `toolsUsed` entry so it survives into
 * `promptMeta.functionCalls.returnValue`/`.success` (see ChatCompletionProcess.ts's mapper
 * and utils.ts's `replayableToolCalls`, which gates a whole replay path on at least one
 * recorded `returnValue`). Every backend pushes a `toolsUsed` entry before executing the
 * tool and only learns the real outcome a few lines later - this is the merge-back.
 */

/**
 * Cap applied to a persisted `returnValue` before it reaches Mongo (chars, not bytes). Also the
 * cap on what a later turn replays back to the model for this call (utils.ts's Priority 2
 * reconstruction reads the same persisted, already-truncated value) - this is not a
 * persistence-only limit, it is what a continued conversation sees of an older tool result too.
 */
export const MAX_RECORDED_TOOL_RESULT_CHARS = 8_000;

export const TOOL_RESULT_TRUNCATION_NOTICE = '\n[tool result truncated]';

/** Cap on the in-memory full result (chars). */
export const MAX_FULL_TOOL_RESULT_CHARS = 200_000;

export type FullToolResult = { text: string; truncated: boolean };

const FULL_TOOL_RESULT_KEY = '__b4mFullToolResult';

export type RecordableToolUse = {
  name: string;
  arguments?: string;
  /** Tool use ID for Anthropic API tool pairing */
  id?: string;
  returnValue?: string;
  success?: boolean;
  /** Wall-clock ms the tool took to run, success or failure. Undefined when the caller has none. */
  executionTime?: number;
  /** Gemini's signature for this call, streamed so a client-run tool loop can echo it back. */
  thought_signature?: string;
};

export function truncateToolResult(observation: string): string {
  if (observation.length <= MAX_RECORDED_TOOL_RESULT_CHARS) return observation;
  return observation.slice(0, MAX_RECORDED_TOOL_RESULT_CHARS) + TOOL_RESULT_TRUNCATION_NOTICE;
}

/**
 * Keeps the untruncated result on the entry for the reply parser's echo check (see
 * buildToolEchoSources in services). It is non-enumerable so JSON.stringify and spreads skip it:
 * `toolsUsed` also leaves the process whole (Research Mode streams each callback's completionInfo
 * over the websocket, where API Gateway caps a post at 128 KB), and it must never be persisted.
 */
export function attachFullToolResult(entry: object, observation: unknown): void {
  const text = String(observation);
  const value: FullToolResult = {
    text: text.slice(0, MAX_FULL_TOOL_RESULT_CHARS),
    truncated: text.length > MAX_FULL_TOOL_RESULT_CHARS,
  };
  Object.defineProperty(entry, FULL_TOOL_RESULT_KEY, { value, enumerable: false, configurable: true, writable: true });
}

export function getFullToolResult(entry: object): FullToolResult | undefined {
  return Object.getOwnPropertyDescriptor(entry, FULL_TOOL_RESULT_KEY)?.value as FullToolResult | undefined;
}

/**
 * Finds the NOT-YET-STAMPED `toolsUsed` entry for this call (id-first, falling back to the
 * first unstamped entry with the same name when a provider omitted an id) and attaches the
 * truncated result. The "not yet stamped" filter (`success === undefined`) is what keeps this
 * safe across recursive tool-call turns: `toolsUsed` accumulates across rounds, so a later
 * turn's call to the same tool must not overwrite an earlier turn's already-recorded entry.
 * Never throws - a call with no matching entry (e.g. one filtered out before execution) is a
 * silent no-op, matching the tolerance the existing normalize-by-id sites already have.
 */
export function recordToolResult(
  toolsUsed: RecordableToolUse[],
  call: { id?: string; name: string },
  observation: string,
  success: boolean,
  executionTimeMs?: number
): void {
  const wantId = call.id || undefined;
  const entry = toolsUsed.find(
    t => t.success === undefined && t.name === call.name && (wantId === undefined || t.id === wantId)
  );
  if (!entry) {
    // Tolerated (see doc comment above), but a future backend wired with the wrong id field
    // would silently record nothing forever with no signal anywhere - this is that signal.
    Logger.globalInstance.debug(
      `[recordToolResult] no unstamped toolsUsed entry matched name=${call.name} id=${call.id ?? '(none)'} - result not recorded`
    );
    return;
  }
  entry.returnValue = truncateToolResult(String(observation));
  attachFullToolResult(entry, observation);
  entry.success = success;
  // Left undefined (rather than defaulted to e.g. 0) when the caller has no timing - see
  // RecordableToolUse's doc comment.
  if (executionTimeMs !== undefined) entry.executionTime = executionTimeMs;
}
