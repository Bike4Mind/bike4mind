import { describe, it, expect } from 'vitest';
import {
  ADAPTIVE_THINKING_MAX_TOKENS_FLOOR,
  ANTHROPIC_EFFORT_LEVELS,
  applyAnthropicOutputCeiling,
  belowReasoningFloor,
  buildThinkingParams,
  continuesToolTurnWithoutThinking,
  DEFAULT_ANTHROPIC_EFFORT,
  DEFAULT_QUEST_MASTER_ANTHROPIC_EFFORT,
  isAdaptiveThinkingByDefault,
  thinkingCannotBeDisabled,
  planReasoningEffort,
  reasonsWithinOutputBudget,
  resolveAnthropicEffort,
  resolveOutputMaxTokens,
  supportsAnthropicEffort,
  toAnthropicEffort,
  type AnthropicEffort,
  THINKING_ANSWER_HEADROOM_TOKENS,
} from './thinkingParams';
import {
  ANTHROPIC_OUTPUT_CONFIG_EFFORT_MODELS,
  ChatModels,
  ModelBackend,
  type ModelInfo,
  type ReasoningEffort,
  type IMessage,
} from '@bike4mind/common';

const baseModelInfo: ModelInfo = {
  id: ChatModels.CLAUDE_4_6_OPUS,
  type: 'text',
  name: 'Claude 4.6 Opus',
  backend: ModelBackend.Anthropic,
  contextWindow: 1_000_000,
  max_tokens: 128_000,
  can_think: true,
  pricing: { 1_000_000: { input: 5 / 1_000_000, output: 25 / 1_000_000 } },
  supportsImageVariation: false,
};

const legacyModel: ModelInfo = { ...baseModelInfo };

/** GPT-5.6 Sol: a hardcoded OpenAI reasoning model, so REASONING_SUPPORTED_MODELS knows it. */
const openAiReasoningModel: ModelInfo = {
  ...baseModelInfo,
  id: ChatModels.GPT5_6_SOL,
  name: 'GPT-5.6 Sol',
  backend: ModelBackend.OpenAI,
  thinkingStyle: undefined,
};

/** The same shape, but an id no hardcoded set lists - only the dispatch profile identifies it. */
const catalogOnlyReasoningModel: ModelInfo = {
  ...baseModelInfo,
  id: 'some-unlisted-reasoning-model' as ModelInfo['id'],
  name: 'Unlisted reasoning model',
  backend: ModelBackend.OpenAI,
  thinkingStyle: undefined,
  can_think: true,
  dispatchProfile: { maxTokensParam: 'max_completion_tokens', toolTransport: 'chat' },
};
const adaptiveModel: ModelInfo = {
  ...baseModelInfo,
  id: ChatModels.CLAUDE_4_7_OPUS,
  name: 'Claude 4.7 Opus',
  thinkingStyle: 'adaptive',
};

describe('buildThinkingParams', () => {
  describe('legacy models (thinkingStyle unset or "legacy")', () => {
    it('returns type "enabled" with budget_tokens', () => {
      const result = buildThinkingParams(ChatModels.CLAUDE_4_6_OPUS, legacyModel, 16000, 4096);
      expect(result.thinkingConfig.thinking).toEqual({ type: 'enabled', budget_tokens: 16000 });
    });

    it('does not include output_config', () => {
      const result = buildThinkingParams(ChatModels.CLAUDE_4_6_OPUS, legacyModel, 16000, 4096);
      expect('output_config' in result.thinkingConfig).toBe(false);
    });

    it('inflates max_tokens to budget + 1000', () => {
      const result = buildThinkingParams(ChatModels.CLAUDE_4_6_OPUS, legacyModel, 16000, 4096);
      expect(result.maxTokens).toBe(17000);
    });

    it('clamps a budget past MAX_THINKING_BUDGET_TOKENS, so it cannot raise max_tokens past that ceiling', () => {
      const result = buildThinkingParams(ChatModels.CLAUDE_4_6_OPUS, legacyModel, 10_000_000, 4096);
      expect(result.thinkingConfig.thinking).toEqual({ type: 'enabled', budget_tokens: 32_000 });
      expect(result.maxTokens).toBe(33_000);
    });

    it('keeps caller max_tokens when already larger than budget + 1000', () => {
      const result = buildThinkingParams(ChatModels.CLAUDE_4_6_OPUS, legacyModel, 8000, 32000);
      expect(result.maxTokens).toBe(32000);
    });

    it('sets temperature to 1 for normal models', () => {
      const result = buildThinkingParams(ChatModels.CLAUDE_4_6_OPUS, legacyModel, 16000, 4096);
      expect(result.temperature).toBe(1);
    });

    it('returns temperature "delete" when the record takes no sampling params', () => {
      const flagged: ModelInfo = { ...legacyModel, acceptsSamplingParams: false };
      const result = buildThinkingParams(ChatModels.CLAUDE_4_6_OPUS, flagged, 16000, 4096);
      expect(result.temperature).toBe('delete');
    });
  });

  describe('adaptive models (thinkingStyle: "adaptive")', () => {
    it('returns type "adaptive" without budget_tokens', () => {
      const result = buildThinkingParams(ChatModels.CLAUDE_4_7_OPUS, adaptiveModel, 16000, 4096);
      expect(result.thinkingConfig.thinking).toEqual({ type: 'adaptive' });
    });

    it('includes output_config with effort', () => {
      const result = buildThinkingParams(ChatModels.CLAUDE_4_7_OPUS, adaptiveModel, 16000, 4096);
      expect((result.thinkingConfig as { output_config: { effort: string } }).output_config).toEqual({
        effort: 'high',
      });
    });

    it('uses custom effort level', () => {
      const result = buildThinkingParams(ChatModels.CLAUDE_4_7_OPUS, adaptiveModel, 16000, 4096, 'medium');
      expect((result.thinkingConfig as { output_config: { effort: string } }).output_config).toEqual({
        effort: 'medium',
      });
    });

    it('applies 64K max_tokens floor', () => {
      const result = buildThinkingParams(ChatModels.CLAUDE_4_7_OPUS, adaptiveModel, 16000, 4096);
      expect(result.maxTokens).toBe(64_000);
    });

    it('keeps caller max_tokens when already above 64K floor', () => {
      const result = buildThinkingParams(ChatModels.CLAUDE_4_7_OPUS, adaptiveModel, 16000, 100000);
      expect(result.maxTokens).toBe(100000);
    });

    it('returns temperature "delete" for NO_TEMPERATURE_MODELS', () => {
      const result = buildThinkingParams(ChatModels.CLAUDE_4_7_OPUS, adaptiveModel, 16000, 4096);
      expect(result.temperature).toBe('delete');
    });
  });
});

