import {
  ABSTENTION_PROMPT,
  ARTIFACT_EMISSION_PROMPT,
  AUTO_ADDED_TOOL_SCHEMA_CHARS,
  CONTEXT_WINDOW_SAFETY_BUFFER_TOKENS,
  DATE_CONTEXT_PREFIX,
  getTextModelCost,
  getTextModelCreditsPer1M,
  getViewSummaryForLLM,
  HELP_CENTER_PROMPT,
  isModelDeprecated,
  MAX_CONTRIBUTED_VIEW_DESCRIPTION_LENGTH,
  MAX_CONTRIBUTED_VIEW_ID_LENGTH,
  MAX_CONTRIBUTED_VIEW_LABEL_LENGTH,
  MAX_CONTRIBUTED_WORKSPACE_VIEWS,
  REPLY_CHOICES_GUIDANCE,
  reservationOutputTokens,
  tokenEstimateMultiplier,
  type ModelInfo,
  usdToCredits,
} from '@bike4mind/common';
import { sentMaxTokensFor, reasonsWithinOutputBudget } from '@bike4mind/llm-adapters/model-sizing';
import { computeDefaultMaxTokens } from './aiSettingsUtils';
import { thinkingForSend } from './thinkingPayload';

// ~4.3 chars per cl100k token measured on the blocks below; 4 rounds the overhead up, never down.
const CHARS_PER_TOKEN = 4;

// Longest en-US date ChatCompletionProcess's dateTimeContext line can carry.
const DATE_CONTEXT_PROMPT = `${DATE_CONTEXT_PREFIX}Wednesday, September 30, 2026`;

// The "[Current View Context]" line pushChatMessage (sessionsAPICalls.ts) sends each turn, plus the server's short
// on-an-/admin-page navigate_view nudge. Not covered: the admin-only view list (~3,600 tokens,
// admins only) and admin-overridden prompt settings, which the client cannot see.
const VIEW_CONTEXT_ALLOWANCE_CHARS = 400;

// The navigate_view lines for workspace views that premium overlays contribute at server startup
// (server-utils navigation/registerContributedViews.ts). The SPA must not import that list, so this is
// the most registerContributedViews admits: every view at the cap and field limits, each under its own
// section heading. The line shapes must stay in sync with getViewSummaryForLLM.
const CONTRIBUTED_VIEW_LINE_MAX_CHARS =
  '\n- : \u2014 '.length +
  MAX_CONTRIBUTED_VIEW_ID_LENGTH +
  MAX_CONTRIBUTED_VIEW_LABEL_LENGTH +
  MAX_CONTRIBUTED_VIEW_DESCRIPTION_LENGTH;
const CONTRIBUTED_SECTION_HEADING_MAX_CHARS = '\n\n[]\n'.length + MAX_CONTRIBUTED_VIEW_ID_LENGTH;
export const CONTRIBUTED_VIEW_SUMMARY_ALLOWANCE_CHARS =
  MAX_CONTRIBUTED_WORKSPACE_VIEWS * (CONTRIBUTED_VIEW_LINE_MAX_CHARS + CONTRIBUTED_SECTION_HEADING_MAX_CHARS);

const APP_PROMPT_BASE_CHARS =
  [
    DATE_CONTEXT_PROMPT,
    ARTIFACT_EMISSION_PROMPT,
    HELP_CENTER_PROMPT,
    ABSTENTION_PROMPT,
    getViewSummaryForLLM({ isAdmin: false }),
    REPLY_CHOICES_GUIDANCE,
  ].join('\n\n').length +
  AUTO_ADDED_TOOL_SCHEMA_CHARS +
  VIEW_CONTEXT_ALLOWANCE_CHARS;

/**
 * The most prompt an in-app chat turn carries before the user types a word, sized from the same
 * defaults the server sends (see the taggedContextMessages assembly in ChatCompletionProcess): the
 * always-on system blocks, the navigate_view registry (static, plus contributed at its limit) and view
 * context, and the auto-added tool schemas. Gates admission, so it must cover that always-on floor;
 * a new always-on block belongs here too.
 */
