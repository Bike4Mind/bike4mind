import type { ModelSelectorPage } from './pages/ModelSelectorPage';

/**
 * Extracts the leading version number from a model display name as shown in the AI
 * Settings modal, e.g. "GPT-5.4" -> 5.4, "Claude Opus 4.7" -> 4.7. Returns null when
 * the name carries no version (so it can be filtered out of "latest" comparisons).
 */
export function parseModelVersion(name: string): number | null {
  const match = name.match(/(\d+(?:\.\d+)?)/);
  return match ? parseFloat(match[1]) : null;
}

/** Highest-versioned name in the list, or undefined when none carry a parseable version. */
function latestByVersion(names: string[]): string | undefined {
  return names
    .map(name => ({ name, version: parseModelVersion(name) }))
    .filter((m): m is { name: string; version: number } => m.version !== null)
    .sort((a, b) => b.version - a.version)[0]?.name;
}

export interface LatestModels {
  /** Latest available GPT text model, e.g. "GPT-5.5". undefined when none are enabled. */
  gpt?: string;
  /** Latest available Claude (Opus preferred), e.g. "Claude Opus 4.8". undefined when none. */
  claude?: string;
}

/**
 * Reads the AI Settings modal and returns the latest available GPT and Claude as the
 * CURRENT environment exposes them ("latest" = highest version within the family).
 * Claude prefers the Opus tier (the tier the latency matrix has always used) and falls
 * back to any Claude tier if no Opus is enabled in this environment.
 *
 * Single source of truth for "latest": the CI discovery job calls it to build the
 * full-matrix model list, and resolveSelectedModel calls it for local runs. Replaces the
 * old hard-coded ['GPT-5.4', 'Claude Opus 4.7'] pair, which silently went stale as models
 * came and went across deployments (staging may expose Claude Opus 4.8 while a preview env
 * only has 4.7, and a hard-coded name simply fails to select).
 */
export async function getLatestModels(modelSelector: ModelSelectorPage): Promise<LatestModels> {
  // One modal open/close for both searches.
  const [gptMatches, claudeMatches] = await modelSelector.getAvailableModelNamesAcross(['GPT', 'Claude']);

  // The modal search matches a card's name OR description, so each result list can include
  // cross-family entries (e.g. a GPT card whose description compares it to Claude). Filter
  // each list to its own family by name before ranking.
  // Also exclude non-text "GPT-*" entries (image/video/audio) that share the GPT prefix.
  const gptNames = gptMatches.filter(n => /^gpt/i.test(n) && !/image|video|sora|audio|tts|whisper|realtime/i.test(n));
  const claudeNames = claudeMatches.filter(n => /claude/i.test(n));

  return {
    gpt: latestByVersion(gptNames),
    // Prefer Opus; fall back to any Claude tier - never a non-Claude model.
    claude: latestByVersion(claudeNames.filter(n => /opus/i.test(n))) ?? latestByVersion(claudeNames),
  };
}

let cachedModel: string | undefined;

/**
 * Resolves the model a latency spec should exercise.
 *
 * In CI the workflow always sets AI_MODEL per matrix cell - the full-matrix branch fans
 * out one cell per discovered model (see the discovery job + getLatestModels), while the
 * single-cell and all-specs branches use the dispatch-selected model - so the override
 * path is what runs there. The modal-discovery path below is the local-dev fallback only.
 */
export async function resolveSelectedModel(modelSelector: ModelSelectorPage): Promise<string> {
  const override = process.env.AI_MODEL?.trim();
  if (override) return override;
  if (cachedModel) return cachedModel;

  const { gpt, claude } = await getLatestModels(modelSelector);
  const candidates = [gpt, claude].filter((m): m is string => !!m);
  if (candidates.length === 0) {
    throw new Error('AI latency suite: no GPT or Claude models available in this environment.');
  }
  // Local fallback only - pick one at random (CI never reaches here, it sets AI_MODEL).
  cachedModel = candidates[Math.floor(Math.random() * candidates.length)];
  return cachedModel;
}

export const dailySeed = new Date()
  .toDateString()
  .split('')
  .reduce((acc, c) => acc * 31 + c.charCodeAt(0), 0);

export function seededRandom(seed: number) {
  let s = seed;
  return () => {
    s ^= s << 13;
    s ^= s >> 17;
    s ^= s << 5;
    return (s >>> 0) / 0x100000000;
  };
}

export function pickDeterministic<T>(arr: T[], count: number, seed: number): T[] {
  const rand = seededRandom(seed);
  const shuffled = [...arr];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  return shuffled.slice(0, count);
}