describe('applyAnthropicOutputCeiling', () => {
  it('lowers an adaptive request raised to the thinking floor, and its effort with it', () => {
    const body = {
      max_tokens: ADAPTIVE_THINKING_MAX_TOKENS_FLOOR,
      thinking: { type: 'adaptive' },
      output_config: { effort: 'high' },
    };
    expect(applyAnthropicOutputCeiling(body, 5000)).toBe(false);
    expect(body).toEqual({ max_tokens: 5000, thinking: { type: 'adaptive' }, output_config: { effort: 'low' } });
  });

  it('keeps the structured-output format when it lowers the effort', () => {
    const format = { type: 'json_schema', schema: {} };
    const body = { max_tokens: 45_000, thinking: { type: 'adaptive' }, output_config: { effort: 'xhigh', format } };
    applyAnthropicOutputCeiling(body, 45_000);
    expect(body.output_config).toEqual({ effort: 'low', format });
  });

  it('treats a maxTokens already capped down to the ceiling as binding', () => {
    const body = { max_tokens: 45_000, thinking: { type: 'adaptive' } };
    applyAnthropicOutputCeiling(body, 45_000);
    expect(body).toEqual({ max_tokens: 45_000, thinking: { type: 'adaptive' }, output_config: { effort: 'low' } });
  });

  it('leaves the adaptive effort alone when the ceiling still clears the thinking floor', () => {
    const body = { max_tokens: 128_000, thinking: { type: 'adaptive' }, output_config: { effort: 'high' } };
    applyAnthropicOutputCeiling(body, ADAPTIVE_THINKING_MAX_TOKENS_FLOOR);
    expect(body).toEqual({
      max_tokens: ADAPTIVE_THINKING_MAX_TOKENS_FLOOR,
      thinking: { type: 'adaptive' },
      output_config: { effort: 'high' },
    });
  });

  it('leaves the adaptive effort alone when the ceiling does not bind', () => {
    const body = { max_tokens: 4096, thinking: { type: 'adaptive' }, output_config: { effort: 'high' } };
    applyAnthropicOutputCeiling(body, 20_000);
    expect(body).toEqual({ max_tokens: 4096, thinking: { type: 'adaptive' }, output_config: { effort: 'high' } });
  });

  it('names a low effort for a model that would otherwise think unasked at the default', () => {
    const body = { max_tokens: 45_000 };
    expect(applyAnthropicOutputCeiling(body, 45_000, true)).toBe(true);
    expect(body).toEqual({ max_tokens: 45_000, thinking: { type: 'adaptive' }, output_config: { effort: 'low' } });
  });

  it('adds no thinking to a model that only thinks when asked', () => {
    const body = { max_tokens: 45_000 };
    expect(applyAnthropicOutputCeiling(body, 45_000, false)).toBe(false);
    expect(body).toEqual({ max_tokens: 45_000 });
  });

  it('adds no thinking alongside a forced tool_choice', () => {
    const body = { max_tokens: 45_000, tool_choice: { type: 'tool', name: 'respond' } };
    expect(applyAnthropicOutputCeiling(body, 45_000, true)).toBe(false);
    expect(body).toEqual({ max_tokens: 45_000, tool_choice: { type: 'tool', name: 'respond' } });
  });

  it('keeps an explicit off switch off', () => {
    const body = { max_tokens: 45_000, thinking: { type: 'disabled' } };
    expect(applyAnthropicOutputCeiling(body, 45_000, true)).toBe(false);
    expect(body).toEqual({ max_tokens: 45_000, thinking: { type: 'disabled' } });
  });

  it('brings a legacy thinking budget down under the answer headroom', () => {
    const body = { max_tokens: 17_000, thinking: { type: 'enabled', budget_tokens: 16_000 } };
    applyAnthropicOutputCeiling(body, 5000);
    expect(body).toEqual({
      max_tokens: 5000,
      thinking: { type: 'enabled', budget_tokens: 5000 - THINKING_ANSWER_HEADROOM_TOKENS },
    });
  });

  it('turns legacy thinking off when the minimum budget no longer fits', () => {
    const body: { max_tokens: number; thinking?: unknown } = {
      max_tokens: 17_000,
      thinking: { type: 'enabled', budget_tokens: 16_000 },
    };
    applyAnthropicOutputCeiling(body, 1500);
    expect(body).toEqual({ max_tokens: 1500 });
  });

  it('leaves a request already within the ceiling, or with none, untouched', () => {
    const body = { max_tokens: 4096, thinking: { type: 'enabled', budget_tokens: 3000 } };
    applyAnthropicOutputCeiling(body, 8000);
    applyAnthropicOutputCeiling(body, undefined);
    expect(body).toEqual({ max_tokens: 4096, thinking: { type: 'enabled', budget_tokens: 3000 } });
  });
});

