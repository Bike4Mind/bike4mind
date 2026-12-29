import type { DecisionModelCapabilities } from './types';

const TOKENS_PER_MILLION = 1_000_000;

export type DecisionTokenUsage = {
  /** Every input token, image tokens included. */
  inputTokens: number;
  outputTokens: number;
  /** The part of `inputTokens` the vendor reports as image tokens, when it reports one. */
  imageInputTokens?: number;
};

/** Exact USD cost of a call from the provider-reported usage. Settled with `usdToCreditsStochastic`, never rounded up. */
export const decisionCostUsd = (caps: DecisionModelCapabilities, usage: DecisionTokenUsage): number => {
  const { usdPerMillionInputTokens, usdPerMillionOutputTokens, usdPerMillionImageInputTokens } = caps.pricing;
  // Clamped so a vendor reporting more image tokens than input tokens cannot produce a negative text count.
  const imageTokens = Math.min(Math.max(usage.imageInputTokens ?? 0, 0), usage.inputTokens);
  const textTokens = usage.inputTokens - imageTokens;
  return (
    (textTokens * usdPerMillionInputTokens +
      imageTokens * (usdPerMillionImageInputTokens ?? usdPerMillionInputTokens) +
      usage.outputTokens * usdPerMillionOutputTokens) /
    TOKENS_PER_MILLION
  );
};

/**
 * Upper bound on a call's cost, sized for the pre-flight credit hold: the model's whole input window, all of it at the
 * dearer of the text and image rates. Output tokens are bounded by the answer shape and priced at the same window,
 * which is generous for every listed model.
 */
export const maxDecisionCostUsd = (caps: DecisionModelCapabilities): number => {
  const { usdPerMillionInputTokens, usdPerMillionImageInputTokens } = caps.pricing;
  const window = caps.limits.maxInputTokens;
  const imagesDearer = (usdPerMillionImageInputTokens ?? 0) > usdPerMillionInputTokens;
  return decisionCostUsd(caps, {
    inputTokens: window,
    outputTokens: window,
    imageInputTokens: imagesDearer ? window : 0,
  });
};
