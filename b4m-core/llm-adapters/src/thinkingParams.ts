import {
  ADAPTIVE_THINKING_MAX_TOKENS_FLOOR,
  ANTHROPIC_OUTPUT_CONFIG_EFFORT_MODELS,
  ChatModels,
  claudeFamilyVersion,
  CONTEXT_WINDOW_SAFETY_BUFFER_TOKENS,
  ModelBackend,
  NO_TEMPERATURE_MODELS,
  REASONING_SUPPORTED_MODELS,
  type IMessage,
  type ModelInfo,
  type QueryComplexityType,
  type ReasoningEffort,
  MAX_THINKING_BUDGET_TOKENS,
} from '@bike4mind/common';
import { isKimiThinkingAlwaysOn } from './kimiParams';
import { isSubqModel } from './subqParams';

/**
 * Thinking parameter shapes for the Anthropic Messages API.
 *
 * - Legacy (Claude 3.7 through 4.6): `thinking: { type: "enabled", budget_tokens }`
 * - Adaptive (Claude 4.7+): `thinking: { type: "adaptive" }` + `output_config: { effort }`
 */
export type ThinkingConfig =
  | { thinking: { type: 'enabled'; budget_tokens: number }; output_config?: never }
  | { thinking: { type: 'adaptive' }; output_config: { effort: AnthropicEffort } };

/**
 * Anthropic's effort vocabulary for `output_config.effort`, which is not OpenAI's and
 * not B4M's. All five are GA on the current Claude models; Opus 5 accepts every one and
 * defaults to 'high', Opus 5.5 defaults to 'medium' and cannot disable thinking at all,
 * so there is no "off" level to express and none is offered here.
 *
 * @see ANTHROPIC_OUTPUT_CONFIG_EFFORT_MODELS for which ids take the parameter, and why
 * that set is not OpenAI's REASONING_SUPPORTED_MODELS.
 */
export const ANTHROPIC_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type AnthropicEffort = (typeof ANTHROPIC_EFFORT_LEVELS)[number];

/**
 * The effort resolveAnthropicEffort sends when the caller states none: 'high' normally,
 * 'medium' for QuestMaster and for the MEDIUM_DEFAULT_EFFORT_FAMILIES models. The backends
 * call it only on a turn with thinking enabled; a turn without thinking and without a
 * reasoningEffort plan sends no effort and runs at the provider's own default, which is
 * also 'medium' for those models.
 */
export const DEFAULT_ANTHROPIC_EFFORT: AnthropicEffort = 'high';
export const DEFAULT_QUEST_MASTER_ANTHROPIC_EFFORT: AnthropicEffort = 'medium';

/**
 * Claude family-versions (claudeFamilyVersion) whose unstated effort is 'medium' rather than
 * DEFAULT_ANTHROPIC_EFFORT, matched across direct, Bedrock-scoped, dated and suffixed ids. A
 * new family-version keeps 'high' until it is added here.
 */
export const MEDIUM_DEFAULT_EFFORT_FAMILIES: ReadonlySet<string> = new Set(['opus-5-5', 'haiku-5-5']);

function hasMediumDefaultEffort(model: string): boolean {
  const familyVersion = claudeFamilyVersion(model);
  return familyVersion !== null && MEDIUM_DEFAULT_EFFORT_FAMILIES.has(familyVersion);
}

/**
 * B4M's six-level `ReasoningEffort` onto Anthropic's five.
 *
 * 'low' | 'medium' | 'high' | 'xhigh' pass through unchanged: the names mean the same
 * depth on both sides. Deliberately NOT the Kimi/DeepSeek treatment of promoting 'xhigh'
 * to the provider's top level - those providers have three levels and no 'xhigh', so the
 * promotion loses nothing. Anthropic has both, and promoting would silently buy (and bill)
 * more reasoning than was asked for.
 *
 * 'none' and 'minimal' are OpenAI levels with no Anthropic counterpart, and they never
 * reach the wire. They resolve to 'low' rather than to omission because omitting the
 * parameter leaves the caller on the model's default ('high' or 'medium'), so dropping a
 * least-effort request would bill MORE reasoning than was asked for, not less. 'low' is
 * the least Anthropic can express.
 *
 * Anthropic's 'max' is unreachable from this vocabulary on purpose: `ReasoningEffort` is
 * shared with the OpenAI path, which forwards it to `reasoning_effort` verbatim, and 'max'
 * is not an OpenAI level. Callers that want 'max' pass `ICompletionOptions.anthropicEffort`,
 * which is typed in Anthropic's own vocabulary.
 */
