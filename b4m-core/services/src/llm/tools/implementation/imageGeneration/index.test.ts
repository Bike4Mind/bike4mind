vi.mock('../../helpers/modelAdmission', () => ({
  createToolModelAdmission: vi.fn(async () => ({ assert: vi.fn(async (_modelId: string) => {}) })),
}));
import { createToolModelAdmission } from '../../helpers/modelAdmission';

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ImageModerationBlockedError } from '@bike4mind/utils/imageModeration';
import { ImageModels } from '@bike4mind/common';
import {
  ImageModerationBlockedError as OpenAIModerationBlockedError,
  ImageProviderUnavailableError,
} from '@bike4mind/utils';
import { Logger } from '@bike4mind/observability';
import type { ToolContext } from '../../base/types';
import { PRICEABLE_IMAGE_SIZES } from '../../../imageCostCalculator/OpenAIImageCostCalculator';

// Before the scheduled image-model sunsets, so these cases hold whatever today is.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-01T00:00:00Z'));
});
afterEach(() => vi.useRealTimers());

// The agent-tool image_generation path must run the SAME moderation gate the
// queue-handler ImageGeneration service uses, before context.imageGenerateStorage.upload().
// RekognitionImageModerationService is constructed INLINE in the tool (not via ToolContext DI),
// so this test mocks the AWS-calling class itself rather than injecting a fake through context.
const mockCheckImage = vi.fn();

vi.mock('@bike4mind/utils/imageModeration', async importOriginal => {
  const actual = await importOriginal<typeof import('@bike4mind/utils/imageModeration')>();
  return {
    ...actual,
    // Regular `function` (not an arrow) so `new RekognitionImageModerationService(...)` in the
    // tool works - a constructor call requires a real function, and returning an object from it
    // makes `new` yield that object (standard JS constructor-return semantics).
    RekognitionImageModerationService: vi.fn().mockImplementation(function () {
      return { checkImage: mockCheckImage };
    }),
  };
});

const mockGeminiGenerate = vi.fn();
const mockBflGenerate = vi.fn();
const mockOpenAIGenerate = vi.fn();
const mockXaiGenerate = vi.fn();
vi.mock('@bike4mind/utils', async importOriginal => {
  const actual = await importOriginal<typeof import('@bike4mind/utils')>();
  return {
    ...actual,
    GeminiImageService: vi.fn().mockImplementation(function () {
      return { generate: mockGeminiGenerate };
    }),
    BFLImageService: vi.fn().mockImplementation(function () {
      return { generate: mockBflGenerate };
    }),
    OpenAIImageService: vi.fn().mockImplementation(function () {
      return { generate: mockOpenAIGenerate };
    }),
    XAIImageService: vi.fn().mockImplementation(function () {
      return { generate: mockXaiGenerate };
    }),
  };
});

vi.mock('../../../../apiKeyService', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../../apiKeyService')>();
  return { ...actual, getEffectiveApiKey: vi.fn().mockResolvedValue('fake-gemini-key') };
});

const { mockSaveFromTool } = vi.hoisted(() => ({ mockSaveFromTool: vi.fn() }));
vi.mock('../../helpers/persistGeneratedFile', async importOriginal => {
  const actual = await importOriginal<typeof import('../../helpers/persistGeneratedFile')>();
  return { ...actual, saveGeneratedAssetFromTool: mockSaveFromTool };
});

// Imported after the mocks so `processAndStoreImages` and the Gemini branch pick up the fakes.
const { processAndStoreImages, imageGenerationTool } = await import('./index');

// 1x1 transparent PNG - downloadImageAsBuffer() short-circuits data: URLs with no network call.
const PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

function createFakeContext(): ToolContext {
  return {
    userId: 'u1',
    // any-cast-free minimal fake - only the fields processAndStoreImages/moderateToolImage touch.
    user: {} as ToolContext['user'],
    sessionId: 's1',
    logger: {
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
      info: vi.fn(),
    } as unknown as ToolContext['logger'],
    db: {
      adminSettings: {
        findAll: vi.fn().mockResolvedValue([{ settingName: 'ImageModerationEnabled', settingValue: 'true' }]),
        findBySettingNames: vi.fn().mockResolvedValue([]),
      },
      imageModerationIncidents: { record: vi.fn().mockResolvedValue(undefined) },
    } as unknown as ToolContext['db'],
    storage: {} as ToolContext['storage'],
    imageGenerateStorage: {
      upload: vi.fn().mockResolvedValue('generated/stored-key.png'),
      getSignedUrl: vi.fn(),
      getPublicUrl: vi.fn(),
    },
    statusUpdate: vi.fn().mockResolvedValue(undefined),
    llm: {} as ToolContext['llm'],
  };
}

