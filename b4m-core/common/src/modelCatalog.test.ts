import { describe, it, expect } from 'vitest';
import {
  bedrockFoundationIdOf,
  isBedrockRegionProfileId,
  stripBedrockRegionPrefix,
  DEFAULT_MAX_OUTPUT_TOKENS,
  inferVendor,
  isPromptMetaModelType,
  isRenderableModelType,
  isDedicatedApiModel,
  MODEL_INFO_TYPES,
  PROMPT_META_MODEL_TYPES,
  toModelInfo,
  toModelRecord,
} from './modelCatalog';
import type { RenderableModelRecord } from './modelCatalog';
import { ModelBackend } from './models';
import type { ModelInfo } from './models';

const minimal: RenderableModelRecord = {
  id: 'gpt-x',
  vendor: 'openai',
  backend: ModelBackend.OpenAI,
  type: 'text',
  name: 'GPT X',
  contextWindow: 128_000,
};

describe('toModelInfo', () => {
  it('fills every silent field with its documented safe default', () => {
    expect(toModelInfo(minimal)).toEqual({
      id: 'gpt-x',
      type: 'text',
      name: 'GPT X',
      backend: ModelBackend.OpenAI,
      contextWindow: 128_000,
      max_tokens: DEFAULT_MAX_OUTPUT_TOKENS,
      maxOutputTokensDerived: true,
      pricing: {},
      can_stream: undefined,
      can_think: false,
      thinkingStyle: undefined,
      supportsVision: undefined,
      supportsTools: undefined,
      supportsImageVariation: false,
      supportsSafetyTolerance: undefined,
      freeToRun: undefined,
      private: false,
      disabled: false,
      disabledReason: undefined,
      isSuperseded: undefined,
      deprecationDate: undefined,
      trainingCutoff: undefined,
      releaseDate: undefined,
      logoFile: undefined,
      rank: undefined,
      description: undefined,
      isSlowModel: undefined,
    });
  });

  it('never caps max_tokens above the context window', () => {
    expect(toModelInfo({ ...minimal, contextWindow: 2048 }).max_tokens).toBe(2048);
    expect(toModelInfo({ ...minimal, maxOutputTokens: 64_000 }).max_tokens).toBe(64_000);
  });

  it('marks a substituted cap derived and leaves a declared one unmarked', () => {
    expect(toModelInfo(minimal).maxOutputTokensDerived).toBe(true);
    expect(toModelInfo({ ...minimal, maxOutputTokens: 64_000 }).maxOutputTokensDerived).toBeUndefined();
  });

  it('derives can_think and thinkingStyle from the unified reasoning field', () => {
    expect(toModelInfo({ ...minimal, reasoning: { supported: true, style: 'anthropic-adaptive' } })).toMatchObject({
      can_think: true,
      thinkingStyle: 'adaptive',
    });
    expect(toModelInfo({ ...minimal, reasoning: { supported: true, style: 'anthropic-legacy' } })).toMatchObject({
      thinkingStyle: 'legacy',
    });
    // thinkingStyle is Anthropic's; OpenAI's style rides on its own flag so unset still lets the backend decide.
    expect(toModelInfo({ ...minimal, reasoning: { supported: true, style: 'openai-effort' } })).toMatchObject({
      can_think: true,
      thinkingStyle: undefined,
      openaiReasoningEffort: true,
    });
  });

  it('carries the OpenAI effort style and the tools quirk only when the record states them', () => {
    const stated = toModelInfo({
      ...minimal,
      reasoning: { supported: true, style: 'openai-effort', effortIncompatibleWithTools: true },
    });
    expect(stated).toMatchObject({ openaiReasoningEffort: true, effortIncompatibleWithTools: true });

    const silent = toModelInfo({ ...minimal, reasoning: { supported: true, style: 'anthropic-adaptive' } });
    expect(silent).not.toHaveProperty('openaiReasoningEffort');
    expect(silent).not.toHaveProperty('effortIncompatibleWithTools');
    expect(toModelInfo({ ...minimal, reasoning: { supported: false, style: 'openai-effort' } })).not.toHaveProperty(
      'openaiReasoningEffort'
    );
  });

  it('drops the OpenAI effort style of a record that says reasoning is unsupported, in both directions', () => {
    const info = toModelInfo({ ...minimal, reasoning: { supported: false, style: 'openai-effort' } });
    expect(info).not.toHaveProperty('openaiReasoningEffort');
    expect(toModelRecord(info).reasoning).toEqual({ supported: false });
  });

  it('treats either owner as able to disable, and reports the matching reason', () => {
    expect(toModelInfo({ ...minimal, autoDisabled: true, autoDisabledReason: 'awaiting price' })).toMatchObject({
      disabled: true,
      disabledReason: 'awaiting price',
    });
    expect(
      toModelInfo({
        ...minimal,
        disabled: true,
        disabledReason: 'contract expired',
        autoDisabled: true,
        autoDisabledReason: 'awaiting price',
      })
    ).toMatchObject({ disabled: true, disabledReason: 'contract expired' });
  });

  it('disables a retired model even with no date to hide it by', () => {
    expect(toModelInfo({ ...minimal, lifecycle: { status: 'retired' } })).toMatchObject({
      disabled: true,
      disabledReason: 'retired by the provider',
    });
    // Deprecated is still callable: the date, once past, is what hides it.
    expect(toModelInfo({ ...minimal, lifecycle: { status: 'deprecated' } }).disabled).toBe(false);
  });

  it.each([true, false])(
    'round-trips the explicit superseded marker (%s) without disabling the model',
    isSuperseded => {
      const record = { ...minimal, lifecycle: { status: 'active' as const, isSuperseded } };
      const info = toModelInfo(record);
      expect(info).toMatchObject({ isSuperseded, disabled: false });
      expect(info.deprecationDate).toBeUndefined();
      expect(toModelRecord(info).lifecycle).toEqual(record.lifecycle);
    }
  );

  it('passes lifecycle deprecation through and infers nothing else', () => {
    expect(
      toModelInfo({ ...minimal, lifecycle: { status: 'deprecated', deprecationDate: '2026-09-01' } })
    ).toMatchObject({ deprecationDate: '2026-09-01' });
    expect(toModelInfo({ ...minimal, lifecycle: { status: 'active' } }).deprecationDate).toBeUndefined();
  });
});

