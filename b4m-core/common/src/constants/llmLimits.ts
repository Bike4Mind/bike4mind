/**
 * Largest legacy thinking budget (`budget_tokens`) a request may ask for. Anthropic rejects rather
 * than clamps an oversized budget, and the budget raises the max_tokens a turn is sent with, so it
 * is bounded both at the request schemas and where the adapter consumes it (buildThinkingParams).
 */
export const MAX_THINKING_BUDGET_TOKENS = 32_000;

/**
 * Most tool-call rounds a session may set (`maxToolCalls`); the adapters default to
 * DEFAULT_MAX_TOOL_CALLS (llm-adapters backend.ts). Bounded at the session schemas and clamped
 * where ChatCompletionProcess reads it, so a stored or cloned session cannot exceed it either.
 */
export const MAX_TOOL_CALLS_CEILING = 50;

/** Per-completion caps on the knowledge-base tools; a session may override them within the bounds. */
export const KB_TOOL_LIMIT_MIN = 1;
export const KB_TOOL_LIMIT_MAX = 10;
export const DEFAULT_KB_MAX_SEARCHES = 3;
export const DEFAULT_KB_MAX_RETRIEVES = 2;

/** The session's override when it is an integer within bounds, else the default. */
export function resolveKbToolLimit(override: number | undefined, fallback: number): number {
  return Number.isInteger(override) && override! >= KB_TOOL_LIMIT_MIN && override! <= KB_TOOL_LIMIT_MAX
    ? (override as number)
    : fallback;
}

/**
 * Deep Research ceilings, matching what the settings modal and research tasks offer. Bounded at
 * the request schemas and clamped in performDeepResearch, so no caller can run past them.
 */
export const DEEP_RESEARCH_MAX_DEPTH = 10;
/** In minutes. */
export const DEEP_RESEARCH_MAX_DURATION_MIN = 10;