describe('image_generation processAndStoreImages moderation gate (agent-tool serve-gate bypass)', () => {
  const RENDER = {
    model: 'gpt-image-2',
    provider: 'openai',
    prompt: 'a lighthouse at dusk',
    request: { model: 'gpt-image-2', prompt: 'a lighthouse at dusk', n: 2, quality: 'high' },
  };

  beforeEach(() => {
    mockCheckImage.mockReset();
    mockSaveFromTool.mockReset().mockResolvedValue({ saved: true, fileId: 'f1', s3Key: 'k', fileName: 'n' });
  });

  it('block: moderation rejects the image — upload is NOT called and the call rejects', async () => {
    mockCheckImage.mockRejectedValue(
      new ImageModerationBlockedError([{ name: 'Explicit Nudity', parentName: '', confidence: 99.1 }])
    );
    const context = createFakeContext();

    await expect(processAndStoreImages([PNG_DATA_URL], context, RENDER)).rejects.toBeInstanceOf(
      ImageModerationBlockedError
    );

    expect(context.imageGenerateStorage.upload).not.toHaveBeenCalled();
    expect(mockSaveFromTool).not.toHaveBeenCalled();
  });

  it('clean image: moderation passes — upload IS called', async () => {
    mockCheckImage.mockResolvedValue(undefined);
    const context = createFakeContext();

    const result = await processAndStoreImages([PNG_DATA_URL], context, RENDER);

    expect(mockCheckImage).toHaveBeenCalledTimes(1);
    expect(context.imageGenerateStorage.upload).toHaveBeenCalledTimes(1);
    expect(result).toHaveLength(1);
  });

  it('saves each image to files with the prompt and model', async () => {
    mockCheckImage.mockResolvedValue(undefined);
    const context = createFakeContext();

    await processAndStoreImages([PNG_DATA_URL, PNG_DATA_URL], context, RENDER);

    expect(mockSaveFromTool).toHaveBeenCalledTimes(2);
    expect(mockSaveFromTool).toHaveBeenCalledWith(context, {
      bytes: expect.any(Buffer),
      contentType: 'image/png',
      generation: {
        generator: 'image',
        provider: 'openai',
        modelId: 'gpt-image-2',
        prompt: RENDER.prompt,
        jobId: expect.any(String),
        request: RENDER.request,
      },
      generatedOutputKey: 'generated/stored-key.png',
    });
  });

  it('gives each image of a batch its own index-suffixed jobId', async () => {
    mockCheckImage.mockResolvedValue(undefined);
    const context = createFakeContext();

    await processAndStoreImages([PNG_DATA_URL, PNG_DATA_URL], context, RENDER);

    const jobIds = mockSaveFromTool.mock.calls.map(call => call[1].generation.jobId as string);
    expect(jobIds[0]).toMatch(/-0$/);
    expect(jobIds[1]).toMatch(/-1$/);
    expect(new Set(jobIds).size).toBe(2);
  });

  it('a skipped save still returns the stored images', async () => {
    mockCheckImage.mockResolvedValue(undefined);
    mockSaveFromTool.mockResolvedValue({ saved: false, reason: 'storage_limit' });
    const context = createFakeContext();

    const result = await processAndStoreImages([PNG_DATA_URL], context, RENDER);

    expect(result).toEqual(['generated/stored-key.png']);
  });
});

describe('image_generation local-image env gating (self-host only)', () => {
  const savedSelfHost = process.env.B4M_SELF_HOST;
  const savedUrl = process.env.IMAGE_GEN_BASE_URL;
  afterEach(() => {
    if (savedSelfHost === undefined) delete process.env.B4M_SELF_HOST;
    else process.env.B4M_SELF_HOST = savedSelfHost;
    if (savedUrl === undefined) delete process.env.IMAGE_GEN_BASE_URL;
    else process.env.IMAGE_GEN_BASE_URL = savedUrl;
  });

  it('refuses to dispatch a local-image model when IMAGE_GEN_BASE_URL is set but B4M_SELF_HOST is not', async () => {
    delete process.env.B4M_SELF_HOST;
    process.env.IMAGE_GEN_BASE_URL = 'http://imagegen:7860';
    const context = createFakeContext();

    const { toolFn } = imageGenerationTool.implementation(context, { model: 'local-image/sd15' });

    // requireApiKey sees no base URL (env ignored outside self-host) and throws
    // the generic "unavailable" error rather than dispatching a free generation.
    await expect(toolFn({ prompt: 'a red bike' })).rejects.toThrow(/unavailable/i);
  });
});

