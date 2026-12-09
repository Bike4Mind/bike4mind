import {
  DEFAULT_PASSAGE_TOKEN_TARGET,
  getEmbeddingModelCapabilities,
  isSupportedEmbeddingModel,
  MIN_PASSAGE_TOKEN_TARGET,
} from '@bike4mind/common';

/**
 * The embedding model's context window in tokens - the HARD ceiling an embedding call accepts.
 * Extracted from SmartChunker so a caller (the chunk queue handler) can compute the same
 * effective passage limit for owner-altitude policy resolution and cross-lake conflict reporting
 * without constructing a chunker. Throws on an unsupported model, exactly as the chunker does.
 */
export function embeddingModelContextWindow(model: string): number {
  if (!isSupportedEmbeddingModel(model)) throw new Error(`Unsupported embedding model: ${model}`);
  return getEmbeddingModelCapabilities(model).maxInputTokens;
}

/**
 * The buffer subtracted from the model window to absorb cross-provider tokenizer differences
 * (char/4 approximations can undercount by ~8-10% vs tiktoken). A value < 1 is a percent of the
 * window (floored to >= 32 tokens); a value >= 1 is an absolute token count.
 */
export function embeddingWindowBuffer(maxTokens: number, bufferPercentOrValue = 0.2): number {
  return bufferPercentOrValue < 1
    ? Math.max(Math.floor(maxTokens * bufferPercentOrValue), 32)
    : Math.floor(bufferPercentOrValue);
}

/**
 * The effective per-chunk token limit the chunker will actually use: the SOFT passage target
 * (retrieval granularity) hard-capped to the buffered model window (an oversized chunk fails the
 * embedding call). THE single source of truth for that clamp - SmartChunker's constructor and the
 * chunk handler's conflict/observability logic both derive from it, so a resolved policy
 * value can never drift from the granularity it actually produces. An omitted/invalid target falls
 * back to DEFAULT_PASSAGE_TOKEN_TARGET; a supplied one is floored to MIN_PASSAGE_TOKEN_TARGET.
 */
export function effectiveChunkTokenLimit(opts: {
  model: string;
  passageTokenTarget?: number;
  bufferPercentOrValue?: number;
}): number {
  const maxTokens = embeddingModelContextWindow(opts.model);
  const hardLimit = maxTokens - embeddingWindowBuffer(maxTokens, opts.bufferPercentOrValue ?? 0.2);
  const { passageTokenTarget } = opts;
  const target =
    passageTokenTarget !== undefined && Number.isFinite(passageTokenTarget) && passageTokenTarget > 0
      ? Math.max(Math.floor(passageTokenTarget), MIN_PASSAGE_TOKEN_TARGET)
      : DEFAULT_PASSAGE_TOKEN_TARGET;
  return Math.min(hardLimit, target);
}