describe('toModelRecord', () => {
  const info: ModelInfo = {
    id: 'gpt-x',
    type: 'text',
    name: 'GPT X',
    backend: ModelBackend.OpenAI,
    contextWindow: 128_000,
    max_tokens: 32_000,
    pricing: { 128_000: { input: 1e-6, output: 2e-6 } },
    supportsImageVariation: false,
    can_think: true,
    thinkingStyle: 'adaptive',
    rank: 3,
  };

  it('round-trips back to the same ModelInfo, pricing excepted', () => {
    // Pricing has no catalog home: applyModelPriceCatalog is its only writer.
    expect(toModelInfo(toModelRecord(info))).toEqual({ ...info, pricing: {}, private: false, disabled: false });
  });

  it('round-trips the sampling opt-out as temperatureMode unsupported', () => {
    const flagged: ModelInfo = { ...info, acceptsSamplingParams: false };
    expect(toModelRecord(flagged).temperatureMode).toBe('unsupported');
    expect(toModelInfo(toModelRecord(flagged)).acceptsSamplingParams).toBe(false);
  });

  it('leaves the sampling flag absent unless temperatureMode is unsupported', () => {
    expect(toModelRecord(info)).not.toHaveProperty('temperatureMode');
    expect(toModelInfo({ ...toModelRecord(info), temperatureMode: 'free' })).not.toHaveProperty(
      'acceptsSamplingParams'
    );
  });

  it('does not write a derived cap back as a declared one', () => {
    const derived: ModelInfo = { ...info, max_tokens: DEFAULT_MAX_OUTPUT_TOKENS, maxOutputTokensDerived: true };
    expect(toModelRecord(derived).maxOutputTokens).toBeUndefined();
    // And the round trip re-derives the same value rather than losing the model's shape.
    expect(toModelInfo(toModelRecord(derived))).toMatchObject({
      max_tokens: DEFAULT_MAX_OUTPUT_TOKENS,
      maxOutputTokensDerived: true,
    });
  });

  it('never guesses dispatch data, which no ModelInfo field can supply', () => {
    const record = toModelRecord(info);
    expect(record.adapterFamily).toBeUndefined();
    expect(record.dispatchProfile).toBeUndefined();
  });

  it('says nothing about reasoning when the source did not', () => {
    const { can_think: _think, thinkingStyle: _style, ...silent } = info;
    expect(toModelRecord(silent).reasoning).toBeUndefined();
    expect(toModelRecord(info).reasoning).toEqual({ supported: true, style: 'anthropic-adaptive' });
  });

  it('round-trips the OpenAI effort style and the tools quirk', () => {
    const openai: ModelInfo = {
      ...info,
      thinkingStyle: undefined,
      openaiReasoningEffort: true,
      effortIncompatibleWithTools: true,
    };
    expect(toModelRecord(openai).reasoning).toEqual({
      supported: true,
      style: 'openai-effort',
      effortIncompatibleWithTools: true,
    });
    expect(toModelInfo(toModelRecord(openai))).toMatchObject({
      openaiReasoningEffort: true,
      effortIncompatibleWithTools: true,
    });
  });

  it('records a deprecation date as a deprecated lifecycle and nothing else as active', () => {
    expect(toModelRecord({ ...info, deprecationDate: '2026-01-01' }).lifecycle).toEqual({
      status: 'deprecated',
      deprecationDate: '2026-01-01',
    });
    expect(toModelRecord(info).lifecycle).toEqual({ status: 'active' });
  });
});