describe('image_generation effective-arg precedence (tool call vs client imageConfig)', () => {
  beforeEach(() => {
    mockOpenAIGenerate.mockReset();
    mockOpenAIGenerate.mockResolvedValue([PNG_DATA_URL]);
    mockCheckImage.mockReset();
    mockCheckImage.mockResolvedValue(undefined);
  });

  // The client always sends a fully-populated imageConfig (useSendMessage fills quality from
  // the persisted store), so "client value || tool value" silently discarded every tier the
  // model asked for. The tool call must win; the client value is only a fallback.
  it('a tool-call tier overrides an always-populated client imageConfig quality', async () => {
    const context = createFakeContext();
    const onStart = vi.fn().mockResolvedValue(undefined);
    context.onStart = onStart;

    const { toolFn } = imageGenerationTool.implementation(context, {
      model: ImageModels.GPT_IMAGE_2,
      quality: 'standard',
      size: '1024x1024',
    });

    await toolFn({ prompt: 'a red bike', quality: 'hd' });

    expect(onStart).toHaveBeenCalledWith('image_generation', expect.objectContaining({ quality: 'hd' }));
    expect(mockOpenAIGenerate).toHaveBeenCalledWith('a red bike', expect.objectContaining({ quality: 'hd' }));
  });

  // Billing follows the dispatched args, so what onStart records and what the provider is
  // handed must be the same resolved set - otherwise the ledger describes an image nobody made.
  it('bills the same model, n, size and quality it dispatches', async () => {
    const context = createFakeContext();
    const onStart = vi.fn().mockResolvedValue(undefined);
    context.onStart = onStart;

    const { toolFn } = imageGenerationTool.implementation(context, {
      model: ImageModels.GPT_IMAGE_2,
      n: 2,
      quality: 'low',
      size: '1024x1024',
    });

    await toolFn({ prompt: 'a red bike', n: 1, quality: 'high', size: '1024x1536' });

    const resolved = { model: ImageModels.GPT_IMAGE_2, n: 1, quality: 'high', size: '1024x1536' };
    expect(onStart).toHaveBeenCalledWith('image_generation', expect.objectContaining(resolved));
    expect(mockOpenAIGenerate).toHaveBeenCalledWith('a red bike', expect.objectContaining(resolved));
  });

  // onFinish is where both credit rails bill, so it carries the same resolved cost input as
  // onStart plus what was delivered.
  it('bills a delivered image from onFinish with the dispatched cost input', async () => {
    const context = createFakeContext();
    const onFinish = vi.fn().mockResolvedValue(undefined);
    context.onFinish = onFinish;
    context.onFeatureUsed = vi.fn();

    const { toolFn } = imageGenerationTool.implementation(context, { model: ImageModels.GPT_IMAGE_2 });

    await toolFn({ prompt: 'a red bike', n: 1, quality: 'high', size: '1024x1536' });

    expect(vi.mocked(context.onFeatureUsed).mock.calls).toEqual([['image_generation']]);

    expect(onFinish).toHaveBeenCalledWith('image_generation', {
      model: ImageModels.GPT_IMAGE_2,
      n: 1,
      quality: 'high',
      size: '1024x1536',
      paths: ['generated/stored-key.png'],
    });
  });

  // A rejected key comes back as an "Error: ..." tool result, not a throw, so the only thing
  // keeping it unbilled is that onFinish never fires.
  it('never reaches onFinish when the provider rejects the call', async () => {
    mockOpenAIGenerate.mockRejectedValue(new Error('Invalid API key'));
    const context = createFakeContext();
    const onStart = vi.fn().mockResolvedValue(undefined);
    const onFinish = vi.fn().mockResolvedValue(undefined);
    context.onStart = onStart;
    context.onFinish = onFinish;
    context.onFeatureUsed = vi.fn();

    const { toolFn } = imageGenerationTool.implementation(context, { model: ImageModels.GPT_IMAGE_2 });

    await expect(toolFn({ prompt: 'a red bike' })).resolves.toBe('Error: Invalid API key');
    expect(context.onFeatureUsed).not.toHaveBeenCalled();
    expect(onStart).toHaveBeenCalledTimes(1);
    expect(onFinish).not.toHaveBeenCalled();
  });

  // #2889 taught the OpenAI layer to map standard/hd, but the schema still advertised only
  // those two, so "generate it at low quality" could not be expressed at all.
  //
  // #2899 then removed 'auto': it bills at the ceiling tier because OpenAI picks the effort per
  // request, so the model must not be able to reach for it - omitting the field is the way to
  // defer to the user's saved preference, and that costs whatever that preference costs.
  //
  // Pinned exactly rather than with arrayContaining/not.toContain: a future value added to
  // OPENAI_IMAGE_QUALITIES would reach the model unreviewed under a looser assertion.
  it('exposes exactly the model-selectable GPT-image quality tiers in the tool schema', () => {
    const { toolSchema } = imageGenerationTool.implementation(createFakeContext(), { model: ImageModels.GPT_IMAGE_2 });
    const quality = toolSchema.parameters.properties.quality;
    expect(quality.enum).toEqual(['standard', 'hd', 'low', 'medium', 'high']);
  });

  it('adds xhigh and max only when the configured model is a gpt-image-2.5 model', () => {
    const { toolSchema } = imageGenerationTool.implementation(createFakeContext(), {
      model: ImageModels.GPT_IMAGE_2_5_FLARE,
    });
    expect(toolSchema.parameters.properties.quality.enum).toEqual([
      'standard',
      'hd',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ]);
  });

  // #2936: the schema advertised five sizes but the calculator prices three, so four of them
  // rendered at the asked-for size and billed at the 1024x1024 row. Offer only priceable sizes.
  it('offers only sizes the cost calculator can price in the tool schema', () => {
    const { toolSchema } = imageGenerationTool.implementation(createFakeContext(), { model: ImageModels.GPT_IMAGE_2 });

    expect(toolSchema.parameters.properties.size.enum).toEqual([...PRICEABLE_IMAGE_SIZES]);
  });

  // The enum is advisory to the model, so the resolver has to hold the line too.
  it('ignores an off-enum model size and bills what it dispatches', async () => {
    const context = createFakeContext();
    const onStart = vi.fn().mockResolvedValue(undefined);
    context.onStart = onStart;

    const { toolFn } = imageGenerationTool.implementation(context, {
      model: ImageModels.GPT_IMAGE_2,
      quality: 'high',
      size: '1536x1024',
    });

    await toolFn({ prompt: 'a red bike', size: '1792x1024' });

    expect(onStart).toHaveBeenCalledWith('image_generation', expect.objectContaining({ size: '1536x1024' }));
    expect(mockOpenAIGenerate).toHaveBeenCalledWith('a red bike', expect.objectContaining({ size: '1536x1024' }));
  });
});