describe('resolveOutputMaxTokens', () => {
  const resolve = (requested: number | undefined, modelInfo: ModelInfo) =>
    resolveOutputMaxTokens({
      requested,
      fallback: 4096,
      modelInfo,
      modelMaxOutputTokens: modelInfo.max_tokens,
    });

  describe('an explicit caller budget is never raised', () => {
    // The bug this guards: flooring adaptive models unconditionally silently
    // multiplied a caller's stated budget, which also inflates the credit
    // pre-reservation and shrinks the usable input window.
    it('honors a budget below the adaptive floor on an adaptive model', () => {
      expect(resolve(16_000, adaptiveModel)).toBe(16_000);
    });

    it('honors a tiny budget on an adaptive model', () => {
      expect(resolve(50, adaptiveModel)).toBe(50);
    });

    it('honors a budget on a legacy model', () => {
      expect(resolve(16_000, legacyModel)).toBe(16_000);
    });

    it('honors a budget on an OpenAI reasoning model', () => {
      expect(resolve(16_000, openAiReasoningModel)).toBe(16_000);
    });

    // The client's old 8192 placeholder, the value most often below the floor in practice.
    it('honors the saved placeholder on an adaptive model', () => {
      expect(resolve(8192, adaptiveModel)).toBe(8192);
    });

    it('still clamps a budget above an adaptive model cap', () => {
      expect(resolve(500_000, adaptiveModel)).toBe(128_000);
    });
  });

  describe('belowReasoningFloor', () => {
    const args = (requested: number | undefined, modelInfo: ModelInfo) => ({
      requested,
      fallback: 4096,
      modelInfo,
      modelMaxOutputTokens: modelInfo.max_tokens,
    });

    it('reports an explicit budget below the floor without changing the resolved budget', () => {
      expect(belowReasoningFloor(args(8192, adaptiveModel))).toEqual({
        requested: 8192,
        floor: ADAPTIVE_THINKING_MAX_TOKENS_FLOOR,
      });
      expect(resolve(8192, adaptiveModel)).toBe(8192);
    });

    it('reports on an OpenAI reasoning model too', () => {
      expect(belowReasoningFloor(args(16_000, openAiReasoningModel))?.floor).toBe(ADAPTIVE_THINKING_MAX_TOKENS_FLOOR);
    });

    it('does not report a budget at or above the floor', () => {
      expect(belowReasoningFloor(args(ADAPTIVE_THINKING_MAX_TOKENS_FLOOR, adaptiveModel))).toBeUndefined();
      expect(belowReasoningFloor(args(100_000, adaptiveModel))).toBeUndefined();
    });

    // An absent request is sized for the model, so there is nothing below the floor to report.
    it('does not report an absent or unusable request', () => {
      expect(belowReasoningFloor(args(undefined, adaptiveModel))).toBeUndefined();
      expect(belowReasoningFloor(args(Number.NaN, adaptiveModel))).toBeUndefined();
      expect(belowReasoningFloor(args(0, adaptiveModel))).toBeUndefined();
    });

    it('does not report on a model that does not reason inside its budget', () => {
      expect(belowReasoningFloor(args(2048, legacyModel))).toBeUndefined();
      expect(
        belowReasoningFloor(args(2048, { ...legacyModel, backend: ModelBackend.Gemini, max_tokens: 65_536 }))
      ).toBeUndefined();
    });

    // A model capped below the floor cannot be given more than its cap, so asking for the cap is not a shortfall.
    it('measures against the model cap when it is below the floor', () => {
      const smallCap: ModelInfo = { ...adaptiveModel, max_tokens: 16_384 };
      expect(belowReasoningFloor(args(16_384, smallCap))).toBeUndefined();
      expect(belowReasoningFloor(args(8192, smallCap))).toEqual({ requested: 8192, floor: 16_384 });
    });
  });

  describe('absence is sized for the model', () => {
    it('defaults an adaptive model to the shared floor', () => {
      expect(resolve(undefined, adaptiveModel)).toBe(ADAPTIVE_THINKING_MAX_TOKENS_FLOOR);
    });

    it('defaults a legacy model to the caller-supplied fallback', () => {
      expect(resolve(undefined, legacyModel)).toBe(4096);
    });

    describe('Gemini thinking models', () => {
      const geminiModel: ModelInfo = {
        ...baseModelInfo,
        id: 'gemini-3-pro' as ModelInfo['id'],
        name: 'Gemini 3 Pro',
        backend: ModelBackend.Gemini,
        max_tokens: 65_536,
        can_think: true,
      };

      it('defaults an unset budget to the declared model cap', () => {
        expect(resolve(undefined, geminiModel)).toBe(65_536);
      });

      it('does not raise an explicit budget', () => {
        expect(resolve(2048, geminiModel)).toBe(2048);
      });

      it('keeps the fallback when the cap is derived', () => {
        expect(resolve(undefined, { ...geminiModel, max_tokens: 4096, maxOutputTokensDerived: true })).toBe(4096);
      });

      it('keeps the fallback when the model cannot think', () => {
        expect(resolve(undefined, { ...geminiModel, max_tokens: 8192, can_think: false })).toBe(4096);
      });
    });

    // The starvation this fixes: OpenAI spends reasoning inside max_completion_tokens,
    // so a 4096 default was consumed entirely by reasoning and the turn came back empty.
    it('defaults an OpenAI reasoning model to the shared floor', () => {
      expect(resolve(undefined, openAiReasoningModel)).toBe(ADAPTIVE_THINKING_MAX_TOKENS_FLOOR);
    });

    // Catalog-only reasoning models are not in any hardcoded set, so the reasoning-shaped
    // max-tokens param plus can_think has to carry them.
    it('defaults an unlisted but reasoning-shaped catalog model to the shared floor', () => {
      expect(resolve(undefined, catalogOnlyReasoningModel)).toBe(ADAPTIVE_THINKING_MAX_TOKENS_FLOOR);
    });

    // can_think alone must not trigger headroom: legacy thinking is opt-in and
    // separately budgeted, so these models would pay for room they never use.
    it('does not give a non-reasoning-shaped model the floor merely for can_think', () => {
      expect(resolve(undefined, { ...legacyModel, can_think: true })).toBe(4096);
    });
  });

  describe('clamps to the model output cap', () => {
    it('clamps an over-large explicit budget', () => {
      expect(resolve(500_000, legacyModel)).toBe(128_000);
    });

    // Over-requesting 400s the whole turn, so the adaptive default must yield to a
    // model whose own cap is smaller than the floor.
    it('clamps the adaptive default on a model capped below the floor', () => {
      const smallCap: ModelInfo = { ...adaptiveModel, max_tokens: 8192 };
      expect(resolve(undefined, smallCap)).toBe(8192);
    });
  });

  /**
   * A cap toModelInfo DERIVED (the 4096 default for a row that declares none) is not the
   * model's real ceiling. Clamping to it produces min(64000, 4096) for a model that reasons
   * inside its output budget - the same starvation the floor above exists to prevent, arrived
   * at from a default rather than from data.
   */
  describe('a derived cap does not clamp a model that reasons inside its budget', () => {
    const derived = (info: ModelInfo, max_tokens = 4096): ModelInfo => ({
      ...info,
      max_tokens,
      maxOutputTokensDerived: true,
    });

    it('keeps the adaptive floor', () => {
      expect(resolve(undefined, derived(adaptiveModel))).toBe(ADAPTIVE_THINKING_MAX_TOKENS_FLOOR);
    });

    it('keeps the floor for a catalog-only reasoning-shaped model', () => {
      expect(resolve(undefined, derived(catalogOnlyReasoningModel))).toBe(ADAPTIVE_THINKING_MAX_TOKENS_FLOOR);
    });

    it('honors an explicit budget above the derived cap', () => {
      expect(resolve(32_000, derived(adaptiveModel))).toBe(32_000);
    });

    // Still a clamp, just a defensible one: an over-request would 400 the turn, and the value
    // also sizes the credit pre-reservation.
    it('clamps an over-large explicit budget to the stand-in ceiling', () => {
      expect(resolve(500_000, derived(adaptiveModel))).toBe(ADAPTIVE_THINKING_MAX_TOKENS_FLOOR);
    });

    // contextWindow is the input+output budget, so the stand-in ceiling may claim at most half
    // of what is left after the safety buffer - otherwise the prompt has nowhere to go.
    it('leaves the prompt room on a window too small to fund the floor', () => {
      expect(resolve(undefined, derived({ ...adaptiveModel, contextWindow: 60_000 }))).toBe(29_500);
    });

    // Never shrinks: on a window too small even for that share, the derived cap still stands.
    it('never resolves below the derived cap itself', () => {
      expect(resolve(undefined, derived({ ...adaptiveModel, contextWindow: 8_000 }))).toBe(4096);
    });

    // Nothing changes for a model that does not reason inside its budget: 4096 was never a
    // starving default there, and the derived value is the most conservative thing known.
    it('still clamps a non-reasoning model', () => {
      expect(resolve(500_000, derived(legacyModel))).toBe(4096);
    });

    // A declared cap is data about the model and keeps clamping, adaptive or not.
    it('still clamps an adaptive model to a declared cap', () => {
      expect(resolve(undefined, { ...adaptiveModel, max_tokens: 8192 })).toBe(8192);
    });
  });

  /**
   * The resolver has to be total. It sizes a credit reservation two call sites downstream,
   * and `Math.min(n, undefined)` is NaN - which reached a Mongoose `currentCredits` write as
   * an opaque mid-stream cast error, and slipped past the org per-member cap on the way
   * (`used + NaN > cap` is false). `ModelInfo.max_tokens` is typed `number`, but that is a
   * claim about catalog data: a row built anywhere other than toModelInfo can omit it.
   */
  describe('an unusable model cap does not poison the budget', () => {
    const capped = (max_tokens: unknown): ModelInfo => ({ ...legacyModel, max_tokens }) as ModelInfo;

    it('falls back to the fallback when a non-reasoning row declares no cap', () => {
      expect(resolve(undefined, capped(undefined))).toBe(4096);
    });

    it('keeps the adaptive floor rather than re-pinning to 4096 when the cap is absent', () => {
      expect(resolve(undefined, { ...adaptiveModel, max_tokens: undefined } as ModelInfo)).toBe(
        ADAPTIVE_THINKING_MAX_TOKENS_FLOOR
      );
    });

    // An unknown cap must not silently shrink a deliberate choice - that is the same class of
    // bug as the starvation above, just aimed at the caller instead of the model.
    it('honors an explicit budget when the cap is absent', () => {
      expect(resolve(32_000, capped(undefined))).toBe(32_000);
    });

    it.each([
      ['NaN', Number.NaN],
      ['Infinity', Number.POSITIVE_INFINITY],
      ['zero', 0],
      ['negative', -1],
    ])('treats a %s cap as unknown rather than clamping to it', (_label, value) => {
      expect(resolve(undefined, capped(value))).toBe(4096);
    });

    it('never returns a non-finite budget for any of those rows', () => {
      for (const value of [undefined, Number.NaN, Number.POSITIVE_INFINITY, 0, -1]) {
        expect(Number.isFinite(resolve(undefined, capped(value)))).toBe(true);
        expect(Number.isFinite(resolve(8192, capped(value)))).toBe(true);
      }
    });

    // A caller can hand us junk too, and it lands on the same money path.
    it('treats a non-finite requested budget as no preference', () => {
      expect(resolve(Number.NaN, legacyModel)).toBe(4096);
      expect(resolve(Number.NaN, adaptiveModel)).toBe(ADAPTIVE_THINKING_MAX_TOKENS_FLOOR);
    });
  });

  // Bedrock's Kimi ids reason inside max_tokens but match none of the shape checks:
  // no adaptive thinkingStyle, no reasoning_effort, plain max_tokens. Left on the
  // 4096 fallback, k2-thinking spent the whole budget on its monologue and the reply
  // reached the user as a reasoning trace cut off at </think>.
  describe('models that reason inside the output budget by id', () => {
    const kimiThinking: ModelInfo = {
      ...baseModelInfo,
      id: ChatModels.KIMI_K2_THINKING_BEDROCK,
      name: 'Kimi K2 Thinking (Bedrock)',
      backend: ModelBackend.Bedrock,
      max_tokens: 16_384,
    };
    const kimiK25: ModelInfo = { ...kimiThinking, id: ChatModels.KIMI_K2_5_BEDROCK, name: 'Kimi K2.5 (Bedrock)' };

    it('defaults k2-thinking to its own cap rather than the fallback', () => {
      expect(resolve(undefined, kimiThinking)).toBe(16_384);
    });

    it('defaults k2.5 to its own cap rather than the fallback', () => {
      expect(resolve(undefined, kimiK25)).toBe(16_384);
    });

    it('still honors an explicit caller budget', () => {
      expect(resolve(2048, kimiThinking)).toBe(2048);
    });

    it.each([
      ChatModels.KIMI_K3_1_PRO,
      ChatModels.KIMI_K2_6,
      ChatModels.KIMI_K2_7_CODE,
      ChatModels.KIMI_K2_7_CODE_HIGHSPEED,
    ])('defaults direct %s to the reasoning floor, not the 4096 fallback', id => {
      const model: ModelInfo = { ...kimiThinking, id, name: id, max_tokens: 131_072 };
      expect(resolve(undefined, model)).toBe(ADAPTIVE_THINKING_MAX_TOKENS_FLOOR);
    });

    it('leaves a non-listed model on the fallback', () => {
      expect(resolve(undefined, legacyModel)).toBe(4096);
    });

    it('reports the Kimi ids as reasoning within the output budget', () => {
      expect(reasonsWithinOutputBudget(kimiThinking)).toBe(true);
      expect(reasonsWithinOutputBudget(kimiK25)).toBe(true);
      expect(reasonsWithinOutputBudget(legacyModel)).toBe(false);
    });

    // DeepSeek Flash misses every shape check for a different reason than Kimi: the
    // dispatch profile says `max_tokens` (which is what DeepSeek takes) rather than
    // `max_completion_tokens`, so the catalog-only clause cannot see it either. Left on
    // the 4096 fallback it reasons at effort 'high' inside that budget, returns
    // finish_reason 'length' with no content, and deepseekBackend throws.
    const deepseekFlash: ModelInfo = {
      ...baseModelInfo,
      id: ChatModels.DEEPSEEK_FLASH,
      name: 'DeepSeek Flash',
      backend: ModelBackend.DeepSeek,
      can_think: true,
      max_tokens: 393_216,
      dispatchProfile: { maxTokensParam: 'max_tokens', toolTransport: 'chat' },
    };

    it('reports DeepSeek Flash as reasoning within the output budget', () => {
      expect(reasonsWithinOutputBudget(deepseekFlash)).toBe(true);
    });

    it('defaults DeepSeek Flash to the reasoning floor, not the 4096 fallback', () => {
      // Its own cap is far above the floor, so the floor is what applies.
      expect(resolve(undefined, deepseekFlash)).toBe(ADAPTIVE_THINKING_MAX_TOKENS_FLOOR);
    });

    it('still honors an explicit budget on DeepSeek Flash', () => {
      expect(resolve(8192, deepseekFlash)).toBe(8192);
    });

    const deepseekV4Pro: ModelInfo = {
      ...baseModelInfo,
      id: ChatModels.DEEPSEEK_V4_PRO,
      name: 'DeepSeek V4 Pro',
      backend: ModelBackend.DeepSeek,
      can_think: true,
      max_tokens: 393_216,
      dispatchProfile: { maxTokensParam: 'max_tokens', toolTransport: 'chat' },
    };

    it('reports DeepSeek V4 Pro as reasoning within the output budget', () => {
      expect(reasonsWithinOutputBudget(deepseekV4Pro)).toBe(true);
    });

    it('defaults DeepSeek V4 Pro to the reasoning floor, not the 4096 fallback', () => {
      expect(resolve(undefined, deepseekV4Pro)).toBe(ADAPTIVE_THINKING_MAX_TOKENS_FLOOR);
    });

    it('still honors an explicit budget on DeepSeek V4 Pro', () => {
      expect(resolve(8192, deepseekV4Pro)).toBe(8192);
    });

    // Bedrock DeepSeek R1 also inlines its monologue into the output budget
    // (bedrockBackend/deepseek.ts) and matches no shape check either: no
    // thinkingStyle, absent from REASONING_SUPPORTED_MODELS, and its profile
    // declares plain max_tokens. Its cap is 32K, so the floor resolves to that cap -
    // the value that actually leaves room for an answer after a long trace.
    const deepseekR1Bedrock: ModelInfo = {
      ...baseModelInfo,
      id: ChatModels.DEEPSEEK_R1_BEDROCK,
      name: 'DeepSeek R1',
      backend: ModelBackend.Bedrock,
      max_tokens: 32_768,
      can_stream: true,
      supportsVision: false,
    };

    it('reports Bedrock DeepSeek R1 as reasoning within the output budget', () => {
      expect(reasonsWithinOutputBudget(deepseekR1Bedrock)).toBe(true);
    });

    it('defaults Bedrock DeepSeek R1 to its own cap rather than the 4096 fallback', () => {
      expect(resolve(undefined, deepseekR1Bedrock)).toBe(32_768);
    });

    it('still honors an explicit budget on Bedrock DeepSeek R1', () => {
      expect(resolve(8192, deepseekR1Bedrock)).toBe(8192);
    });
  });
});

