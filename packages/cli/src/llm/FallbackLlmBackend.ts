import {
  isProviderRefusalStopReason,
  MODEL_DECLINED_MESSAGE,
  USAGE_RECORDING_UNCONFIRMED_ERROR_CODE,
  type IMessage,
  type ModelInfo,
} from '@bike4mind/common';
import type {
  ICompletionBackend,
  ICompletionOptions,
  CompletionInfo,
  IChoiceEndToolUse,
} from '@bike4mind/llm-adapters';
import { logger } from '../utils/Logger';
import { ModelCallError } from './modelCallError';

const SERVER_MODEL_PREFIX = 'local:srv-';

const USAGE_FIELDS = [
  'inputTokens',
  'outputTokens',
  'reasoningTokens',
  'cacheReadInputTokens',
  'cacheCreationInputTokens',
  'cacheWrite1hInputTokens',
  'creditsUsed',
  'usdCost',
] as const satisfies readonly (keyof CompletionInfo)[];

type CompletionUsage = Pick<CompletionInfo, (typeof USAGE_FIELDS)[number]>;

function addUsage(previous: CompletionUsage, current: CompletionUsage): CompletionUsage {
  const combined: CompletionUsage = {};
  for (const field of USAGE_FIELDS) {
    if (previous[field] !== undefined || current[field] !== undefined) {
      combined[field] = (previous[field] ?? 0) + (current[field] ?? 0);
    }
  }
  return combined;
}

/**
 * LLM backend decorator that provides model-level fallback routing.
 *
 * When the primary model fails (after the inner backend's own retries are exhausted),
 * FallbackLlmBackend tries the next model in the configured fallback chain.
 *
 * Example chain: Opus -> Sonnet -> Haiku (graceful degradation under rate limits)
 *
 * Configured via `CliConfig.fallbackModels`. Wraps any `ICompletionBackend`,
 * fitting cleanly into the existing decorator pattern (NotifyingLlmBackend, etc.).
 */
export class FallbackLlmBackend implements ICompletionBackend {
  private inner: ICompletionBackend;
  private fallbackModels: string[];
  private onFallback: (fromModel: string, toModel: string, error: Error) => void;

  constructor(
    inner: ICompletionBackend,
    fallbackModels: string[],
    onFallback: (fromModel: string, toModel: string, error: Error) => void
  ) {
    this.inner = inner;
    this.fallbackModels = fallbackModels;
    this.onFallback = onFallback;
  }

  get currentModel(): string {
    return this.inner.currentModel;
  }

  set currentModel(model: string) {
    this.inner.currentModel = model;
  }

  async complete(
    model: string,
    messages: IMessage[],
    options: Partial<ICompletionOptions>,
    callback: (text: (string | null | undefined)[], completionInfo?: CompletionInfo) => Promise<void>
  ): Promise<void> {
    // Never fall back on an explicit abort, nor from a model on the user's own server: a hosted fallback
    // would send the conversation off a machine the user chose to keep it on.
    if (options.abortSignal?.aborted || model.startsWith(SERVER_MODEL_PREFIX)) {
      return this.inner.complete(model, messages, options, callback);
    }

    // Build the ordered list of models to try: primary first, then fallbacks (skipping duplicates)
    const modelsToTry = [model, ...this.fallbackModels.filter(m => m !== model)];

    let lastError: Error | undefined;
    let refusedUsage: CompletionUsage = {};

    for (let i = 0; i < modelsToTry.length; i++) {
      const modelToTry = modelsToTry[i];

      // Deliveries pass straight through so streamed text reaches the UI live.
      // The first delivery is the point of no return: the caller has already
      // appended it, so a later failure surfaces instead of falling back (the
      // next model's output would land on top of the partial one - the
      // double-content bug). Failures before any output, like rate limits and
      // auth errors, still fall back.
      let delivered = false;
      // A refusal settled before anything reached the caller is held back so the next model can answer,
      // as the server's declined-request error frame once was. The last model's refusal is delivered.
      let refused = false;
      const attemptUsage: CompletionUsage = {};
      const canFallBack = i + 1 < modelsToTry.length;
      const trackingCallback = async (
        text: (string | null | undefined)[],
        completionInfo?: CompletionInfo
      ): Promise<void> => {
        if (refused || (!delivered && canFallBack && isProviderRefusalStopReason(completionInfo?.stopReason))) {
          refused = true;
          // Frames report cumulative usage, so a trailing settlement replaces each reported field.
          for (const field of USAGE_FIELDS) {
            if (completionInfo?.[field] !== undefined) attemptUsage[field] = completionInfo[field];
          }
          return;
        }
        delivered = true;
        await callback(
          text,
          completionInfo ? { ...completionInfo, ...addUsage(refusedUsage, completionInfo) } : undefined
        );
      };

      try {
        await this.inner.complete(modelToTry, messages, options, trackingCallback);
        if (!refused) return;
        throw new ModelCallError('refused', MODEL_DECLINED_MESSAGE);
      } catch (error) {
        // Abort, delivered output, or unconfirmed accounting: propagate without another paid attempt.
        if (
          options.abortSignal?.aborted ||
          delivered ||
          (error instanceof ModelCallError && error.code === USAGE_RECORDING_UNCONFIRMED_ERROR_CODE)
        ) {
          throw error;
        }

        lastError = error instanceof Error ? error : new Error(String(error));
        if (refused) refusedUsage = addUsage(refusedUsage, attemptUsage);

        const nextModel = modelsToTry[i + 1];
        if (nextModel) {
          logger.warn(`[FallbackLlmBackend] Model "${modelToTry}" failed: ${lastError.message}`);
          this.onFallback(modelToTry, nextModel, lastError);
        }
      }
    }

    throw lastError ?? new Error('All fallback models exhausted');
  }

  pushToolMessages(
    messages: IMessage[],
    tool: IChoiceEndToolUse['tool'],
    result: string,
    thinkingBlocks?: unknown[]
  ): void {
    this.inner.pushToolMessages(messages, tool, result, thinkingBlocks);
  }

  async getModelInfo(): Promise<ModelInfo[]> {
    return this.inner.getModelInfo();
  }
}