describe('image_generation Gemini branch parameter passthrough', () => {
  // The tool passes safety_tolerance/prompt_upsampling/seed/output_format straight through to
  // GeminiImageService.generate() - buildGenerationConfig() is the single place that refuses to
  // forward prompt_upsampling/seed to Google's API (see GeminiImageService's own test suite),
  // since Google rejects the mere PRESENCE of those two fields. This just confirms the tool isn't
  // dropping anything before it gets there.
  beforeEach(() => {
    mockGeminiGenerate.mockReset();
    mockGeminiGenerate.mockResolvedValue([]);
  });

  it('forwards prompt_upsampling, seed, safety_tolerance, and output_format to GeminiImageService.generate', async () => {
    const context = createFakeContext();

    const { toolFn } = imageGenerationTool.implementation(context, {
      model: ImageModels.GEMINI_2_5_FLASH_IMAGE,
      prompt_upsampling: true,
      seed: 42,
      safety_tolerance: 1,
      output_format: 'jpeg',
    });

    await toolFn({ prompt: 'a red bike' });

    expect(mockGeminiGenerate).toHaveBeenCalledWith(
      'a red bike',
      expect.objectContaining({
        prompt_upsampling: true,
        seed: 42,
        safety_tolerance: 1,
        output_format: 'jpeg',
      })
    );
  });
});