const effortOf = (result: ReturnType<typeof buildThinkingParams>): AnthropicEffort | undefined =>
  (result.thinkingConfig as { output_config?: { effort: AnthropicEffort } }).output_config?.effort;

describe('Anthropic effort levels', () => {
  it('offers exactly the five levels the current Claude models accept', () => {
    expect(ANTHROPIC_EFFORT_LEVELS).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
  });

  it.each(ANTHROPIC_EFFORT_LEVELS)('sends %s through to output_config', level => {
    const result = buildThinkingParams(ChatModels.CLAUDE_5_OPUS, adaptiveModel, 16000, 4096, level);
    expect(effortOf(result)).toBe(level);
  });

  // A legacy model has no output_config at all, so no level can reach it.
  it.each(ANTHROPIC_EFFORT_LEVELS)('never emits output_config on a legacy model for %s', level => {
    const result = buildThinkingParams(ChatModels.CLAUDE_4_6_OPUS, legacyModel, 16000, 4096, level);
    expect('output_config' in result.thinkingConfig).toBe(false);
  });
});

describe('supportsAnthropicEffort', () => {
  it.each(Array.from(ANTHROPIC_OUTPUT_CONFIG_EFFORT_MODELS))('accepts %s from the capability set', id => {
    expect(supportsAnthropicEffort(id, undefined)).toBe(true);
  });

  // The record is the fallback for a model only the catalog knows about.
  it('accepts a catalog-only model whose record says adaptive', () => {
    expect(supportsAnthropicEffort('claude-opus-9-unreleased', adaptiveModel)).toBe(true);
  });

  it('rejects a legacy Claude model', () => {
    expect(supportsAnthropicEffort(ChatModels.CLAUDE_4_6_OPUS, legacyModel)).toBe(false);
  });

  it('rejects an OpenAI reasoning model, whose effort is a different wire field', () => {
    expect(supportsAnthropicEffort(ChatModels.GPT5_6_SOL, openAiReasoningModel)).toBe(false);
  });

  // A set member must get the effort shape even when its catalog row is sparse, which
  // is the whole reason the set is consulted ahead of the record.
  it('builds the adaptive shape for a set member whose record omits thinkingStyle', () => {
    const sparse: ModelInfo = { ...baseModelInfo, id: ChatModels.CLAUDE_5_OPUS, thinkingStyle: undefined };
    const result = buildThinkingParams(ChatModels.CLAUDE_5_OPUS, sparse, 16000, 4096, 'xhigh');
    expect(result.thinkingConfig.thinking).toEqual({ type: 'adaptive' });
    expect(effortOf(result)).toBe('xhigh');
  });
});