export function toAnthropicEffort(effort: ReasoningEffort | undefined): AnthropicEffort | undefined {
  switch (effort) {
    case 'none':
    case 'minimal':
    case 'low':
      return 'low';
    case 'medium':
      return 'medium';
    case 'high':
      return 'high';
    case 'xhigh':
      return 'xhigh';
    default:
      return undefined;
  }
}

/**
 * Whether this model takes `output_config.effort`.
 *
 * Set first, then the record: ANTHROPIC_OUTPUT_CONFIG_EFFORT_MODELS is what the shipped
 * build asserts, and `thinkingStyle: 'adaptive'` is the same statement in record form for
 * a model only the catalog knows - the same table-first/record-second shape
 * anthropicBackend's omitsSamplingParams uses, and the two agree on every id in the table
 * today.
 */
export function supportsAnthropicEffort(model: string, modelInfo: ModelInfo | undefined): boolean {
  return ANTHROPIC_OUTPUT_CONFIG_EFFORT_MODELS.has(model) || modelInfo?.thinkingStyle === 'adaptive';
}

/**
 * The effort for one Claude turn. Precedence: the Anthropic-native option, then the
 * cross-provider `reasoningEffort` mapped into Anthropic's vocabulary, then the default
 * for the turn type and model.
 */
export function resolveAnthropicEffort(input: {
  model?: string;
  questMaster?: boolean;
  anthropicEffort?: AnthropicEffort;
  reasoningEffort?: ReasoningEffort;
}): AnthropicEffort {
  return (
    input.anthropicEffort ??
    toAnthropicEffort(input.reasoningEffort) ??
    (input.questMaster === true
      ? DEFAULT_QUEST_MASTER_ANTHROPIC_EFFORT
      : input.model !== undefined && hasMediumDefaultEffort(input.model)
        ? 'medium'
        : DEFAULT_ANTHROPIC_EFFORT)
  );
}

// Lives in common so the settings UI can warn against the same number this module sizes with.
export { ADAPTIVE_THINKING_MAX_TOKENS_FLOOR };

/**
 * Room reserved for the visible answer above a legacy thinking budget. The API rejects a
 * thinking budget that is not strictly below max_tokens, and a budget that merely squeaks
 * under it starves the answer instead, so anything that moves either value has to preserve
 * this gap - see the non-streaming clamp in anthropicBackend.
 */
export const THINKING_ANSWER_HEADROOM_TOKENS = 1000;

/**
 * Reasoning-inside-the-budget ids that none of the shape checks below can infer.
 *
 * Bedrock's Kimi always reasons, but it is not Anthropic-adaptive, does not take
 * `reasoning_effort`, and sends plain `max_tokens` - so it looks like an ordinary
 * model at every seam we can inspect. Bedrock copies the monologue inline into
 * `content` (see bedrockBackend/moonshot.ts) and caps output at 16K, so the floor
 * resolves to that entire cap, which is the only value leaving room for an answer
 * after a long trace.
 *
 * Bedrock DeepSeek R1 is the same shape: its monologue is inlined into `content`
 * (see bedrockBackend/deepseek.ts), it matches no shape check, and its 32K cap
 * becomes the floor for the same reason.
 *
 * DeepSeek Flash and V4 Pro miss every clause for their own set of reasons: no
 * `thinkingStyle` (that field is Anthropic's), absent from the OpenAI-only
 * REASONING_SUPPORTED_MODELS, and DEEPSEEK_PROFILE declares plain `max_tokens`
 * rather than `max_completion_tokens` because that is the parameter DeepSeek
 * takes. Both reason on every turn by default at effort 'high', spend those
 * tokens inside `max_tokens`, and a 4096 budget against their multi-hundred-K
 * caps is consumed by the monologue alone: the turn comes back
 * `finish_reason: 'length'` with no content and deepseekBackend throws.
 *
 * Direct Kimi K3 always reasons and spends it inside `max_completion_tokens` (see the
 * empty-turn guard in kimiBackend), but its row carries no dispatch profile to say so.
 * Direct K2.7-code (thinking cannot be turned off) and K2.6 (thinks unless told otherwise,
 * see kimiParams) are the same shape.
 *
 * SubQ Savant always reasons (it cannot be turned off) inside plain `max_tokens`, and SUBQ_PROFILE
 * declares that parameter, so no shape check sees it either.
 */