export const APP_PROMPT_TOKENS = Math.ceil(
  (APP_PROMPT_BASE_CHARS + CONTRIBUTED_VIEW_SUMMARY_ALLOWANCE_CHARS) / CHARS_PER_TOKEN
);

// Prices the typical answer only, so the contributed views count at today's size (28 views, ~2,900
// chars) rather than the admission bound.
const TYPICAL_CONTRIBUTED_VIEW_SUMMARY_CHARS = 3_200;
const TYPICAL_APP_PROMPT_TOKENS = Math.ceil(
  (APP_PROMPT_BASE_CHARS + TYPICAL_CONTRIBUTED_VIEW_SUMMARY_CHARS) / CHARS_PER_TOKEN
);

/**
 * The "typical answer" every credit estimate is priced at: a short prompt and a little history on
 * top of the app's own system prompt, roughly 750 words out. Counted in cl100k tokens and scaled to
 * each model's tokenizer, so a model that counts the same text as more tokens is billed for more.
 */
export const TYPICAL_PROMPT_TOKENS = 1_000;
export const TYPICAL_ANSWER_INPUT_TOKENS = TYPICAL_APP_PROMPT_TOKENS + TYPICAL_PROMPT_TOKENS;
export const TYPICAL_ANSWER_OUTPUT_TOKENS = 1_000;

/** Recent context in the selected model's token units plus a conservative draft estimate. */
export function estimateNextInputTokens(
  previousInputTokens: number | undefined,
  draft: string,
  selectedModelId?: string,
  previousModelId?: string
): number {
  const selectedMultiplier = tokenEstimateMultiplier(selectedModelId);
  const previousMultiplier = tokenEstimateMultiplier(previousModelId ?? selectedModelId);
  const previousTokens = ((previousInputTokens ?? 0) / previousMultiplier) * selectedMultiplier;
  const firstTurnTokens = (APP_PROMPT_TOKENS + TYPICAL_PROMPT_TOKENS) * selectedMultiplier;
  return Math.ceil(Math.max(previousTokens, firstTurnTokens) + draft.length);
}

export interface ModelAnswerCost {
  modelName: string;
  creditsPerAnswer: number;
}

/** Credits a typical answer costs on `model` at the rates billing charges at `at`; null when unpriced or free. */
export function typicalAnswerCredits(model: ModelInfo, at: Date = new Date()): number | null {
  if (model.freeToRun) return null;
  const rates = getTextModelCreditsPer1M(model, at);
  if (!rates) return null;
  const multiplier = tokenEstimateMultiplier(model.id);
  const credits =
    (TYPICAL_ANSWER_INPUT_TOKENS * multiplier * rates.input +
      TYPICAL_ANSWER_OUTPUT_TOKENS * multiplier * rates.output) /
    1_000_000;
  return credits > 0 ? credits : null;
}

type PreflightThinking = {
  enabled?: boolean;
  budget_tokens?: number;
};

/** Credits the chat admission hold needs for this model, context size and output ceiling. */
export function preflightAnswerCredits(
  model: ModelInfo,
  inputTokens: number,
  maxTokens: number,
  thinking?: PreflightThinking
): number | null {
  if (model.freeToRun) return 0;
  if (!model.pricing || Object.keys(model.pricing).length === 0) return null;
  const sentMaxTokens = sentMaxTokensFor(model, thinkingForSend(thinking, model), maxTokens);
  const outputTokens = reservationOutputTokens(
    sentMaxTokens,
    sentMaxTokens > maxTokens || reasonsWithinOutputBudget(model)
  );
  return usdToCredits(getTextModelCost(model, inputTokens, outputTokens));
}

/**
 * The two numbers every credit message about the selected model derives from: the admission hold
 * a send must cover before it starts, and what a typical answer then bills. The welcome card counts
 * answers with both (estimateAnswerCount); the affordable-model banner gates on the hold.
 */
export interface ModelCreditEstimate {
  admissionCredits: number | null;
  answer: ModelAnswerCost | null;
}

export function modelCreditEstimate(
  model: ModelInfo,
  inputTokens: number,
  maxTokens: number,
  thinking?: PreflightThinking
): ModelCreditEstimate {
  return {
    admissionCredits: preflightAnswerCredits(model, inputTokens, maxTokens, thinking),
    answer: modelAnswerCost(model),
  };
}