describe('toAnthropicEffort', () => {
  // The four shared names mean the same depth on both sides, so they pass through.
  // Promoting 'xhigh' to 'max' (what Kimi and DeepSeek do) would buy more reasoning
  // than was asked for, because unlike those providers Anthropic has both levels.
  it.each([
    ['low', 'low'],
    ['medium', 'medium'],
    ['high', 'high'],
    ['xhigh', 'xhigh'],
  ] as const)('passes %s through unchanged', (input, expected) => {
    expect(toAnthropicEffort(input)).toBe(expected);
  });

  // Omitting instead would leave the turn on the 'high' default - MORE reasoning than
  // a least-effort request asked for, not less.
  it.each(['none', 'minimal'] as const)('resolves %s to the least level Anthropic can express', input => {
    expect(toAnthropicEffort(input)).toBe('low');
  });

  it('maps an unstated effort to undefined so the default survives', () => {
    expect(toAnthropicEffort(undefined)).toBeUndefined();
  });

  // The guarantee the mapping exists for: nothing outside Anthropic's vocabulary
  // can reach output_config.effort.
  it('only ever produces a level Anthropic accepts', () => {
    const everyValue: readonly ReasoningEffort[] = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'];
    for (const value of everyValue) {
      const mapped = toAnthropicEffort(value);
      expect(mapped).toBeDefined();
      expect(ANTHROPIC_EFFORT_LEVELS).toContain(mapped);
    }
  });
});

