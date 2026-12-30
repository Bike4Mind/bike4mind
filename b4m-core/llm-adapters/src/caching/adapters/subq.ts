import { ICachingAdapter } from './base';
import { ICacheStrategy, CacheUsageStats, ModelBackend } from '@bike4mind/common';
import { cachedTokensFromUsage } from '../../cacheInclusiveUsage';

/**
 * SubQ prompt caching. Automatic: there is no cache-creation call, and the only lever is the
 * `prompt_cache_key` subqBackend sends per session. The adapter reads the counters back out of
 * `usage.prompt_tokens_details.cached_tokens`.
 * @see https://docs.subq.ai/endpoints/chat-completions-api/#usage-fields
 */
export class SubqCachingAdapter implements ICachingAdapter {
  applyCaching(apiParams: Record<string, unknown>, _strategy: ICacheStrategy): Record<string, unknown> {
    return apiParams;
  }

  extractCacheStats(response: Record<string, unknown>, model: string): CacheUsageStats | undefined {
    const usage = response.usage as Record<string, unknown> | undefined;
    if (!usage) return undefined;

    const totalInputTokens = (usage.prompt_tokens as number) || 0;
    const cachedTokens = cachedTokensFromUsage(usage);
    const cacheHitRate = totalInputTokens > 0 ? (cachedTokens / totalInputTokens) * 100 : 0;

    return {
      provider: ModelBackend.SubQ,
      model,
      totalInputTokens,
      cacheReadTokens: cachedTokens,
      // SubQ does not bill or report cache writes separately.
      cacheWriteTokens: 0,
      uncachedTokens: Math.max(0, totalInputTokens - cachedTokens),
      cacheHitRate,
      // A cached token costs $0.005/M against $0.05/M, a 90% saving on the cached portion.
      costSavingsPercent: cacheHitRate * 0.9,
      estimatedLatencyReduction: cacheHitRate * 0.7,
      providerMetadata: { automatic: true },
    };
  }
}