export interface AffordableModelOffer {
  current: ModelAnswerCost;
  affordable: ModelInfo;
  affordableCredits: number;
}

/** Cheapest accessible text model whose estimated admission hold fits the balance. */
export function findAffordableModelOffer(
  models: readonly ModelInfo[],
  selectedModelId: string,
  credits: number,
  inputTokens: number,
  selectedMaxTokens: number,
  thinking?: PreflightThinking
): AffordableModelOffer | null {
  // The composer blocks a zero balance even on free models, so a switch cannot help there.
  if (!(credits > 0)) return null;
  const selected = models.find(model => model.id === selectedModelId);
  if (!selected || selected.type !== 'text') return null;
  const selectedCredits = modelCreditEstimate(selected, inputTokens, selectedMaxTokens, thinking).admissionCredits;
  if (selectedCredits === null || selectedCredits <= credits) return null;

  const affordable = models
    .filter(
      model => model.type === 'text' && model.id !== selectedModelId && !model.disabled && !isModelDeprecated(model)
    )
    .map(model => {
      // The current estimate uses the selected model's tokenizer; candidates may count it differently.
      const candidateInputTokens = Math.ceil(
        (inputTokens / tokenEstimateMultiplier(selected.id)) * tokenEstimateMultiplier(model.id)
      );
      const maxTokens = computeDefaultMaxTokens(model);
      const sentMaxTokens = sentMaxTokensFor(model, thinkingForSend(thinking, model), maxTokens);
      const fitsContext =
        candidateInputTokens + sentMaxTokens + CONTEXT_WINDOW_SAFETY_BUFFER_TOKENS <= model.contextWindow;
      return {
        model,
        credits: fitsContext ? preflightAnswerCredits(model, candidateInputTokens, maxTokens, thinking) : null,
      };
    })
    .filter((candidate): candidate is { model: ModelInfo; credits: number } => candidate.credits !== null)
    .filter(candidate => candidate.credits <= credits && candidate.credits < selectedCredits)
    .sort((a, b) => a.credits - b.credits)[0];

  if (!affordable) return null;
  return {
    current: { modelName: selected.name, creditsPerAnswer: selectedCredits },
    affordable: affordable.model,
    affordableCredits: affordable.credits,
  };
}

/** What a typical answer costs on `model`; null when the model is unpriced or free to run. */
export function modelAnswerCost(model: ModelInfo): ModelAnswerCost | null {
  const creditsPerAnswer = typicalAnswerCredits(model);
  return creditsPerAnswer ? { modelName: model.name, creditsPerAnswer } : null;
}

/**
 * Answers `credits` buys, rounded DOWN to two significant figures so the estimate never oversells.
 * Each answer only starts while the balance still covers `admissionCredits` (the server's hold, which
 * settles down to the typical cost), so a balance below the hold buys none.
 */
export function estimateAnswerCount(credits: number, creditsPerAnswer: number, admissionCredits = 0): number {
  const raw = Math.max(
    0,
    Math.min(Math.floor(credits / creditsPerAnswer), 1 + Math.floor((credits - admissionCredits) / creditsPerAnswer))
  );
  if (raw < 100) return raw;
  const step = 10 ** (Math.floor(Math.log10(raw)) - 1);
  return Math.floor(raw / step) * step;
}

const formatCount = (n: number) => n.toLocaleString('en-US');

/** One-sentence estimate for a credit amount on one model, or null when there is nothing honest to say. */
export function formatAnswersEstimate(
  credits: number,
  cost: ModelAnswerCost | null,
  admissionCredits = 0
): string | null {
  if (!cost || !(credits > 0)) return null;
  const answers = estimateAnswerCount(credits, cost.creditsPerAnswer, admissionCredits);
  if (answers < 1) return null;
  return (
    `Estimate: about ${formatCount(answers)} ${answers === 1 ? 'answer' : 'answers'} on ${cost.modelName}. ` +
    'Long chats, files, images and larger models use more.'
  );
}