describe('resolveAnthropicEffort', () => {
  describe('an unstated effort behaves exactly as before effort was wired', () => {
    it('is high for an ordinary turn', () => {
      expect(resolveAnthropicEffort({})).toBe('high');
      expect(resolveAnthropicEffort({})).toBe(DEFAULT_ANTHROPIC_EFFORT);
    });

    it('is medium for a QuestMaster turn', () => {
      expect(resolveAnthropicEffort({ questMaster: true })).toBe('medium');
      expect(resolveAnthropicEffort({ questMaster: true })).toBe(DEFAULT_QUEST_MASTER_ANTHROPIC_EFFORT);
    });

    it('is unchanged when both effort options are explicitly undefined', () => {
      expect(resolveAnthropicEffort({ anthropicEffort: undefined, reasoningEffort: undefined })).toBe('high');
      expect(
        resolveAnthropicEffort({ questMaster: true, anthropicEffort: undefined, reasoningEffort: undefined })
      ).toBe('medium');
    });

    // buildThinkingParams defaults to the same value, so a caller that passes no
    // effort argument at all is on the old behavior too.
    it('matches what buildThinkingParams sends with no effort argument', () => {
      const result = buildThinkingParams(ChatModels.CLAUDE_5_OPUS, adaptiveModel, 16000, 4096);
      expect(effortOf(result)).toBe(resolveAnthropicEffort({}));
    });
  });

  describe('a stated effort wins', () => {
    it.each(ANTHROPIC_EFFORT_LEVELS)('takes the native option %s over the default', level => {
      expect(resolveAnthropicEffort({ anthropicEffort: level })).toBe(level);
    });

    it('takes the native option over a QuestMaster default', () => {
      expect(resolveAnthropicEffort({ questMaster: true, anthropicEffort: 'max' })).toBe('max');
    });

    it('maps reasoningEffort when the native option is unset', () => {
      expect(resolveAnthropicEffort({ reasoningEffort: 'xhigh' })).toBe('xhigh');
      expect(resolveAnthropicEffort({ reasoningEffort: 'none' })).toBe('low');
    });

    // The native option is in Anthropic's own vocabulary, so it is the more specific
    // statement of the two and the only route to 'max'.
    it('prefers the native option to a conflicting reasoningEffort', () => {
      expect(resolveAnthropicEffort({ anthropicEffort: 'max', reasoningEffort: 'low' })).toBe('max');
    });

    it('overrides the QuestMaster default from reasoningEffort', () => {
      expect(resolveAnthropicEffort({ questMaster: true, reasoningEffort: 'xhigh' })).toBe('xhigh');
    });
  });

  describe('the unstated default is per model', () => {
    const MEDIUM = [
      ChatModels.CLAUDE_5_5_OPUS,
      ChatModels.CLAUDE_5_5_OPUS_BEDROCK,
      ChatModels.CLAUDE_5_5_HAIKU,
      ChatModels.CLAUDE_5_5_HAIKU_BEDROCK,
    ];
    const HIGH = [
      ChatModels.CLAUDE_5_OPUS,
      ChatModels.CLAUDE_5_OPUS_BEDROCK,
      ChatModels.CLAUDE_5_5_SONNET_BEDROCK,
      ChatModels.CLAUDE_4_7_OPUS,
      ChatModels.CLAUDE_4_7_OPUS_BEDROCK,
    ];

    it.each(MEDIUM)('is medium for %s', model => {
      expect(resolveAnthropicEffort({ model })).toBe('medium');
    });

    it.each(HIGH)('is high for %s', model => {
      expect(resolveAnthropicEffort({ model })).toBe('high');
    });

    it.each([
      'claude-opus-5-5-20270101',
      'us.anthropic.claude-opus-5-5',
      'eu.anthropic.claude-haiku-5-5-v1:0',
      'apac.anthropic.claude-opus-5-5-20270101-v1:0',
      'claude-opus-5-5[1m]',
    ])('is medium for %s, another spelling of a medium model', model => {
      expect(resolveAnthropicEffort({ model })).toBe('medium');
    });

    it.each(['claude-sonnet-5-5', 'us.anthropic.claude-sonnet-5-5-v1:0', 'claude-opus-5-5-1', 'gpt-5', 'opus-5-5'])(
      'is high for %s',
      model => {
        expect(resolveAnthropicEffort({ model })).toBe('high');
      }
    );

    it.each(MEDIUM)('lets a stated effort override the default on %s', model => {
      expect(resolveAnthropicEffort({ model, anthropicEffort: 'high' })).toBe('high');
      expect(resolveAnthropicEffort({ model, anthropicEffort: 'xhigh' })).toBe('xhigh');
      expect(resolveAnthropicEffort({ model, reasoningEffort: 'low' })).toBe('low');
      expect(resolveAnthropicEffort({ model, reasoningEffort: 'high' })).toBe('high');
    });

    it('keeps QuestMaster at medium on a high-default model', () => {
      expect(resolveAnthropicEffort({ model: ChatModels.CLAUDE_5_OPUS, questMaster: true })).toBe('medium');
    });
  });
});