export interface PromptScenario {
  id: string;
  prompt: string;
  expectedKeywords: string[];
  /**
   * The reply's deliverable is a generated image (rendered as `ai-response-image`, or as
   * `image-job-card-image` when the chat image tool runs it as an image job). Success is
   * asserted on the rendered image, not on text keywords - an image-only reply carries no prose,
   * so keyword-on-text is a false negative for it. Also grants the image-generation time budget.
   */
  expectsImage?: boolean;
  /**
   * The reply streams an artifact (shows the "Generating artifact..." placeholder) before its
   * text is final. Grants the image-generation time budget and waits for the placeholder to clear
   * before scraping text, so the keyword check reads the resolved article rather than the spinner.
   * The keyword check then reads the reply text plus the text inside the artifact's inline
   * preview, hidden pages included, so a reply that is only an artifact card is judged on the
   * artifact itself.
   */
  generatesArtifact?: boolean;
  /**
   * Per-response streaming budget, in seconds, for a prompt whose long pole is tool work rather
   * than token output. A web-search-heavy turn can spend minutes gathering sources before it emits
   * a single character, and until then the streaming wait has no reply text of its own to finish
   * on - so a budget sized for plain streaming fails it as a hang. Omit for prompts that start
   * streaming promptly; the suite's thresholdSec applies.
   *
   * TEXT prompts only. Image/artifact prompts always take TIMEOUTS.IMAGE_GENERATION, so setting
   * this alongside expectsImage/generatesArtifact would be silently ignored - the suite factory
   * rejects that combination rather than letting it read as configuration that does nothing.
   */
  textStreamingBudgetSec?: number;
}

/** One `POST /api/v1/turns` completion the page made during a timed attempt. */
export interface CompletionRef {
  /** The completion's quest id: the key its `[ToolRound]` log lines carry. */
  questId: string;
  sessionId?: string;
  /** `X-Request-ID` of the API call; joins API-side logs only (the worker logs under its own id). */
  requestId?: string;
  receivedAt: string;
}

/**
 * Which completion(s) a row timed. Only `captured` (exactly one completion) is attributable to a
 * single set of ToolRound logs; a resend inside one attempt is `ambiguous`, never collapsed.
 */
export interface PromptCorrelation {
  status: 'captured' | 'missing' | 'ambiguous';
  completions: CompletionRef[];
  /** ISO time of Enter, and of the stream ending. */
  sentAt?: string;
  streamEndAt?: string;
  /**
   * Quest `fallbackInfo`, or 'unknown' when the quest could not be read. null means the poll body
   * reports none; a dropped or cleared record also reads null.
   */
  fallback: Record<string, unknown> | null | 'unknown';
  /** Quests do not persist the effective reasoning effort. */
  effort: 'unknown';
}

export interface PromptResult {
  id: string;
  prompt: string;
  response: string;
  /** Token-stream latency only (send -> stop-generation button gone), excluding image/artifact render. */
  responseTimeMs: number;
  responseTimeSec: number;
  responseRateCharsPerSec: number;
  /** Image render / artifact settle time after the stream ended; 0 for plain text prompts. */
  renderTimeMs: number;
  renderTimeSec: number;
  /**
   * True when the stream window timed a deliverable: declared up front (image/artifact prompt) or
   * detected afterwards (see unexpectedArtifact). Even measured stream-only their window runs for
   * minutes, so they are excluded from the gated latency median, which must stay a text-streaming
   * signal that still catches a real text regression. Absent (falsy) for chat replies.
   */
  measuresDeliverable?: boolean;
  /**
   * A prompt NOT flagged generatesArtifact answered with an artifact card instead of a chat reply.
   * Its stream window then times artifact generation, not chat streaming, so the result is also
   * marked measuresDeliverable (out of the gated median) and surfaced in the summary and the
   * workflow table rather than dropped silently. Absent (falsy) otherwise.
   */
  unexpectedArtifact?: boolean;
  /**
   * The prompt never finished: responseTimeSec is the elapsed time when it was abandoned, a FLOOR
   * on the real latency rather than a measurement of it. Recorded so a timed-out prompt still
   * counts in the gated median, and fails the cell outright unless a later attempt completed (see
   * latencyBreach). Absent (falsy) for prompts that completed.
   */
  incomplete?: boolean;
  /**
   * Playwright retry index of the attempt that produced this row (0 = first run). Absent on rows
   * written before it was recorded, which read as 0.
   */
  attempt?: number;
  /**
   * A later attempt of the same prompt exists. The row stays in the results and the gated median
   * as a real observation; only the latest attempt decides whether the prompt "never finished".
   */
  retried?: boolean;
  /**
   * Send (Enter) -> first answer text in the reply's markdown, at the 250ms poll granularity.
   * Absent when no answer text was seen (image-only replies, or abandoned before the first token).
   */
  firstTokenMs?: number;
  firstTokenSec?: number;
  /** Absent on rows written before correlation was recorded. */
  correlation?: PromptCorrelation;
}