describe('image_generation BFL branch dimensions', () => {
  // Flux Pro sizes its request from width/height, so the configured `size` preset has to reach it
  // as dimensions or every Pro generation lands on BFLImageService's own 1024x768 default.
  beforeEach(() => {
    mockBflGenerate.mockReset();
    mockBflGenerate.mockResolvedValue([]);
  });

  it('derives width/height from the configured size preset', async () => {
    const { toolFn } = imageGenerationTool.implementation(createFakeContext(), {
      model: ImageModels.FLUX_PRO_1_1,
      size: '1440x810',
    });

    await toolFn({ prompt: 'a red bike' });

    // 810 is off BFL's 32px grid, so it reaches BFL rounded to 800.
    expect(mockBflGenerate).toHaveBeenCalledWith('a red bike', expect.objectContaining({ width: 1440, height: 800 }));
  });

  it('derives width/height from the tool call size when imageConfig has none', async () => {
    // resolveImageArgs only honors a model-supplied size when it is one of the
    // cost calculator's priceable sizes (see its docstring) - '1024x1024' is the
    // only one of those that also survives BFL_DIMENSION_BOUNDS unchanged.
    const { toolFn } = imageGenerationTool.implementation(createFakeContext(), {
      model: ImageModels.FLUX_PRO_1_1,
    });

    await toolFn({ prompt: 'a red bike', size: '1024x1024' });

    expect(mockBflGenerate).toHaveBeenCalledWith('a red bike', expect.objectContaining({ width: 1024, height: 1024 }));
  });

  it('lets explicitly configured width/height win over the size preset', async () => {
    const { toolFn } = imageGenerationTool.implementation(createFakeContext(), {
      model: ImageModels.FLUX_PRO_1_1,
      size: '1440x810',
      width: 800,
      height: 640,
    });

    await toolFn({ prompt: 'a red bike' });

    expect(mockBflGenerate).toHaveBeenCalledWith('a red bike', expect.objectContaining({ width: 800, height: 640 }));
  });

  it('discards a preset BFL would reject rather than forwarding it', async () => {
    // A size chosen for GPT Image 2 survives a switch to Flux Pro; 3840x2160 is over BFL's 1440
    // cap, so sending it on would turn a wrong-size image into a failed generation.
    const { toolFn } = imageGenerationTool.implementation(createFakeContext(), {
      model: ImageModels.FLUX_PRO_1_1,
      size: '3840x2160',
    });

    await toolFn({ prompt: 'a red bike' });

    expect(mockBflGenerate).toHaveBeenCalledWith(
      'a red bike',
      expect.objectContaining({ width: undefined, height: undefined })
    );
  });

  it('leaves dimensions undefined when no size or width/height is configured', async () => {
    const { toolFn } = imageGenerationTool.implementation(createFakeContext(), {
      model: ImageModels.FLUX_PRO_1_1,
    });

    await toolFn({ prompt: 'a red bike' });

    expect(mockBflGenerate).toHaveBeenCalledWith(
      'a red bike',
      expect.objectContaining({ width: undefined, height: undefined })
    );
  });
});

describe('image_generation OpenAI model selection for transparent backgrounds', () => {
  beforeEach(() => {
    mockOpenAIGenerate.mockReset();
    mockOpenAIGenerate.mockResolvedValue([]);
  });

  it.each([
    ['a default gpt-image-2 selection', {}],
    ['an explicitly-selected gpt-image-2', { model: ImageModels.GPT_IMAGE_2 }],
  ])('refuses transparency on %s instead of stepping down', async (_label, selection) => {
    const context = createFakeContext();

    const { toolFn } = imageGenerationTool.implementation(context, selection);

    const result = await toolFn({ prompt: 'an inventory icon', background: 'transparent' });

    expect(result).toContain('cannot render a transparent background');
    expect(mockOpenAIGenerate).not.toHaveBeenCalled();
  });

  it('keeps a transparent background on a capable model', async () => {
    const context = createFakeContext();

    const { toolFn } = imageGenerationTool.implementation(context, { model: ImageModels.GPT_IMAGE_1_5 });

    await toolFn({ prompt: 'an inventory icon', background: 'transparent' });

    expect(mockOpenAIGenerate).toHaveBeenCalledWith(
      'an inventory icon',
      expect.objectContaining({ model: ImageModels.GPT_IMAGE_1_5, background: 'transparent' })
    );
  });

  it('keeps the gpt-image-2 default when no transparency is requested', async () => {
    const context = createFakeContext();

    const { toolFn } = imageGenerationTool.implementation(context, {});

    await toolFn({ prompt: 'an inventory icon' });

    expect(mockOpenAIGenerate).toHaveBeenCalledWith(
      'an inventory icon',
      expect.objectContaining({ model: ImageModels.GPT_IMAGE_2 })
    );
  });
});