const REASONS_WITHIN_OUTPUT_BUDGET_IDS: ReadonlySet<string> = new Set<string>([
  ChatModels.KIMI_K2_THINKING_BEDROCK,
  ChatModels.KIMI_K2_5_BEDROCK,
  ChatModels.DEEPSEEK_R1_BEDROCK,
  ChatModels.DEEPSEEK_FLASH,
  ChatModels.DEEPSEEK_V4_PRO,
  ChatModels.KIMI_K3,
  ChatModels.KIMI_K3_1_PRO,
  ChatModels.KIMI_K2_7_CODE,
  ChatModels.KIMI_K2_7_CODE_HIGHSPEED,
  ChatModels.KIMI_K2_6,
  ChatModels.SUBQ_SAVANT_1_4,
  ChatModels.SUBQ_SAVANT_1_5,
]);

/**
 * Whether the model spends reasoning tokens inside its output budget on every turn,
 * which is what makes a small budget produce an empty visible reply rather than a
 * short one. Provider-agnostic on purpose: the trap is identical whether the tokens
 * are Anthropic extended thinking inside max_tokens or OpenAI reasoning inside
 * max_completion_tokens.
 *
 * Deliberately NOT keyed on can_think alone. Anthropic legacy models set it too, but
 * their thinking is opt-in and separately budgeted, so they do not starve at a small
 * default and should not pay for headroom they will not use.
 *
 * The last clause is the catalog-only case: a reasoning-shaped model we never
 * hardcoded still declares a reasoning-shaped max-tokens param, which openaiBackend
 * already pairs with can_think for the same "not in our tables" reason.
 */
export function reasonsWithinOutputBudget(modelInfo: ModelInfo): boolean {
  if (modelInfo.thinkingStyle === 'adaptive') return true;
  if (REASONING_SUPPORTED_MODELS.has(modelInfo.id)) return true;
  if (REASONS_WITHIN_OUTPUT_BUDGET_IDS.has(modelInfo.id)) return true;
  return modelInfo.dispatchProfile?.maxTokensParam === 'max_completion_tokens' && modelInfo.can_think === true;
}

// Headroom for thinking tokens, which count against Gemini's maxOutputTokens.
export const GEMINI_THINKING_RESERVE_TOKENS = 16_000;

/**
 * True when geminiBackend sizes this model's output cap with geminiThinkingOutputCap instead of
 * sending the requested maxTokens as-is.
 */
export function usesGeminiThinkingOutputCap(modelInfo: ModelInfo): boolean {
  const servedByGemini = modelInfo.adapterFamily
    ? modelInfo.adapterFamily === 'gemini'
    : modelInfo.backend === ModelBackend.Gemini;
  return servedByGemini && modelInfo.can_think === true;
}

/**
 * The maxOutputTokens geminiBackend sends for a thinking model: the caller's cap plus thinking
 * headroom, clamped to the declared cap. callerCapBinds is false when the declared cap is the
 * tighter bound. completionMeter holds this same number, so both must call this one function.
 */
export function geminiThinkingOutputCap(
  modelInfo: ModelInfo,
  callerCap: number
): { maxOutputTokens: number; callerCapBinds: boolean } {
  const wanted = callerCap + GEMINI_THINKING_RESERVE_TOKENS;
  // Assumes no live can_think row has max_tokens below the reserve: it would get its catalog cap and no thinking bound.
  const ceiling = (modelInfo.maxOutputTokensDerived ? undefined : usableTokenCount(modelInfo.max_tokens)) ?? Infinity;
  return { maxOutputTokens: Math.min(ceiling, wanted), callerCapBinds: wanted < ceiling };
}

/**
 * Resolves the output budget to send as the model's max-tokens param.
 *
 * The distinction that matters: `requested` being undefined means the caller
 * expressed no preference, which is the only case we are free to size for the
 * model. An explicit number is a deliberate choice and is never raised - raising
 * it would silently exceed the budget the caller asked for, and it also feeds the
 * credit pre-reservation and shrinks the usable input window, so a "harmless"
 * bump is neither harmless nor invisible. Explicit values are still clamped down
 * to the model's own cap, since over-requesting 400s the whole turn.
 *
 * Thinking Gemini models with a declared cap default to that cap when unset.
 *
 * Models that reason inside the output budget default to
 * ADAPTIVE_THINKING_MAX_TOKENS_FLOOR, clamped to their own cap: a small default can
 * be consumed entirely by reasoning, leaving an empty visible reply. "Their own cap"
 * means a DECLARED one - a cap toModelInfo derived is only a default, and clamping
 * such a model to it reproduces that same starvation, so derivedOutputCeiling stands
 * in for it. Every path that has a usable cap ends in a clamp against it; a model with
 * no usable cap at all (line 138) is a different, deliberate exception - see its comment.
 */