describe('inferVendor', () => {
  it('answers from the backend for direct providers', () => {
    expect(inferVendor({ id: 'gpt-x', backend: ModelBackend.OpenAI })).toBe('openai');
    expect(inferVendor({ id: 'gemini-x', backend: ModelBackend.Gemini })).toBe('google');
  });

  it('answers from the id namespace for Bedrock, past any region prefix', () => {
    expect(inferVendor({ id: 'anthropic.claude-3-haiku-20240307-v1:0', backend: ModelBackend.Bedrock })).toBe(
      'anthropic'
    );
    expect(inferVendor({ id: 'us.meta.llama4-scout-17b-instruct-v1:0', backend: ModelBackend.Bedrock })).toBe('meta');
    expect(inferVendor({ id: 'global.anthropic.claude-opus-4-6-v1', backend: ModelBackend.Bedrock })).toBe('anthropic');
  });
});

describe('bedrockFoundationIdOf', () => {
  it('strips a cross-region inference-profile prefix', () => {
    expect(bedrockFoundationIdOf('global.anthropic.claude-opus-4-8')).toBe('anthropic.claude-opus-4-8');
    expect(bedrockFoundationIdOf('us.anthropic.claude-sonnet-4-6')).toBe('anthropic.claude-sonnet-4-6');
    expect(bedrockFoundationIdOf('eu.anthropic.claude-haiku-4-5')).toBe('anthropic.claude-haiku-4-5');
    expect(bedrockFoundationIdOf('apac.anthropic.claude-sonnet-4-6')).toBe('anthropic.claude-sonnet-4-6');
  });

  it('returns null for an id with no profile prefix', () => {
    expect(bedrockFoundationIdOf('anthropic.claude-sonnet-4-6')).toBeNull();
    expect(bedrockFoundationIdOf('deepseek.v3-v1:0')).toBeNull();
  });
});

describe('isBedrockRegionProfileId / stripBedrockRegionPrefix', () => {
  it.each(['us.', 'eu.', 'apac.', 'global.'])('recognises and strips the %s scope', scope => {
    const id = `${scope}anthropic.claude-sonnet-4-6`;
    expect(isBedrockRegionProfileId(id)).toBe(true);
    expect(stripBedrockRegionPrefix(id)).toBe('anthropic.claude-sonnet-4-6');
  });

  it('leaves ids without a region scope untouched', () => {
    expect(isBedrockRegionProfileId('anthropic.claude-sonnet-4-6')).toBe(false);
    expect(isBedrockRegionProfileId('usa.anthropic.claude')).toBe(false);
    expect(stripBedrockRegionPrefix('anthropic.claude-sonnet-4-6')).toBe('anthropic.claude-sonnet-4-6');
  });
});

describe('isRenderableModelType', () => {
  it('accepts the types this build narrows on and rejects the rest', () => {
    expect(isRenderableModelType('text')).toBe(true);
    expect(isRenderableModelType('video')).toBe(true);
    expect(isRenderableModelType('embedding')).toBe(false);
    expect(isRenderableModelType('realtime-voice')).toBe(false);
  });
});

describe('isPromptMetaModelType', () => {
  it('accepts the modalities a completion may record', () => {
    expect(isPromptMetaModelType('text')).toBe(true);
    expect(isPromptMetaModelType('image')).toBe(true);
    expect(isPromptMetaModelType('video')).toBe(true);
  });

  // The whole point of the predicate: speech-to-text is a real ModelInfo type, so it reaches the
  // completion path as a catalog value, and it is the one member promptMeta must never persist.
  it('rejects speech-to-text, the catalog type promptMeta does not declare', () => {
    expect(isPromptMetaModelType('speech-to-text')).toBe(false);
  });

  it('rejects a value that is not a model type at all, which is what a legacy row can hold', () => {
    expect(isPromptMetaModelType('')).toBe(false);
    expect(isPromptMetaModelType('embedding')).toBe(false);
  });

  // A new ModelInfo type must be classified deliberately: either promptMeta records it (add it to
  // PROMPT_META_MODEL_TYPES) or the completion path rejects it. This fails until someone chooses.
  it('classifies every ModelInfo type', () => {
    const unclassified = MODEL_INFO_TYPES.filter(type => !isPromptMetaModelType(type) && type !== 'speech-to-text');
    expect(unclassified).toEqual([]);
  });

  it('declares only types that are real ModelInfo types', () => {
    expect(PROMPT_META_MODEL_TYPES.every(type => isRenderableModelType(type))).toBe(true);
  });
});

describe('isDedicatedApiModel', () => {
  it.each([
    'deep-research-preview-04-2026',
    'deep-research-max-preview-04-2026',
    'gemini-2.5-computer-use-preview-10-2025',
    'Deep-Research-Preview',
    'models/deep-research-x',
    'deep-research',
    'o3-deep-research',
    'computer-use-preview',
  ])('matches %s', id => expect(isDedicatedApiModel(id)).toBe(true));

  it.each([
    'gemini-3.5-flash',
    'gemini-2.5-pro',
    'research-assistant-1',
    'gemini-deepresearch',
    'gemini-3-deep-researcher',
    'gpt-5.5',
  ])('does not match %s', id => expect(isDedicatedApiModel(id)).toBe(false));
});
