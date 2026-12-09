import { ChatModels, ModelBackend, type ModelInfo } from '@bike4mind/common';

/**
 * The sizing and pricing fields of two Bedrock catalog rows, copied from
 * b4m-core/llm-adapters/src/bedrockBackend/anthropic.ts so credit tests run at the numbers a user sees.
 * Must stay in sync with that catalog.
 */
const claudeRow = (id: string, name: string, inputUsdPer1M: number, outputUsdPer1M: number): ModelInfo =>
  ({
    id,
    type: 'text',
    name,
    backend: ModelBackend.Bedrock,
    contextWindow: 1_000_000,
    max_tokens: 128_000,
    can_stream: true,
    can_think: true,
    thinkingStyle: 'adaptive',
    // Both rows price cache reads at 0.05x input and cache writes at 1.25x.
    pricing: {
      1_000_000: {
        input: inputUsdPer1M / 1_000_000,
        output: outputUsdPer1M / 1_000_000,
        cache_read: (inputUsdPer1M * 0.05) / 1_000_000,
        cache_write: (inputUsdPer1M * 1.25) / 1_000_000,
      },
    },
  }) as unknown as ModelInfo;

export const OPUS_55_CATALOG = claudeRow(ChatModels.CLAUDE_5_5_OPUS_BEDROCK, 'Claude Opus 5.5', 4, 20);
export const SONNET_55_CATALOG = claudeRow(ChatModels.CLAUDE_5_5_SONNET_BEDROCK, 'Claude Sonnet 5.5', 2, 10);