export function resolveOutputMaxTokens({
  requested,
  fallback,
  modelInfo,
  modelMaxOutputTokens,
}: {
  requested: number | undefined;
  /** Default for models that do not reason inside the output budget. */
  fallback: number;
  modelInfo: ModelInfo;
  /**
   * The model's own output cap, which clamps the resolved budget. Expected to be
   * `modelInfo.max_tokens`, since `modelInfo.maxOutputTokensDerived` is what says whether
   * this value was declared. Typed optional deliberately: `ModelInfo.max_tokens` is declared
   * `number`, but that is a claim about catalog data rather than a guarantee about it - a row
   * assembled anywhere other than toModelInfo can omit it. Callers must be able to pass what
   * they actually have.
   */
  modelMaxOutputTokens: number | undefined;
}): number {
  const reasonsWithinBudget = reasonsWithinOutputBudget(modelInfo);
  const cap = usableTokenCount(modelMaxOutputTokens);
  // Gemini counts thinking inside maxOutputTokens; keep in sync with geminiBackend.getGenerationConfig,
  // which only bounds thinking when the cap binds. The web client sends the model max too.
  const unsetDefault =
    modelInfo.backend === ModelBackend.Gemini &&
    modelInfo.can_think === true &&
    cap !== undefined &&
    modelInfo.maxOutputTokensDerived !== true
      ? cap
      : fallback;
  const preferred =
    usableTokenCount(requested) ?? (reasonsWithinBudget ? ADAPTIVE_THINKING_MAX_TOKENS_FLOOR : unsetDefault);
  // An unusable cap must not clamp. `Math.min(n, undefined)` is NaN, and this result sizes
  // a credit reservation downstream, so the resolver has to be total or a malformed catalog
  // row puts NaN on a money path. Substituting `fallback` instead would be a sizing decision
  // wearing a safety hat: it would silently shrink an explicit request and re-pin a
  // reasons-within-the-budget model to 4096, which is the starvation this function prevents.
  if (cap === undefined) return preferred;
  // A DERIVED cap (toModelInfo's substitute for a row that declares none) states nothing about
  // the model, so for a model that reasons inside its output budget it must not be the ceiling:
  // min(64000, 4096) is exactly the starvation above, arrived at from a default rather than from
  // data. It is replaced by a ceiling this build can defend, never simply removed.
  if (modelInfo.maxOutputTokensDerived === true && reasonsWithinBudget) {
    return Math.min(preferred, derivedOutputCeiling(modelInfo, cap));
  }
  return Math.min(preferred, cap);
}

/**
 * The reasoning floor an explicit budget falls below, or undefined when it does not. Telemetry
 * only: resolveOutputMaxTokens still honors the budget, so callers log it (through
 * sentBelowReasoningFloor in modelSizing.ts, which also accounts for thinking) to trace a reply that
 * ends empty at max_tokens back to a low setting. The floor is what an unstated budget resolves to
 * on this model, so a budget at a model cap below ADAPTIVE_THINKING_MAX_TOKENS_FLOOR is not reported.
 */
export function belowReasoningFloor(
  args: Parameters<typeof resolveOutputMaxTokens>[0]
): { requested: number; floor: number } | undefined {
  const requested = usableTokenCount(args.requested);
  if (requested === undefined || !reasonsWithinOutputBudget(args.modelInfo)) return undefined;
  const floor = resolveOutputMaxTokens({ ...args, requested: undefined });
  return requested < floor ? { requested, floor } : undefined;
}

/**
 * The ceiling to use in place of a derived cap. Two bounds, whichever is larger:
 *
 * - the derived cap itself, so this can only ever raise a budget, never shrink one; and
 * - the adaptive floor, bounded by half the context window after the safety buffer - the same
 *   split catalogWrite applies to a window that cannot fund the default output reserve.
 *
 * The window share is what keeps this honest: contextWindow is the INPUT+output budget, so handing
 * the whole of it to output would make every non-empty prompt exceed the window and 400 the turn.
 * Half of it leaves the prompt at least as much room as the answer.
 */