describe('planReasoningEffort', () => {
  const adaptive = (id: string): ModelInfo => ({ ...baseModelInfo, id, thinkingStyle: 'adaptive' });
  const legacy: ModelInfo = { ...baseModelInfo, id: ChatModels.CLAUDE_4_5_SONNET };

  describe('adaptive models', () => {
    it.each([ChatModels.CLAUDE_5_SONNET, ChatModels.CLAUDE_5_5_HAIKU, ChatModels.CLAUDE_5_5_HAIKU_BEDROCK])(
      'turns thinking off with `disabled` where the model accepts it (%s)',
      id => {
        expect(planReasoningEffort(id, adaptive(id), 'none', 800)).toEqual({
          kind: 'off',
          thinking: { type: 'disabled' },
        });
      }
    );

    it.each([ChatModels.CLAUDE_5_5_SONNET, ChatModels.CLAUDE_5_5_SONNET_BEDROCK])(
      'uses `between_tools` for Sonnet 5.5 (%s), which rejects `disabled`',
      id => {
        expect(planReasoningEffort(id, adaptive(id), 'none', 800)).toEqual({
          kind: 'off',
          thinking: { type: 'between_tools' },
        });
      }
    );

    it('falls back to the lowest effort on a model with no off switch', () => {
      const id = ChatModels.CLAUDE_5_5_OPUS;
      expect(planReasoningEffort(id, adaptive(id), 'none', 800)).toEqual({
        kind: 'adaptive',
        thinking: { type: 'adaptive' },
        output_config: { effort: 'low' },
      });
    });

    it.each([
      ['minimal', 'low'],
      ['low', 'low'],
      ['medium', 'medium'],
      ['high', 'high'],
      ['xhigh', 'xhigh'],
    ] as const)('maps %s to effort %s', (requested, expected) => {
      const plan = planReasoningEffort(ChatModels.CLAUDE_5_OPUS, adaptive(ChatModels.CLAUDE_5_OPUS), requested, 800);
      expect(plan).toEqual({ kind: 'adaptive', thinking: { type: 'adaptive' }, output_config: { effort: expected } });
    });
  });

  describe('legacy models', () => {
    it('leaves the request alone for `none`, since they do not think unless asked', () => {
      expect(planReasoningEffort(legacy.id, legacy, 'none', 8192)).toEqual({ kind: 'default' });
    });

    it('maps effort to a thinking budget', () => {
      expect(planReasoningEffort(legacy.id, legacy, 'medium', 8192)).toEqual({
        kind: 'budget',
        thinking: { type: 'enabled', budget_tokens: 4096 },
        temperature: 1,
      });
    });

    it('clamps the budget under max_tokens instead of raising max_tokens', () => {
      const plan = planReasoningEffort(legacy.id, legacy, 'high', 8192);
      expect(plan).toMatchObject({
        kind: 'budget',
        thinking: { budget_tokens: 8192 - THINKING_ANSWER_HEADROOM_TOKENS },
      });
    });

    it('skips thinking when even the minimum budget cannot fit', () => {
      expect(planReasoningEffort(legacy.id, legacy, 'low', 800)).toEqual({ kind: 'default' });
    });
  });

  it('leaves a model that cannot think alone', () => {
    const noThinking: ModelInfo = { ...baseModelInfo, id: ChatModels.CLAUDE_3_5_HAIKU_ANTHROPIC, can_think: false };
    expect(planReasoningEffort(noThinking.id, noThinking, 'high', 8192)).toEqual({ kind: 'default' });
  });
});