describe('image_generation OpenAI content-policy refusal logging', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('logs a policy block at warn, not console.error, and still returns the message', async () => {
    mockOpenAIGenerate.mockReset();
    mockOpenAIGenerate.mockRejectedValue(new OpenAIModerationBlockedError('blocked by policy', 'req-1'));
    const warn = vi.spyOn(Logger.globalInstance, 'warn').mockImplementation(() => {});
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    const { toolFn } = imageGenerationTool.implementation(createFakeContext(), {});
    const result = await toolFn({ prompt: 'a red bike' });

    expect(result).toBe('Error: blocked by policy');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('OpenAI image'), {
      kind: 'moderation_blocked',
      provider: 'openai',
      requestId: 'req-1',
    });
    expect(consoleError).not.toHaveBeenCalled();
  });
});

describe('image_generation expected provider failures become the tool result, logged at warn', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    [
      'xAI',
      ImageModels.GROK_IMAGINE_IMAGE_QUALITY,
      mockXaiGenerate,
      new OpenAIModerationBlockedError('rejected', 'r1', 'xai'),
    ],
    ['BFL', ImageModels.FLUX_PRO, mockBflGenerate, new OpenAIModerationBlockedError('flagged', 'r2', 'bfl')],
    [
      'BFL timeout',
      ImageModels.FLUX_PRO,
      mockBflGenerate,
      new ImageProviderUnavailableError('try later', { provider: 'bfl', reason: 'polling_timeout' }),
    ],
    [
      'Gemini',
      ImageModels.GEMINI_2_5_FLASH_IMAGE,
      mockGeminiGenerate,
      new OpenAIModerationBlockedError('blocked', 'r3', 'gemini'),
    ],
  ])('%s', async (_label, model, generate, failure) => {
    generate.mockReset();
    generate.mockRejectedValue(failure);
    const warn = vi.spyOn(Logger.globalInstance, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(Logger.globalInstance, 'error').mockImplementation(() => {});

    const { toolFn } = imageGenerationTool.implementation(createFakeContext(), { model });
    const result = await toolFn({ prompt: 'a red bike' });

    expect(result).toBe(`Error: ${failure.message}`);
    expect(warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ kind: failure.kind }));
    expect(error).not.toHaveBeenCalled();
  });

  it('still throws a genuine xAI failure', async () => {
    mockXaiGenerate.mockReset();
    mockXaiGenerate.mockRejectedValue(new Error('upstream exploded'));

    const { toolFn } = imageGenerationTool.implementation(createFakeContext(), {
      model: ImageModels.GROK_IMAGINE_IMAGE_QUALITY,
    });

    await expect(toolFn({ prompt: 'a red bike' })).rejects.toThrow('upstream exploded');
  });
});

describe('imageGeneration model admission', () => {
  it.each([
    ['session', undefined, undefined, false],
    ['apiKey', 'key-1', undefined, true],
    ['internal', undefined, undefined, false],
    ['internal', undefined, true, true],
  ] as const)(
    'refuses before provider execution and admits the selected model for a %s turn (key %s, created via key %s)',
    async (authOrigin, apiKeyId, createdViaApiKey, viaApiKey) => {
      const refusal = new Error('paid plan required');
      const assertAdmission = vi.fn(async (_modelId: string) => {
        throw refusal;
      });
      vi.mocked(createToolModelAdmission).mockResolvedValueOnce({ assert: assertAdmission, admits: async () => false });
      const apiKeyModelAdmission = createdViaApiKey ? { adminRoleWithheld: true } : undefined;
      const context = { ...createFakeContext(), authOrigin, apiKeyId, apiKeyModelAdmission };
      const { toolFn } = imageGenerationTool.implementation(context, {
        model: ImageModels.GPT_IMAGE_2,
        editModel: ImageModels.GPT_IMAGE_2,
      });
      await expect(toolFn({ prompt: 'an image', image: 'data:image/png;base64,AAAA' })).rejects.toBe(refusal);
      expect(createToolModelAdmission).toHaveBeenLastCalledWith(context);
      expect(assertAdmission).toHaveBeenCalledWith(ImageModels.GPT_IMAGE_2, { feature: 'image', viaApiKey });
    }
  );
});