function derivedOutputCeiling(modelInfo: ModelInfo, derivedCap: number): number {
  const window = usableTokenCount(modelInfo.contextWindow);
  if (window === undefined) return derivedCap;
  const windowShare = Math.floor((window - CONTEXT_WINDOW_SAFETY_BUFFER_TOKENS) / 2);
  return Math.max(derivedCap, Math.min(ADAPTIVE_THINKING_MAX_TOKENS_FLOOR, windowShare));
}

/**
 * Token counts reaching this module come from catalog rows and external callers, so they are
 * only trustworthy when finite and positive - a zero or negative cap would clamp the budget
 * to an unsendable value just as surely as NaN poisons it.
 */
export function usableTokenCount(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

export interface ThinkingResult {
  /** The thinking parameter object to spread into the API request body */
  thinkingConfig: ThinkingConfig;
  /** The max_tokens value to use (ensures headroom beyond thinking budget) */
  maxTokens: number;
  /** Temperature constraint: 1 where thinking requires it, delete where the model takes no sampling params */
  temperature: number | 'delete';
}

function omitsThinkingTemperature(model: string, modelInfo: ModelInfo): boolean {
  return NO_TEMPERATURE_MODELS.has(model) || modelInfo.acceptsSamplingParams === false;
}

/**
 * Builds the correct thinking parameters for an Anthropic API call based on
 * the model's thinkingStyle. Handles legacy vs adaptive API contracts,
 * max_tokens floor, and temperature/top_p constraints.
 *
 * @param model - The model ID string
 * @param modelInfo - The ModelInfo object for this model
 * @param budgetTokens - The desired thinking budget (used for legacy models; ignored for adaptive)
 * @param currentMaxTokens - The caller-supplied max_tokens value
 * @param effort - The effort level for adaptive models (default: DEFAULT_ANTHROPIC_EFFORT)
 */
export function buildThinkingParams(
  model: string,
  modelInfo: ModelInfo,
  budgetTokens: number,
  currentMaxTokens: number,
  effort: AnthropicEffort = DEFAULT_ANTHROPIC_EFFORT
): ThinkingResult {
  const isAdaptive = supportsAnthropicEffort(model, modelInfo);
  const rejectsTemperature = omitsThinkingTemperature(model, modelInfo);

  if (isAdaptive) {
    // Adaptive models self-manage thinking allocation within max_tokens, and
    // max_tokens is a *ceiling* (they stop at end_turn) - not a target - so a
    // larger floor costs nothing on normal short replies but prevents large
    // artifacts from colliding with the extended-thinking budget. At 32K a
    // ~10-11K-token HTML artifact plus high-effort thinking could exceed the
    // shared budget and get truncated mid-tag; 64K leaves ample room
    // for both while staying well under these models' 128K output capability.
    const maxTokens = Math.max(currentMaxTokens, ADAPTIVE_THINKING_MAX_TOKENS_FLOOR);

    return {
      thinkingConfig: {
        thinking: { type: 'adaptive' },
        output_config: { effort },
      },
      maxTokens,
      temperature: rejectsTemperature ? 'delete' : 1,
    };
  }

  // Legacy models: explicit budget_tokens, inflate max_tokens to fit. The budget is clamped here as
  // well as at the request schemas, so no path can send (and bill) a larger one.
  const budget = Math.min(budgetTokens, MAX_THINKING_BUDGET_TOKENS);
  const maxTokens = Math.max(currentMaxTokens, budget + THINKING_ANSWER_HEADROOM_TOKENS);

  return {
    thinkingConfig: {
      thinking: { type: 'enabled', budget_tokens: budget },
    },
    maxTokens,
    temperature: rejectsTemperature ? 'delete' : 1,
  };
}

/**
 * How each adaptive model turns thinking off, for the ids that can. Omitting `thinking`
 * does not do it: Sonnet 5 and Opus 5 then think adaptively at the default effort.
 * Opus 5.5 and the Fable line 400 on any off switch, so they are absent and a `none`
 * request runs them at the lowest effort instead. A new adaptive model must be classified
 * here (listed with its off switch, or deliberately left out).
 */
const ADAPTIVE_THINKING_OFF_SWITCH: ReadonlyMap<string, 'disabled' | 'between_tools'> = new Map([
  [ChatModels.CLAUDE_4_7_OPUS, 'disabled'],
  [ChatModels.CLAUDE_4_7_OPUS_BEDROCK, 'disabled'],
  [ChatModels.CLAUDE_4_8_OPUS, 'disabled'],
  [ChatModels.CLAUDE_4_8_OPUS_BEDROCK, 'disabled'],
  [ChatModels.CLAUDE_5_SONNET, 'disabled'],
  [ChatModels.CLAUDE_5_SONNET_BEDROCK, 'disabled'],
  [ChatModels.CLAUDE_5_OPUS, 'disabled'],
  [ChatModels.CLAUDE_5_OPUS_BEDROCK, 'disabled'],
  [ChatModels.CLAUDE_5_5_HAIKU, 'disabled'],
  [ChatModels.CLAUDE_5_5_HAIKU_BEDROCK, 'disabled'],
  // Sonnet 5.5 rejects `disabled`; `between_tools` is its off switch.
  [ChatModels.CLAUDE_5_5_SONNET, 'between_tools'],
  [ChatModels.CLAUDE_5_5_SONNET_BEDROCK, 'between_tools'],
]);

/**
 * Adaptive models that think when `thinking` is omitted. Opus 4.7 and 4.8 are adaptive and
 * can be switched off, but they do NOT think unless `thinking: {type: "adaptive"}` is sent:
 * defaulting their effort would turn thinking on for a caller who never asked for it, so
 * they are absent. A new adaptive model belongs here only if it thinks unasked.
 */
const ADAPTIVE_THINKING_BY_DEFAULT: ReadonlySet<string> = new Set([
  ChatModels.CLAUDE_5_SONNET,
  ChatModels.CLAUDE_5_SONNET_BEDROCK,
  ChatModels.CLAUDE_5_5_SONNET,
  ChatModels.CLAUDE_5_5_SONNET_BEDROCK,
  ChatModels.CLAUDE_FABLE_5,
  ChatModels.CLAUDE_FABLE_5_1,
  ChatModels.CLAUDE_FABLE_5_2,
  ChatModels.CLAUDE_FABLE_5_BEDROCK,
  ChatModels.CLAUDE_FABLE_5_1_BEDROCK,
  ChatModels.CLAUDE_5_OPUS,
  ChatModels.CLAUDE_5_OPUS_BEDROCK,
  ChatModels.CLAUDE_5_5_OPUS,
  ChatModels.CLAUDE_5_5_OPUS_BEDROCK,
  ChatModels.CLAUDE_5_5_HAIKU,
  ChatModels.CLAUDE_5_5_HAIKU_BEDROCK,
]);

/** Legacy `budget_tokens` per effort; `high` matches the chat path's 16K default. */
const LEGACY_EFFORT_BUDGET_TOKENS: Record<PlannedAnthropicEffort, number> = {
  low: 1024,
  medium: 4096,
  high: 16_000,
  xhigh: 32_000,
};

/** The API rejects a legacy thinking budget below this. */
export const LEGACY_THINKING_MIN_BUDGET_TOKENS = 1024;

const isLegacyThinking = (thinking: unknown): thinking is { type: 'enabled'; budget_tokens: number } =>
  typeof thinking === 'object' &&
  thinking !== null &&
  (thinking as { type?: unknown }).type === 'enabled' &&
  typeof (thinking as { budget_tokens?: unknown }).budget_tokens === 'number';

const isAdaptiveThinking = (thinking: unknown): thinking is { type: 'adaptive' } =>
  typeof thinking === 'object' && thinking !== null && (thinking as { type?: unknown }).type === 'adaptive';

const isForcedToolChoice = (toolChoice: unknown): boolean => {
  const type =
    typeof toolChoice === 'object' && toolChoice !== null ? (toolChoice as { type?: unknown }).type : undefined;
  return type === 'any' || type === 'tool';
};

type CeilingRequestBody = {
  max_tokens?: unknown;
  thinking?: unknown;
  output_config?: unknown;
  tool_choice?: unknown;
};

/**
 * Lowers an Anthropic request body's max_tokens to `ceiling` (ICompletionOptions.outputTokenCeiling),
 * after buildThinkingParams may have raised it. Shared by the direct and Bedrock paths.
 *
 * Thinking is spent inside max_tokens, so it has to fit under the ceiling too:
 * - A legacy thinking budget comes down under the same answer headroom; one that no longer fits the
 *   API minimum turns thinking off rather than lifting the ceiling, since the ceiling is what the
 *   caller can pay for.
 * - Adaptive thinking has no budget to shrink, only an effort. Below ADAPTIVE_THINKING_MAX_TOKENS_FLOOR
 *   the default effort can spend the whole ceiling thinking and leave no visible answer, so it drops
 *   to `low`. That includes a model that thinks unasked (`thinksByDefault`, see
 *   isAdaptiveThinkingByDefault) on a body that names no thinking, unless a forced tool_choice rules
 *   thinking out.
 *
 * Returns true when the body now carries adaptive thinking it did not carry before.
 */
export function applyAnthropicOutputCeiling(
  body: CeilingRequestBody,
  ceiling: number | undefined,
  thinksByDefault = false
): boolean {
  // Equal counts as binding: capRoundOutput already min'd the caller's maxTokens down to the ceiling.
  if (ceiling === undefined || typeof body.max_tokens !== 'number' || body.max_tokens < ceiling) return false;
  body.max_tokens = ceiling;

  if (isLegacyThinking(body.thinking)) {
    const budget = Math.min(body.thinking.budget_tokens, ceiling - THINKING_ANSWER_HEADROOM_TOKENS);
    if (budget >= LEGACY_THINKING_MIN_BUDGET_TOKENS) body.thinking.budget_tokens = budget;
    else delete body.thinking;
    return false;
  }

  if (ceiling >= ADAPTIVE_THINKING_MAX_TOKENS_FLOOR) return false;
  const thinksUnasked = thinksByDefault && body.thinking === undefined && !isForcedToolChoice(body.tool_choice);
  if (!isAdaptiveThinking(body.thinking) && !thinksUnasked) return false;

  // `low` is the floor of every adaptive model, so this never raises a caller's effort.
  // Merged, not assigned: output_config may already carry the structured-output format.
  const outputConfig = typeof body.output_config === 'object' && body.output_config !== null ? body.output_config : {};
  body.output_config = { ...outputConfig, effort: 'low' };
  if (!thinksUnasked) return false;
  body.thinking = { type: 'adaptive' };
  return true;
}

/**
 * What a caller's `reasoningEffort` does to an Anthropic request.
 *
 * - `off`: send this `thinking` switch and no effort.
 * - `adaptive`: send `thinking: adaptive` plus this effort.
 * - `budget`: send this legacy budget; the API then needs temperature 1 (or none) and no top_p.
 * - `default`: leave the request as it is.
 *
 * None of them touch max_tokens: a caller who names a budget gets exactly that budget.
 */
export type ReasoningEffortPlan =
  | { kind: 'off'; thinking: { type: 'disabled' | 'between_tools' } }
  | { kind: 'adaptive'; thinking: { type: 'adaptive' }; output_config: { effort: AnthropicEffort } }
  | { kind: 'budget'; thinking: { type: 'enabled'; budget_tokens: number }; temperature: 1 | 'delete' }
  | { kind: 'default' };

/** `planReasoningEffort`'s mapping: `reasoningEffort` never reaches Anthropic's 'max'. */
type PlannedAnthropicEffort = Exclude<AnthropicEffort, 'max'>;

function toPlannedAnthropicEffort(effort: Exclude<ReasoningEffort, 'none'>): PlannedAnthropicEffort {
  return effort === 'minimal' ? 'low' : effort;
}

/**
 * Maps the provider-neutral `reasoningEffort` onto an Anthropic model.
 *
 * `none` switches thinking off where the model allows it, and otherwise asks for the
 * lowest effort the model accepts. A legacy budget is clamped to fit under max_tokens
 * with answer headroom. If even the minimum budget does not fit, thinking stays off
 * rather than raising the caller's max_tokens.
 */
export function planReasoningEffort(
  model: string,
  modelInfo: ModelInfo,
  effort: ReasoningEffort,
  maxTokens: number
): ReasoningEffortPlan {
  if (!modelInfo.can_think) return { kind: 'default' };

  if (modelInfo.thinkingStyle === 'adaptive') {
    if (effort === 'none') {
      const offSwitch = ADAPTIVE_THINKING_OFF_SWITCH.get(model);
      return offSwitch
        ? { kind: 'off', thinking: { type: offSwitch } }
        : { kind: 'adaptive', thinking: { type: 'adaptive' }, output_config: { effort: 'low' } };
    }
    return {
      kind: 'adaptive',
      thinking: { type: 'adaptive' },
      output_config: { effort: toPlannedAnthropicEffort(effort) },
    };
  }

  // Legacy models do not think unless asked, so `none` is already their default.
  if (effort === 'none') return { kind: 'default' };

  const budgetTokens = Math.min(
    LEGACY_EFFORT_BUDGET_TOKENS[toPlannedAnthropicEffort(effort)],
    maxTokens - THINKING_ANSWER_HEADROOM_TOKENS
  );
  if (budgetTokens < LEGACY_THINKING_MIN_BUDGET_TOKENS) return { kind: 'default' };

  return {
    kind: 'budget',
    thinking: { type: 'enabled', budget_tokens: budgetTokens },
    temperature: omitsThinkingTemperature(model, modelInfo) ? 'delete' : 1,
  };
}

/**
 * Whether no request can turn thinking off for `model`: an adaptive Claude id with no entry in
 * ADAPTIVE_THINKING_OFF_SWITCH (planReasoningEffort runs those at the lowest effort instead),
 * or a Kimi id that only accepts thinking enabled.
 */
export function thinkingCannotBeDisabled(model: string, modelInfo: ModelInfo): boolean {
  if (isKimiThinkingAlwaysOn(model)) return true;
  // SubQ Savant always reasons; a request for none runs at 'low' (see subqReasoningParams).
  if (isSubqModel(model)) return true;
  return (
    modelInfo.can_think === true && modelInfo.thinkingStyle === 'adaptive' && !ADAPTIVE_THINKING_OFF_SWITCH.has(model)
  );
}

/** Whether `model` thinks adaptively, at the provider default effort, on a request that names no thinking. */
export function isAdaptiveThinkingByDefault(model: string, modelInfo: ModelInfo): boolean {
  return (
    modelInfo.can_think === true && modelInfo.thinkingStyle === 'adaptive' && ADAPTIVE_THINKING_BY_DEFAULT.has(model)
  );
}

/** Whether a request carrying this `thinking` param may think; without one, only a model that thinks unasked does. */
export function requestsThinking(model: string, modelInfo: ModelInfo | undefined, thinking: unknown): boolean {
  if (!modelInfo?.can_think) return false;
  if (typeof thinking !== 'object' || thinking === null || !('type' in thinking)) {
    return isAdaptiveThinkingByDefault(model, modelInfo);
  }
  return thinking.type === 'adaptive' || thinking.type === 'enabled';
}

/** Whether the caller's `thinking: { enabled: false }` must go out as the model's off switch: it would otherwise think unasked. */
export function thinkingTurnedOff(
  model: string,
  modelInfo: ModelInfo,
  thinking: { enabled?: boolean } | undefined
): boolean {
  return (
    thinking?.enabled === false &&
    isAdaptiveThinkingByDefault(model, modelInfo) &&
    ADAPTIVE_THINKING_OFF_SWITCH.has(model)
  );
}

/**
 * The effort an adaptive model runs at when the caller named none, from the auto-classified
 * query complexity. An adaptive model that thinks unasked does so on every request (and every
 * tool round) at the provider default effort, so a simple lookup would pay for deep reasoning
 * that GPT-5 skips at `low` (openaiBackend's effortMap). `complex` keeps the provider default.
 * Legacy models, and adaptive models that only think when asked, return undefined: naming an
 * effort there would turn their thinking on.
 */
export function effortForComplexity(
  model: string,
  modelInfo: ModelInfo,
  complexity: QueryComplexityType | undefined
): ReasoningEffort | undefined {
  if (!isAdaptiveThinkingByDefault(model, modelInfo)) return undefined;
  return complexity === 'simple' || complexity === 'contextual' ? 'low' : undefined;
}

/**
 * True when the array ends in tool results answering an assistant tool_use message that does not
 * open with a thinking block - the one shape the API refuses while thinking is on.
 */
export function continuesToolTurnWithoutThinking(messages: IMessage[]): boolean {
  const last = messages.at(-1);
  const previous = messages.at(-2);
  if (last?.role !== 'user' || previous?.role !== 'assistant') return false;
  if (!Array.isArray(last.content) || !last.content.some(block => block.type === 'tool_result')) return false;
  if (!Array.isArray(previous.content) || !previous.content.some(block => block.type === 'tool_use')) return false;
  const leadingType: unknown = previous.content[0]?.type;
  return leadingType !== 'thinking' && leadingType !== 'redacted_thinking';
}