describe('isAdaptiveThinkingByDefault', () => {
  const adaptive = (id: string): ModelInfo => ({ ...baseModelInfo, id, thinkingStyle: 'adaptive' });
  const byDefault = Object.values(ChatModels).filter(id => isAdaptiveThinkingByDefault(id, adaptive(id)));

  it('covers the Sonnet 5, Fable, Opus 5 and Haiku 5.5 lines, direct and Bedrock', () => {
    expect(byDefault).toEqual(
      expect.arrayContaining([
        ChatModels.CLAUDE_5_SONNET,
        ChatModels.CLAUDE_5_5_SONNET,
        ChatModels.CLAUDE_5_5_SONNET_BEDROCK,
        ChatModels.CLAUDE_FABLE_5,
        ChatModels.CLAUDE_FABLE_5_1_BEDROCK,
        ChatModels.CLAUDE_5_OPUS,
        ChatModels.CLAUDE_5_5_OPUS_BEDROCK,
        ChatModels.CLAUDE_5_5_HAIKU,
      ])
    );
  });

  it('excludes adaptive models that only think when asked, and legacy ones', () => {
    expect(isAdaptiveThinkingByDefault(ChatModels.CLAUDE_4_7_OPUS, adaptive(ChatModels.CLAUDE_4_7_OPUS))).toBe(false);
    expect(isAdaptiveThinkingByDefault(ChatModels.CLAUDE_4_6_SONNET, baseModelInfo)).toBe(false);
  });

  it('requires a model that can think', () => {
    const id = ChatModels.CLAUDE_5_OPUS;
    expect(isAdaptiveThinkingByDefault(id, { ...adaptive(id), can_think: false })).toBe(false);
  });

  it.each(byDefault)('accepts effort and plans medium as adaptive thinking on %s', id => {
    expect(supportsAnthropicEffort(id, adaptive(id))).toBe(true);
    expect(planReasoningEffort(id, adaptive(id), 'medium', 8192)).toEqual({
      kind: 'adaptive',
      thinking: { type: 'adaptive' },
      output_config: { effort: 'medium' },
    });
  });
});

describe('continuesToolTurnWithoutThinking', () => {
  const toolUse = { type: 'tool_use', id: 't1', name: 'f', input: {} };
  const result = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] };
  const turn = (...assistant: object[]) => [{ role: 'assistant', content: assistant }, result] as unknown as IMessage[];

  it('is true when the replayed tool_use does not open with a thinking block', () => {
    expect(continuesToolTurnWithoutThinking(turn(toolUse))).toBe(true);
    expect(continuesToolTurnWithoutThinking(turn({ type: 'text', text: 'hi' }, toolUse))).toBe(true);
  });

  it('is false when it opens with a thinking or redacted_thinking block', () => {
    expect(continuesToolTurnWithoutThinking(turn({ type: 'thinking', thinking: '', signature: 's' }, toolUse))).toBe(
      false
    );
    expect(continuesToolTurnWithoutThinking(turn({ type: 'redacted_thinking', data: 'd' }, toolUse))).toBe(false);
  });

  it('is false when the history does not end in tool results', () => {
    expect(continuesToolTurnWithoutThinking([{ role: 'user', content: 'hi' }] as unknown as IMessage[])).toBe(false);
  });
});

describe('thinkingCannotBeDisabled', () => {
  const adaptive = (id: string): ModelInfo => ({ ...baseModelInfo, id, thinkingStyle: 'adaptive' });
  const kimi = (id: string): ModelInfo => ({
    ...baseModelInfo,
    id,
    backend: ModelBackend.Kimi,
    thinkingStyle: undefined,
  });

  it.each([
    ChatModels.CLAUDE_5_5_OPUS,
    ChatModels.CLAUDE_5_5_OPUS_BEDROCK,
    ChatModels.CLAUDE_FABLE_5,
    ChatModels.CLAUDE_FABLE_5_BEDROCK,
    ChatModels.CLAUDE_FABLE_5_1_BEDROCK,
  ])('is true for adaptive %s, which has no off switch', id => {
    expect(thinkingCannotBeDisabled(id, adaptive(id))).toBe(true);
  });

  it.each([ChatModels.KIMI_K2_7_CODE, ChatModels.KIMI_K2_7_CODE_HIGHSPEED])('is true for %s', id => {
    expect(thinkingCannotBeDisabled(id, kimi(id))).toBe(true);
  });

  it.each([
    ChatModels.CLAUDE_5_OPUS,
    ChatModels.CLAUDE_5_SONNET,
    ChatModels.CLAUDE_5_5_HAIKU,
    ChatModels.CLAUDE_5_5_SONNET,
    ChatModels.CLAUDE_5_5_SONNET_BEDROCK,
    ChatModels.CLAUDE_4_8_OPUS,
  ])('is false for adaptive %s, which can be switched off', id => {
    expect(thinkingCannotBeDisabled(id, adaptive(id))).toBe(false);
  });

  it('is false for a legacy model and a switchable Kimi model', () => {
    expect(thinkingCannotBeDisabled(ChatModels.CLAUDE_4_6_OPUS, legacyModel)).toBe(false);
    expect(thinkingCannotBeDisabled(ChatModels.KIMI_K2_6, kimi(ChatModels.KIMI_K2_6))).toBe(false);
  });

  it('is false for an adaptive id that cannot think', () => {
    const id = ChatModels.CLAUDE_5_5_OPUS;
    expect(thinkingCannotBeDisabled(id, { ...adaptive(id), can_think: false })).toBe(false);
  });
});
