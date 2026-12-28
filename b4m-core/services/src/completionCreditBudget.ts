import { CREDITS_PER_USD_COST, getTextModelCost, type IMessage, type ModelInfo } from '@bike4mind/common';
import type { ICompletionBackend, ICompletionOptions, ICompletionOptionTools } from '@bike4mind/llm-adapters';
import { estimatePdfTokens, isPdfBlock } from '@bike4mind/llm-adapters/pdfTokenEstimate';

/**
 * Pre-flight tokens for one image, whatever its byte size. Providers bill an image by its pixel
 * dimensions after their own downscale, not by its encoding: about 1.6K tokens at Anthropic's
 * standard resolution and under 5K at the largest high-resolution size, with OpenAI's high
 * detail below that. Sized at that ceiling so the hold stays conservative.
 */
export const IMAGE_INPUT_TOKEN_ESTIMATE = 5_000;

/**
 * Pre-flight tokens for one PDF page: the upper end of Anthropic's 1.5K-3K of extracted text, plus
 * the page image. Above the adapter's figure, which leans low to avoid dropping a PDF that fits.
 */
export const PDF_PAGE_HOLD_TOKEN_ESTIMATE = 5_000;

/** For a PDF whose page objects are compressed: half the adapter's figure, so twice the pages. */
const PDF_HOLD_BYTES_PER_PAGE_FALLBACK = 50_000;

// Every dialect normalizeMultimodalMessages accepts; a tool result can nest them too.
const IMAGE_PART_TYPES: ReadonlySet<unknown> = new Set(['image', 'image_url', 'input_image']);

function isImagePart(value: unknown): boolean {
  return typeof value === 'object' && value !== null && IMAGE_PART_TYPES.has((value as { type?: unknown }).type);
}

/**
 * Estimate input tokens from messages. Conservative pre-flight estimate at
 * 2.5 chars/token (code, JSON, and non-English tokenize less efficiently).
 * Images count IMAGE_INPUT_TOKEN_ESTIMATE each: their base64 read as text would
 * price a 1 MB screenshot at about 400K tokens. PDFs count by page for the same reason.
 */
export function estimateInputTokens(messages: IMessage[]): number {
  let imageCount = 0;
  let pdfTokens = 0;
  const withoutBinaryBytes = (_key: string, value: unknown) => {
    if (isPdfBlock(value)) {
      pdfTokens += estimatePdfTokens(value.source.data, {
        tokensPerPage: PDF_PAGE_HOLD_TOKEN_ESTIMATE,
        bytesPerPageFallback: PDF_HOLD_BYTES_PER_PAGE_FALLBACK,
      });
      return { ...value, source: { ...value.source, data: '' } };
    }
    if (!isImagePart(value)) return value;
    imageCount++;
    return null;
  };
  const totalChars = messages.reduce((sum, msg) => {
    const contentLength =
      typeof msg.content === 'string' ? msg.content.length : JSON.stringify(msg.content, withoutBinaryBytes).length;
    return sum + contentLength;
  }, 0);
  return Math.ceil(totalChars / 2.5) + imageCount * IMAGE_INPUT_TOKEN_ESTIMATE + pdfTokens;
}

/**
 * Same heuristic as estimateInputTokens, over the tool schemas the provider is sent (wire or
 * server-executed). A deferred tool is left out only where `deferralHonoured`: native tool search
 * keeps it out of the prompt until it is referenced, and anywhere else the flag is ignored and
 * the tool is sent in full. Decided here rather than trusting prepareWireTools to have stripped
 * the flag, because `serverTools` never pass through it.
 */
export function estimateToolTokens(tools: ICompletionOptionTools[], deferralHonoured = false): number {
  const totalChars = tools.reduce(
    (sum, tool) =>
      deferralHonoured && tool.toolSchema.defer_loading === true ? sum : sum + JSON.stringify(tool.toolSchema).length,
    0
  );
  return Math.ceil(totalChars / 2.5);
}

/**
 * The shortest answer worth calling a model for. A round that cannot afford this many output
 * tokens is refused (or, mid tool loop, not started) instead of sent with a uselessly small budget.
 */
export const MIN_AFFORDABLE_OUTPUT_TOKENS = 256;

export type RoundBudget = { affordable: true; outputTokens: number } | { affordable: false; minimumCredits: number };

/**
 * The largest output budget `availableCredits` can pay for once this round's input is priced, so
 * that input plus a full-length answer never costs more than the holder has. Credits are compared
 * before rounding, and settlement rounds stochastically (never above the ceiling of the exact
 * cost), so a round that stays inside this budget settles at or below `availableCredits`.
 *
 * `inputUsd` is the caller's conservative price of the round's input (cache reads and writes
 * included); `inputTokens` is the tier basis, since a long prompt moves output onto a dearer tier.
 */
export function affordableRoundBudget(params: {
  modelInfo: ModelInfo;
  inputUsd: number;
  inputTokens: number;
  availableCredits: number;
  minimumOutputTokens: number;
}): RoundBudget {
  const { modelInfo, inputUsd, inputTokens, availableCredits, minimumOutputTokens } = params;
  const { inputCredits, perTokenCredits } = roundPricing(modelInfo, inputUsd, inputTokens);
  const minimumCredits = Math.ceil(inputCredits + minimumOutputTokens * perTokenCredits);

  // An unpriced model costs nothing to answer, so only the input side can bind.
  if (!(perTokenCredits > 0)) {
    return inputCredits <= availableCredits
      ? { affordable: true, outputTokens: Number.MAX_SAFE_INTEGER }
      : { affordable: false, minimumCredits };
  }

  // The epsilon keeps float noise from flooring an exactly-affordable budget one token short.
  const outputTokens = Math.floor((availableCredits - inputCredits) / perTokenCredits + 1e-9);
  if (!Number.isFinite(outputTokens) || outputTokens < minimumOutputTokens) {
    return { affordable: false, minimumCredits };
  }
  return { affordable: true, outputTokens };
}

/**
 * What one round can cost: its input plus `minimumOutputTokens` at the least, and its input plus
 * `maximumOutputTokens` at the most. A run budget claim is sized from this range (cliCompletions),
 * so a round capped to its claim with affordableRoundBudget settles inside it.
 */
export function roundCreditRange(params: {
  modelInfo: ModelInfo;
  inputUsd: number;
  inputTokens: number;
  minimumOutputTokens: number;
  maximumOutputTokens: number;
}): { minimumCredits: number; maximumCredits: number } {
  const { inputCredits, perTokenCredits } = roundPricing(params.modelInfo, params.inputUsd, params.inputTokens);
  const outputCredits = perTokenCredits > 0 ? perTokenCredits : 0;
  return {
    minimumCredits: Math.ceil(inputCredits + params.minimumOutputTokens * outputCredits),
    maximumCredits: Math.ceil(inputCredits + params.maximumOutputTokens * outputCredits),
  };
}

function roundPricing(modelInfo: ModelInfo, inputUsd: number, inputTokens: number) {
  return {
    inputCredits: inputUsd * CREDITS_PER_USD_COST,
    perTokenCredits: getTextModelCost(modelInfo, 0, 1, 0, 0, inputTokens) * CREDITS_PER_USD_COST,
  };
}

/**
 * Lowers a round's output budget to what it can pay for. `outputTokenCeiling` is the binding part:
 * adapters raise maxTokens on their own (the adaptive-thinking floor, Gemini's thinking reserve) and
 * clamp the result to the ceiling, so it is set to the full affordable figure, not min'd with maxTokens.
 */
export function capRoundOutput(
  options: Partial<ICompletionOptions>,
  affordableOutputTokens: number
): Partial<ICompletionOptions> {
  return {
    ...options,
    maxTokens: Math.min(options.maxTokens ?? affordableOutputTokens, affordableOutputTokens),
    outputTokenCeiling: affordableOutputTokens,
  };
}

/**
 * Before each provider round, returns the options to run it with, or null to end the turn there.
 * `round` is 0 for the call the caller makes and counts the adapter's tool-loop rounds after it.
 */
export type RoundGate = (
  messages: IMessage[],
  options: Partial<ICompletionOptions>,
  round: number
) => Promise<Partial<ICompletionOptions> | null>;

/**
 * Wraps `backend` so `gate` runs before every provider round, including the tool rounds a
 * server-executed completion runs inside the adapter. Relies on every adapter recursing into its
 * next round through `this.complete(...)` (anthropic, bedrock, openai, gemini, xai, deepseek, kimi,
 * ollama all do): the wrapper's prototype is the backend, so `this` is the wrapper and each
 * recursion re-enters the gate. A gate returning null ends the turn without calling the model;
 * the round that recursed simply returns. Adapters report earlier rounds' usage only on the
 * terminal round (it travels in `options._internal.accum*` until then), so a gate that prices or
 * stops a turn must read it from the options it is handed.
 */
export function gateEveryRound(backend: ICompletionBackend, gate: RoundGate): ICompletionBackend {
  const complete = backend.complete as (
    ...args: [...Parameters<ICompletionBackend['complete']>, ...unknown[]]
  ) => ReturnType<ICompletionBackend['complete']>;
  let round = 0;
  const gated: ICompletionBackend = Object.create(backend);
  gated.complete = async function (this: ICompletionBackend, model, messages, options, callback, ...extra: unknown[]) {
    const gatedOptions = await gate(messages, options, round++);
    if (gatedOptions === null) return;
    return complete.call(this, model, messages, gatedOptions, callback, ...extra);
  };
  return gated;
}
