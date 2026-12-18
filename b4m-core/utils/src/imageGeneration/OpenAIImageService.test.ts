import { describe, it, expect, vi, beforeEach } from 'vitest';
import OpenAI from 'openai';
import { Logger } from '@bike4mind/observability';
import { toProviderEndUserId } from '@bike4mind/llm-adapters';
import { ImageModels, LEGACY_DALL_E_3_MODEL_ID } from '@bike4mind/common';

// The service builds its OpenAI client inside each call, so there is no instance to
// stub - the SDK module is mocked instead. The spies are only dereferenced when a
// method is invoked, which is well after this module has finished initialising.
const imagesEdit = vi.fn();
const imagesGenerate = vi.fn();
const imagesVariation = vi.fn();
vi.mock('openai', () => {
  class MockAPIError extends Error {}
  class MockOpenAI {
    baseURL = process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1';
    images = {
      edit: (...args: unknown[]) => imagesEdit(...args),
      createVariation: (...args: unknown[]) => imagesVariation(...args),
      generate: (...args: unknown[]) => imagesGenerate(...args),
    };
    static APIError = MockAPIError;
  }
  return { default: MockOpenAI };
});

// invokeImageProcessor normally round-trips through a Lambda; these tests only care
// what reaches images.edit, so the buffer passes straight through.
vi.mock('./imageProcessorUtils', () => ({
  invokeImageProcessor: vi.fn(async (buffer: Buffer) => buffer),
  downloadImageAsBuffer: vi.fn(),
}));

import {
  buildInputRejectedError,
  buildModerationBlockedError,
  ImageModerationBlockedError,
  OpenAIImageService,
  resolveGptImageOutputOptions,
} from './OpenAIImageService';
import { downloadImageAsBuffer, invokeImageProcessor } from './imageProcessorUtils';
import { classifyImageProviderError } from '../imageProviders/shared';
import { ImageInputRejectedError } from './imageGenerationErrors';

// The helper only reads `code`, `status`, and `requestID` off the error, so a
// minimal object cast to the APIError instance type is sufficient and avoids
// fragile coupling to the SDK's constructor signature.
type APIErrorLike = InstanceType<typeof OpenAI.APIError>;
function makeApiError(props: Partial<{ status: number; code: string | null; requestID: string }>): APIErrorLike {
  return props as unknown as APIErrorLike;
}

describe('buildModerationBlockedError', () => {
  it('returns a friendly error for an explicit moderation_blocked code (#9251)', () => {
    const result = buildModerationBlockedError(makeApiError({ status: 400, code: 'moderation_blocked' }));

    expect(result).toBeInstanceOf(Error);
    expect(result?.message).toContain("blocked by OpenAI's content policy");
  });

  it("returns a friendly error for DALL-E 3's content_policy_violation code", () => {
    // DALL-E 3 (generation-only) rejects policy violations with a non-empty code
    // that is not `moderation_blocked` - it must still get the friendly message.
    const result = buildModerationBlockedError(makeApiError({ status: 400, code: 'content_policy_violation' }));

    expect(result).toBeInstanceOf(Error);
    expect(result?.message).toContain("blocked by OpenAI's content policy");
  });

  it('guides the user toward alternative models with different content policies', () => {
    const result = buildModerationBlockedError(makeApiError({ status: 400, code: 'moderation_blocked' }));

    expect(result?.message).toContain('Flux Pro');
    expect(result?.message).toMatch(/alternative model/i);
  });

  it('returns a typed error carrying the request ID so callers can classify the block', () => {
    const result = buildModerationBlockedError(
      makeApiError({ status: 400, code: 'moderation_blocked', requestID: 'req_abc123' })
    );

    expect(result).toBeInstanceOf(ImageModerationBlockedError);
    expect(result?.requestId).toBe('req_abc123');
  });

  it('includes the OpenAI request ID when present so users can report false positives', () => {
    const result = buildModerationBlockedError(
      makeApiError({ status: 400, code: 'moderation_blocked', requestID: 'req_abc123' })
    );

    expect(result?.message).toContain('req_abc123');
  });

  it('falls back to "unknown" request ID when none is provided', () => {
    const result = buildModerationBlockedError(makeApiError({ status: 400, code: 'moderation_blocked' }));

    expect(result?.message).toContain('request ID: unknown');
  });

  it('treats a bare 400 with no code as a likely moderation block', () => {
    const result = buildModerationBlockedError(makeApiError({ status: 400 }));

    expect(result).toBeInstanceOf(Error);
    expect(result?.message).toContain("blocked by OpenAI's content policy");
  });

  it('does NOT mislabel a 400 carrying a specific parameter error code as moderation', () => {
    const result = buildModerationBlockedError(makeApiError({ status: 400, code: 'invalid_size' }));

    expect(result).toBeNull();
  });

  it('returns null for non-400 errors (e.g. rate limits, server errors)', () => {
    expect(buildModerationBlockedError(makeApiError({ status: 429, code: 'rate_limit_exceeded' }))).toBeNull();
    expect(buildModerationBlockedError(makeApiError({ status: 500 }))).toBeNull();
  });
});

describe('content-policy block logging (only error level forwards to the Slack alert channel)', () => {
  const PROMPT = 'a private prompt that must stay out of the logs';
  // instanceof OpenAI.APIError must hold against the mocked SDK class.
  const moderationApiError = () =>
    Object.assign(Object.create(OpenAI.APIError.prototype) as APIErrorLike, {
      status: 400,
      code: 'moderation_blocked',
      requestID: 'req_abc123',
      message: '400 Your request was rejected by the safety system.',
    });

  let logger: Logger;
  beforeEach(() => {
    vi.restoreAllMocks();
    imagesGenerate.mockReset();
    imagesEdit.mockReset();
    logger = new Logger();
    vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    vi.spyOn(Logger.globalInstance, 'error').mockImplementation(() => undefined);
  });

  const expectWarnedNotErrored = () => {
    expect(Logger.globalInstance.error).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith('OpenAI image request blocked by content policy:', {
      model: ImageModels.GPT_IMAGE_2,
      status: 400,
      code: 'moderation_blocked',
      type: undefined,
      param: undefined,
      message: '400 Your request was rejected by the safety system.',
      matchedBy: 'code',
      requestId: 'req_abc123',
    });
    expect(JSON.stringify(vi.mocked(logger.warn).mock.calls)).not.toContain(PROMPT);
  };

  it('generate() throws the typed error and logs only at warn', async () => {
    imagesGenerate.mockRejectedValue(moderationApiError());

    await expect(
      new OpenAIImageService('test-key', logger).generate(PROMPT, { model: ImageModels.GPT_IMAGE_2 })
    ).rejects.toBeInstanceOf(ImageModerationBlockedError);
    expectWarnedNotErrored();
  });

  it('edit() throws the typed error and logs only at warn', async () => {
    imagesEdit.mockRejectedValue(moderationApiError());

    await expect(
      new OpenAIImageService('test-key', logger, 'image-processor-lambda').edit(PNG_DATA_URL, PROMPT, {
        model: ImageModels.GPT_IMAGE_2,
      })
    ).rejects.toBeInstanceOf(ImageModerationBlockedError);
    expectWarnedNotErrored();
  });

  it('logs an unspecified 400 with its provider message and matchedBy: unspecified400', async () => {
    imagesGenerate.mockRejectedValue(
      Object.assign(Object.create(OpenAI.APIError.prototype) as APIErrorLike, {
        status: 400,
        requestID: 'req_400',
        message: '400 Bad request',
      })
    );

    await expect(
      new OpenAIImageService('test-key', logger).generate(PROMPT, { model: ImageModels.GPT_IMAGE_2 })
    ).rejects.toBeInstanceOf(ImageModerationBlockedError);
    expect(Logger.globalInstance.error).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      'OpenAI image request blocked by content policy:',
      expect.objectContaining({ matchedBy: 'unspecified400', message: '400 Bad request', requestId: 'req_400' })
    );
  });

  it('logs the same normalised requestId as the thrown error when requestID is absent', async () => {
    imagesGenerate.mockRejectedValue(
      Object.assign(Object.create(OpenAI.APIError.prototype) as APIErrorLike, {
        status: 400,
        code: 'moderation_blocked',
        message: '400 blocked',
      })
    );

    const thrown = await new OpenAIImageService('test-key', logger)
      .generate(PROMPT, { model: ImageModels.GPT_IMAGE_2 })
      .catch((e: unknown) => e);

    expect(thrown).toBeInstanceOf(ImageModerationBlockedError);
    expect((thrown as ImageModerationBlockedError).requestId).toBe('unknown');
    expect(logger.warn).toHaveBeenCalledWith(
      'OpenAI image request blocked by content policy:',
      expect.objectContaining({ requestId: 'unknown' })
    );
  });

  it('still logs a non-moderation API failure at error', async () => {
    imagesGenerate.mockRejectedValue(
      Object.assign(Object.create(OpenAI.APIError.prototype) as APIErrorLike, { status: 500, message: 'boom' })
    );

    await expect(
      new OpenAIImageService('test-key', logger).generate(PROMPT, { model: ImageModels.GPT_IMAGE_2 })
    ).rejects.toBeDefined();
    expect(Logger.globalInstance.error).toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
  });
});

describe('resolveGptImageOutputOptions', () => {
  it('forwards a transparent background so gpt-image returns a real alpha channel', () => {
    const warnings: string[] = [];

    expect(resolveGptImageOutputOptions('transparent', 'png', warnings)).toEqual({
      background: 'transparent',
      output_format: 'png',
    });
    expect(warnings).toEqual([]);
  });

  it('promotes jpeg to png for a transparent request, which OpenAI would otherwise reject', () => {
    const warnings: string[] = [];

    expect(resolveGptImageOutputOptions('transparent', 'jpeg', warnings)).toEqual({
      background: 'transparent',
      output_format: 'png',
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('png');
  });

  it('leaves webp alone - it carries alpha', () => {
    const warnings: string[] = [];

    expect(resolveGptImageOutputOptions('transparent', 'webp', warnings)).toEqual({
      background: 'transparent',
      output_format: 'webp',
    });
    expect(warnings).toEqual([]);
  });

  it('keeps jpeg when the background is not transparent', () => {
    expect(resolveGptImageOutputOptions('opaque', 'jpeg', [])).toEqual({
      background: 'opaque',
      output_format: 'jpeg',
    });
  });

  it('omits unset fields so OpenAI applies its own defaults', () => {
    expect(resolveGptImageOutputOptions(undefined, undefined, [])).toEqual({});
    expect(resolveGptImageOutputOptions(null, null, [])).toEqual({});
  });

  it('drops a transparent background for gpt-image-2, which rejects it outright', () => {
    const warnings: string[] = [];

    expect(resolveGptImageOutputOptions('transparent', 'png', warnings, 'gpt-image-2')).toEqual({
      output_format: 'png',
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('gpt-image-2');
  });

  it.each(['gpt-image-2.5-sunburst', 'gpt-image-2.5-flare-2026-09-08'])(
    'keeps a transparent background for %s, which supports it unlike gpt-image-2',
    model => {
      const warnings: string[] = [];

      expect(resolveGptImageOutputOptions('transparent', 'png', warnings, model)).toEqual({
        background: 'transparent',
        output_format: 'png',
      });
      expect(warnings).toEqual([]);
    }
  );

  it('keeps a transparent background for gpt-image-1.5, which supports it', () => {
    const warnings: string[] = [];

    expect(resolveGptImageOutputOptions('transparent', 'png', warnings, 'gpt-image-1.5')).toEqual({
      background: 'transparent',
      output_format: 'png',
    });
    expect(warnings).toEqual([]);
  });
});

describe('OpenAIImageService.generate rewrapped API errors', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    imagesGenerate.mockReset();
    vi.spyOn(Logger.globalInstance, 'error').mockImplementation(() => undefined);
  });

  it.each([
    [402, true],
    [403, true],
    [429, false],
  ])('keeps the SDK error on cause for a %i so the status survives the rewrap', async (status, terminal) => {
    imagesGenerate.mockRejectedValue(
      Object.assign(Object.create(OpenAI.APIError.prototype) as APIErrorLike, { status, message: 'sdk' })
    );

    const error: unknown = await new OpenAIImageService('test-key', new Logger())
      .generate('a prompt', { model: ImageModels.GPT_IMAGE_2 })
      .catch((e: unknown) => e);

    expect((error as Error).cause).toMatchObject({ status });
    expect(classifyImageProviderError(error)).toMatchObject({
      status: 'failed',
      retryable: !terminal,
    });
  });
});

describe('OpenAIImageService.generate output controls', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    imagesGenerate.mockResolvedValue({ created: 0, output_format: 'png', data: [{ b64_json: 'QUJD' }] });
  });

  const service = () => new OpenAIImageService('test-key', new Logger());

  it('sends OpenAI the hashed end-user id, never the internal user id', async () => {
    await service().generate('an inventory icon', { model: ImageModels.GPT_IMAGE_2, user: 'user-1' });

    expect(imagesGenerate.mock.calls[0][0].user).toBe(toProviderEndUserId('user-1'));
    expect(imagesGenerate.mock.calls[0][0].user).not.toBe('user-1');
  });

  it('sends background and output_format to gpt-image so a cutout PNG is possible', async () => {
    // gpt-image-2 rejects background: 'transparent', so this must use gpt-image-1.
    await service().generate('an inventory icon', {
      model: ImageModels.GPT_IMAGE_1,
      background: 'transparent',
      output_format: 'png',
    });

    expect(imagesGenerate).toHaveBeenCalledTimes(1);
    expect(imagesGenerate.mock.calls[0][0]).toMatchObject({ background: 'transparent', output_format: 'png' });
  });

  it('drops a transparent background for an explicitly-selected gpt-image-2, which would 400', async () => {
    await service().generate('an inventory icon', {
      model: ImageModels.GPT_IMAGE_2,
      background: 'transparent',
      output_format: 'png',
    });

    const sent = imagesGenerate.mock.calls[0][0];
    expect(sent.background).toBeUndefined();
    expect(sent.output_format).toBe('png');
  });

  it('drops both for a legacy (non gpt-image) model, which would reject them', async () => {
    imagesGenerate.mockResolvedValue({ created: 0, data: [{ url: 'https://example.test/i.png' }] });

    await service().generate('an inventory icon', {
      model: ImageModels.DALL_E_2,
      background: 'transparent',
      output_format: 'webp',
    });

    const sent = imagesGenerate.mock.calls[0][0];
    expect(sent.background).toBeUndefined();
    expect(sent.output_format).toBeUndefined();
  });

  it('labels the data URL with the format the response reports, not always png', async () => {
    imagesGenerate.mockResolvedValue({ created: 0, output_format: 'webp', data: [{ b64_json: 'QUJD' }] });

    const [image] = await service().generate('an inventory icon', {
      model: ImageModels.GPT_IMAGE_2,
      output_format: 'webp',
    });

    expect(image).toBe('data:image/webp;base64,QUJD');
  });
});
const PNG_DATA_URL = `data:image/png;base64,${Buffer.from('fake-png').toString('base64')}`;

function makeService() {
  return new OpenAIImageService('test-key', new Logger(), 'image-processor-lambda');
}

type EditOptions = Parameters<OpenAIImageService['edit']>[2];

/** Runs edit() against the mocked SDK and returns the params it sent to images.edit. */
async function editParams(options: EditOptions): Promise<Record<string, unknown>> {
  imagesEdit.mockResolvedValue({ data: [{ b64_json: 'RURJVA==' }] });
  await makeService().edit(PNG_DATA_URL, 'make it blue', options);
  expect(imagesEdit).toHaveBeenCalledTimes(1);
  return imagesEdit.mock.calls[0][0] as Record<string, unknown>;
}

describe('OpenAIImageService.edit', () => {
  beforeEach(() => {
    imagesEdit.mockReset();
  });

  it('forwards a valid preset size for a gpt-image-1 family model', async () => {
    const params = await editParams({ model: ImageModels.GPT_IMAGE_1_5, size: '1536x1024' });

    expect(params.model).toBe(ImageModels.GPT_IMAGE_1_5);
    expect(params.size).toBe('1536x1024');
  });

  it('omits a dall-e-2 size when the edit model is a gpt-image model', async () => {
    const params = await editParams({ model: ImageModels.GPT_IMAGE_1_5, size: '512x512' });

    expect(params).not.toHaveProperty('size');
  });

  it('forwards a gpt-image-2 preset size', async () => {
    const params = await editParams({ model: ImageModels.GPT_IMAGE_2, size: '2048x2048' });

    expect(params.size).toBe('2048x2048');
  });

  it('forwards an arbitrary gpt-image-2 resolution that meets the constraints', async () => {
    // gpt-image-2 accepts any conforming WIDTHxHEIGHT, so validating against the preset
    // list alone dropped custom sizes and silently fell back to OpenAI's default.
    const params = await editParams({ model: ImageModels.GPT_IMAGE_2, size: '1920x1088' });

    expect(params.size).toBe('1920x1088');
  });

  it('omits a gpt-image-2 resolution that violates the constraints', async () => {
    // 1080 is not a multiple of 16, so this common video size is genuinely unsupported.
    const params = await editParams({ model: ImageModels.GPT_IMAGE_2, size: '1920x1080' });

    expect(params).not.toHaveProperty('size');
  });

  it('sends the image as an array and no dall-e-2 only parameters for gpt-image models', async () => {
    const params = await editParams({ model: ImageModels.GPT_IMAGE_2, size: '1024x1024' });

    expect(Array.isArray(params.image)).toBe(true);
    expect(params).not.toHaveProperty('n');
    expect(params).not.toHaveProperty('response_format');
    expect(params).not.toHaveProperty('user');
  });

  it('forwards the mask when one is supplied to a gpt-image model', async () => {
    const params = await editParams({ model: ImageModels.GPT_IMAGE_2, mask: PNG_DATA_URL });

    expect(params.mask).toBeInstanceOf(File);
  });

  it('omits the mask key entirely when none is supplied to a gpt-image model', async () => {
    const params = await editParams({ model: ImageModels.GPT_IMAGE_2 });

    expect(params).not.toHaveProperty('mask');
  });

  it('forwards quality to a gpt-image model, which callers have already billed for', async () => {
    // ImageEdit.ts and the chat edit_image tool both price the requested tier before
    // calling here, so dropping it charges for a tier OpenAI was never asked to render.
    const params = await editParams({ model: ImageModels.GPT_IMAGE_2, quality: 'high' });

    expect(params.quality).toBe('high');
  });

  it.each([
    ['standard', 'medium'],
    ['hd', 'high'],
  ])("maps the legacy '%s' tier to '%s' on the edit endpoint", async (requested, expected) => {
    const params = await editParams({ model: ImageModels.GPT_IMAGE_2, quality: requested as 'standard' | 'hd' });

    expect(params.quality).toBe(expected);
  });

  it('omits quality entirely when none is requested', async () => {
    const params = await editParams({ model: ImageModels.GPT_IMAGE_2 });

    expect(params).not.toHaveProperty('quality');
  });

  it('drops a transparent background for gpt-image-2 on the edit endpoint, which would 400', async () => {
    const params = await editParams({ model: ImageModels.GPT_IMAGE_2, background: 'transparent' });

    expect(params).not.toHaveProperty('background');
  });

  it('keeps a transparent background for gpt-image-1.5 on the edit endpoint', async () => {
    const params = await editParams({ model: ImageModels.GPT_IMAGE_1_5, background: 'transparent' });

    expect(params.background).toBe('transparent');
  });

  it('leaves the dall-e-2 request shape unchanged apart from the pinned image count', async () => {
    const params = await editParams({
      model: ImageModels.DALL_E_2,
      size: '512x512',
      mask: PNG_DATA_URL,
      n: 2,
      response_format: 'url',
      user: 'user-1',
    });

    expect(params.model).toBe(ImageModels.DALL_E_2);
    expect(params.image).toBeInstanceOf(File);
    expect(Array.isArray(params.image)).toBe(false);
    expect(params.mask).toBeInstanceOf(File);
    // Pinned rather than forwarded: only data[0] is returned, so a higher count would render
    // images we pay OpenAI for and then discard. dall-e-2 is the only edit branch the SDK would
    // have honored `n` on, and no dispatcher can reach it today (supportsImageEdit excludes it).
    expect(params.n).toBe(1);
    expect(params.size).toBe('512x512');
    expect(params.response_format).toBe('url');
    expect(params.user).toBe(toProviderEndUserId('user-1'));
  });

  it.each(['1792x1024', '1024x1792'])(
    'omits the dall-e-3 size %s on the dall-e-2 edit arm, which OpenAI would reject',
    async size => {
      // The size gate used to be computed and then ignored on this arm, so a size dall-e-2
      // does not accept reached OpenAI and 400-ed the whole edit. Dropping it lets OpenAI
      // apply its own default instead, which is what the gpt-image arm has always done.
      const params = await editParams({ model: ImageModels.DALL_E_2, size });

      expect(params).not.toHaveProperty('size');
    }
  );

  it.each(['256x256', '512x512', '1024x1024'])('forwards the dall-e-2 size %s, which its tier accepts', async size => {
    const params = await editParams({ model: ImageModels.DALL_E_2, size });

    expect(params.size).toBe(size);
  });
});

describe('OpenAIImageService.generate gpt-image-2 sizing', () => {
  beforeEach(() => {
    imagesGenerate.mockReset();
  });

  /** Runs generate() against the mocked SDK and returns the params it sent. */
  async function generateParams(options: Record<string, unknown>): Promise<Record<string, unknown>> {
    imagesGenerate.mockResolvedValue({ data: [{ b64_json: 'R0VO' }] });
    await makeService().generate('a bicycle', options);
    return imagesGenerate.mock.calls[0][0] as Record<string, unknown>;
  }

  it('keeps a custom resolution that meets the constraints', async () => {
    const params = await generateParams({ model: ImageModels.GPT_IMAGE_2, size: '1920x1088' });

    expect(params.size).toBe('1920x1088');
  });

  it('falls back to 1024x1024 for a resolution that violates a constraint', async () => {
    const params = await generateParams({ model: ImageModels.GPT_IMAGE_2, size: '1920x1080' });

    expect(params.size).toBe('1024x1024');
  });

  it('leaves a size it cannot parse untouched', async () => {
    const params = await generateParams({ model: ImageModels.GPT_IMAGE_2, size: 'wide' });

    expect(params.size).toBe('wide');
  });

  it("defaults to 'auto' when no size is supplied", async () => {
    const params = await generateParams({ model: ImageModels.GPT_IMAGE_2 });

    expect(params.size).toBe('auto');
  });
});

describe('OpenAIImageService.generate legacy dall-e sizing', () => {
  beforeEach(() => {
    imagesGenerate.mockReset();
  });

  /** Runs generate() against the mocked SDK and returns the params it sent. */
  async function generateParams(options: Record<string, unknown>): Promise<Record<string, unknown>> {
    imagesGenerate.mockResolvedValue({ data: [{ url: 'https://example.test/i.png' }] });
    await makeService().generate('a bicycle', options);
    return imagesGenerate.mock.calls[0][0] as Record<string, unknown>;
  }

  it.each(['256x256', '512x512', '1024x1024'])('keeps the dall-e-2 size %s', async size => {
    const params = await generateParams({ model: ImageModels.DALL_E_2, size });

    expect(params.size).toBe(size);
  });

  it.each(['1792x1024', '1024x1792'])(
    'coerces the dall-e-3 size %s to the dall-e-2 default rather than sending it',
    async size => {
      // The legacy branch measured every dall-e model against the union of both tiers, so
      // these survived and 400-ed at OpenAI. Each tier is now measured against its own list.
      const params = await generateParams({ model: ImageModels.DALL_E_2, size });

      expect(params.size).toBe('1024x1024');
    }
  );

  // OpenAIImageGenerationInput remaps 'dall-e-3' to gpt-image-2, so this is a caller that skips that schema.
  it.each(['256x256', '512x512'])(
    'coerces the dall-e-2 size %s to the dall-e-3 default for the legacy dall-e-3 model ID',
    async size => {
      const params = await generateParams({ model: LEGACY_DALL_E_3_MODEL_ID, size });

      expect(params.model).toBe('dall-e-3');
      expect(params.size).toBe('1024x1024');
    }
  );

  it.each(['1024x1024', '1792x1024', '1024x1792'])(
    'keeps the dall-e-3 size %s for the legacy dall-e-3 model ID',
    async size => {
      const params = await generateParams({ model: LEGACY_DALL_E_3_MODEL_ID, size });

      expect(params.size).toBe(size);
    }
  );

  const legacyModels = [
    ['dall-e-2', ImageModels.DALL_E_2],
    ['the legacy dall-e-3 model ID', LEGACY_DALL_E_3_MODEL_ID],
  ];

  it.each(legacyModels)('sends no size for %s when none is supplied', async (_label, model) => {
    const params = await generateParams({ model });

    expect(params.size).toBeUndefined();
  });

  it.each(legacyModels)('coerces a size it cannot parse to 1024x1024 for %s', async (_label, model) => {
    const params = await generateParams({ model, size: 'wide' });

    expect(params.size).toBe('1024x1024');
  });
});

describe('OpenAIImageService.generate gpt-image quality forwarding (#2742)', () => {
  beforeEach(() => {
    imagesGenerate.mockReset();
    imagesEdit.mockReset();
    vi.mocked(downloadImageAsBuffer).mockReset();
  });

  /** Runs generate() against the mocked SDK and returns the params it sent. */
  async function generateParams(options: Record<string, unknown>): Promise<Record<string, unknown>> {
    imagesGenerate.mockResolvedValue({ data: [{ b64_json: 'R0VO' }] });
    await makeService().generate('a bicycle', options);
    return imagesGenerate.mock.calls[0][0] as Record<string, unknown>;
  }

  it.each(['low', 'medium', 'high', 'auto'] as const)(
    "forwards a '%s' quality value to the OpenAI generate call instead of stripping it",
    async quality => {
      // ImageGeneration.ts's validateUserCredits bills this exact tier before reaching
      // here - if it's stripped, the user pays for a quality they never receive.
      const params = await generateParams({ model: ImageModels.GPT_IMAGE_1_5, quality });

      expect(params.quality).toBe(quality);
    }
  );

  it('drops an out-of-enum quality value rather than sending an invalid enum to OpenAI', async () => {
    const params = await generateParams({ model: ImageModels.GPT_IMAGE_1_5, quality: 'ultra' });

    expect(params).not.toHaveProperty('quality');
  });

  it.each([
    ['standard', 'medium'],
    ['hd', 'high'],
  ])("maps the legacy '%s' tier to '%s' rather than dropping it", async (requested, expected) => {
    // The cost calculator bills 'standard'/'hd' as medium/high, so mapping (not dropping)
    // is what keeps the charge and the render on the same tier.
    const params = await generateParams({ model: ImageModels.GPT_IMAGE_1_5, quality: requested });

    expect(params.quality).toBe(expected);
  });

  it.each([
    [ImageModels.GPT_IMAGE_2_5_SUNBURST, 'xhigh', 'xhigh'],
    [ImageModels.GPT_IMAGE_2_5_FLARE, 'max', 'max'],
    [ImageModels.GPT_IMAGE_2, 'xhigh', 'high'],
    [ImageModels.GPT_IMAGE_1_5, 'max', 'high'],
  ])("sends %s a requested '%s' as '%s'", async (model, requested, expected) => {
    // Must match OpenAIImageCostCalculator, which bills the same clamped tier.
    const params = await generateParams({ model, quality: requested });

    expect(params.quality).toBe(expected);
  });

  /** Runs the image-to-image branch of generate() and returns the params sent to images.edit. */
  async function imageToImageParams(options: Record<string, unknown>): Promise<Record<string, unknown>> {
    vi.mocked(downloadImageAsBuffer).mockResolvedValue(Buffer.from('fake-source-image'));
    imagesEdit.mockResolvedValue({ data: [{ b64_json: 'RURJVA==' }] });
    await makeService().generate('a bicycle', { imagePrompt: 'https://example.com/source.png', ...options });
    expect(imagesEdit).toHaveBeenCalledTimes(1);
    return imagesEdit.mock.calls[0][0] as Record<string, unknown>;
  }

  it('forwards quality on the image-to-image (edit-endpoint) branch too', async () => {
    // generate() routes imagePrompt requests through images.edit for GPT-Image models;
    // validateUserCredits bills the same mapped tier for this branch, so it must not
    // silently drop quality the way the text-to-image branch used to.
    const params = await imageToImageParams({ model: ImageModels.GPT_IMAGE_1_5, quality: 'high' });

    expect(params.quality).toBe('high');
  });

  it('forwards n on the image-to-image branch, since credits are charged per image', async () => {
    // validateUserCredits charges usdCost * n up front; requesting 3 and sending none
    // bills for three images and returns one.
    const params = await imageToImageParams({ model: ImageModels.GPT_IMAGE_1_5, n: 3 });

    expect(params.n).toBe(3);
  });

  it('forwards the normalized size on the image-to-image branch', async () => {
    const params = await imageToImageParams({ model: ImageModels.GPT_IMAGE_1_5, size: '1536x1024' });

    expect(params.size).toBe('1536x1024');
  });

  it("maps the legacy 'hd' tier to 'high' on the image-to-image branch too", async () => {
    const params = await imageToImageParams({ model: ImageModels.GPT_IMAGE_1_5, quality: 'hd' });

    expect(params.quality).toBe('high');
  });

  it('drops an out-of-enum quality value on the image-to-image branch rather than sending it', async () => {
    const params = await imageToImageParams({ model: ImageModels.GPT_IMAGE_1_5, quality: 'ultra' });

    expect(params).not.toHaveProperty('quality');
  });

  it('forwards background and output_format on the image-to-image branch too', async () => {
    const params = await imageToImageParams({
      model: ImageModels.GPT_IMAGE_1_5,
      background: 'transparent',
      output_format: 'png',
    });

    expect(params.background).toBe('transparent');
    expect(params.output_format).toBe('png');
  });

  it('logs a warning when a quality value is dropped, so the drop is observable', async () => {
    const debugSpy = vi.spyOn(Logger.globalInstance, 'debug');

    await generateParams({ model: ImageModels.GPT_IMAGE_1_5, quality: 'ultra' });

    expect(debugSpy).toHaveBeenCalledWith(
      expect.stringContaining('parameter adjustments'),
      expect.arrayContaining([expect.stringContaining("Quality parameter ('ultra')")])
    );
    debugSpy.mockRestore();
  });

  it('returns every generated image, not just the first, when OpenAI returns more than one', async () => {
    imagesEdit.mockResolvedValue({
      data: [{ b64_json: 'aW1hZ2Ux' }, { b64_json: 'aW1hZ2Uy' }, { b64_json: 'aW1hZ2Uz' }],
    });
    vi.mocked(downloadImageAsBuffer).mockResolvedValue(Buffer.from('fake-source-image'));

    const images = await makeService().generate('a bicycle', {
      model: ImageModels.GPT_IMAGE_1_5,
      imagePrompt: 'https://example.com/source.png',
      n: 3,
    });

    expect(images).toHaveLength(3);
  });
});

describe('OpenAIImageService reference images (#2744)', () => {
  const REF_A = `data:image/png;base64,${Buffer.from('anchor-a').toString('base64')}`;
  const REF_B = `data:image/png;base64,${Buffer.from('anchor-b').toString('base64')}`;

  beforeEach(() => {
    vi.clearAllMocks();
    imagesEdit.mockResolvedValue({ created: 0, output_format: 'png', data: [{ b64_json: 'RURJVA==' }] });
    // Every source routed through toImageFile lands here. Decoding data URLs the way the
    // real helper does is what lets the ordering assertion below tell the anchors apart.
    vi.mocked(downloadImageAsBuffer).mockImplementation(async (source: string) =>
      source.startsWith('data:image/') ? Buffer.from(source.split(',')[1], 'base64') : Buffer.from('primary')
    );
  });

  it('appends anchors after the edit source so a mask still binds to the source', async () => {
    const params = await editParams({
      model: ImageModels.GPT_IMAGE_2,
      mask: PNG_DATA_URL,
      referenceImages: [REF_A, REF_B],
    });

    const images = params.image as File[];
    expect(images).toHaveLength(3);
    // OpenAI applies the mask to element 0; the edit source has to be that element.
    expect(images[0].name).toBe('image.png');
    expect(images.slice(1).map(file => file.name)).toEqual(['reference-1.png', 'reference-2.png']);
    expect(params.mask).toBeInstanceOf(File);
  });

  it('preserves the caller-supplied anchor order', async () => {
    const params = await editParams({
      model: ImageModels.GPT_IMAGE_2,
      referenceImages: [REF_A, REF_B],
    });

    const bytes = await Promise.all((params.image as File[]).slice(1).map(file => file.text()));
    expect(bytes).toEqual(['anchor-a', 'anchor-b']);
  });

  it('drops anchors for dall-e-2, whose edit endpoint takes a single image', async () => {
    const params = await editParams({
      model: ImageModels.DALL_E_2,
      referenceImages: [REF_A, REF_B],
    });

    expect(params.image).toBeInstanceOf(File);
    expect(Array.isArray(params.image)).toBe(false);
  });

  it('sends no anchor key when none are supplied', async () => {
    const params = await editParams({ model: ImageModels.GPT_IMAGE_2 });

    expect(params.image).toHaveLength(1);
  });

  it('forwards anchors through the image-to-image generate path', async () => {
    await new OpenAIImageService('test-key', new Logger(), 'image-processor-lambda').generate('an inventory icon', {
      model: ImageModels.GPT_IMAGE_2,
      imagePrompt: 'https://example.test/primary.png',
      referenceImages: [REF_A, REF_B],
    });

    expect(imagesEdit).toHaveBeenCalledTimes(1);
    const images = imagesEdit.mock.calls[0][0].image as File[];
    expect(images).toHaveLength(3);
    expect(images[0].name).toBe('image.png');
  });

  it('never leaks referenceImages into the text-to-image params the SDK validates', async () => {
    imagesGenerate.mockResolvedValue({ created: 0, output_format: 'png', data: [{ b64_json: 'QUJD' }] });

    await new OpenAIImageService('test-key', new Logger(), 'image-processor-lambda').generate('an inventory icon', {
      model: ImageModels.GPT_IMAGE_2,
      referenceImages: [REF_A],
    });

    // No primary image means the text-to-image endpoint, which would 400 on an unknown key.
    expect(imagesGenerate).toHaveBeenCalledTimes(1);
    expect(imagesGenerate.mock.calls[0][0]).not.toHaveProperty('referenceImages');
  });
});

describe('OpenAIImageService source images over the ImageProcessor payload cap', () => {
  // Well past the ~4.4MB the synchronous ImageProcessor payload can carry, so any route
  // through it would have thrown "Image too large" in production.
  const LARGE_IMAGE_BYTES = 10 * 1024 * 1024;
  const PNG_HEADER = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  const JPEG_HEADER = [0xff, 0xd8, 0xff, 0xe0];

  function largeImage(header: number[]): Buffer {
    const buffer = Buffer.alloc(LARGE_IMAGE_BYTES);
    Buffer.from(header).copy(buffer);
    return buffer;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    imagesEdit.mockResolvedValue({ data: [{ b64_json: 'RURJVA==' }] });
  });

  async function generateEditImages(source: Buffer, model: string): Promise<File[]> {
    vi.mocked(downloadImageAsBuffer).mockResolvedValue(source);
    await makeService().generate('make it blue', { model, imagePrompt: 'https://example.com/previous-render.png' });
    expect(imagesEdit).toHaveBeenCalledTimes(1);
    return (imagesEdit.mock.calls[0][0] as { image: File[] }).image;
  }

  it('sends a >4.4MB PNG to a gpt-image edit as-is, without the ImageProcessor', async () => {
    const [imageFile] = await generateEditImages(largeImage(PNG_HEADER), ImageModels.GPT_IMAGE_2_5_SUNBURST);

    expect(invokeImageProcessor).not.toHaveBeenCalled();
    expect(imageFile.size).toBe(LARGE_IMAGE_BYTES);
    expect(imageFile.type).toBe('image/png');
    expect(imageFile.name).toBe('image.png');
  });

  it('keeps a JPEG source as JPEG rather than relabelling it PNG', async () => {
    const [imageFile] = await generateEditImages(largeImage(JPEG_HEADER), ImageModels.GPT_IMAGE_2);

    expect(invokeImageProcessor).not.toHaveBeenCalled();
    expect(imageFile.type).toBe('image/jpeg');
    expect(imageFile.name).toBe('image.jpg');
  });

  it('still converts a format gpt-image does not accept through the ImageProcessor', async () => {
    const [imageFile] = await generateEditImages(Buffer.from('GIF89a-not-accepted'), ImageModels.GPT_IMAGE_2);

    expect(invokeImageProcessor).toHaveBeenCalledTimes(1);
    expect(imageFile.type).toBe('image/png');
  });

  it('sends a >4.4MB source to edit() as-is for a gpt-image model', async () => {
    const dataUrl = `data:image/png;base64,${largeImage(PNG_HEADER).toString('base64')}`;
    await makeService().edit(dataUrl, 'make it blue', { model: ImageModels.GPT_IMAGE_2 });

    const [imageFile] = (imagesEdit.mock.calls[0][0] as { image: File[] }).image;
    expect(invokeImageProcessor).not.toHaveBeenCalled();
    expect(imageFile.size).toBe(LARGE_IMAGE_BYTES);
  });

  it('passes >4.4MB reference images through for a gpt-image model', async () => {
    vi.mocked(downloadImageAsBuffer).mockResolvedValue(largeImage(PNG_HEADER));
    await makeService().generate('make it blue', {
      model: ImageModels.GPT_IMAGE_2,
      imagePrompt: 'https://example.com/previous-render.png',
      referenceImages: ['https://example.com/anchor.png'],
    });

    const images = (imagesEdit.mock.calls[0][0] as { image: File[] }).image;
    expect(invokeImageProcessor).not.toHaveBeenCalled();
    expect(images.map(file => file.size)).toEqual([LARGE_IMAGE_BYTES, LARGE_IMAGE_BYTES]);
    expect(images[1].name).toBe('reference-1.png');
  });

  it('passes the source through when edit() falls back from an unsupported model to gpt-image-2', async () => {
    const dataUrl = `data:image/png;base64,${largeImage(PNG_HEADER).toString('base64')}`;
    await makeService().edit(dataUrl, 'make it blue', { model: 'dall-e-3' });

    expect(imagesEdit.mock.calls[0][0]).toMatchObject({ model: ImageModels.GPT_IMAGE_2 });
    expect(invokeImageProcessor).not.toHaveBeenCalled();
  });

  it('converts a JPEG source to PNG when a mask is supplied, since OpenAI wants both in one format', async () => {
    const dataUrl = `data:image/jpeg;base64,${largeImage(JPEG_HEADER).toString('base64')}`;
    await makeService().edit(dataUrl, 'make it blue', { model: ImageModels.GPT_IMAGE_2, mask: PNG_DATA_URL });

    const [imageFile] = (imagesEdit.mock.calls[0][0] as { image: File[] }).image;
    expect(imageFile.type).toBe('image/png');
    // Once for the source, once for the mask.
    expect(invokeImageProcessor).toHaveBeenCalledTimes(2);
  });

  it('logs the failure as flat string fields so the Slack alert does not print [object Object]', async () => {
    const errorSpy = vi.spyOn(Logger.globalInstance, 'error').mockImplementation(() => undefined);
    vi.mocked(downloadImageAsBuffer).mockRejectedValue(new Error('Image too large (10.37MB).'));

    await expect(
      makeService().generate('make it blue', {
        model: ImageModels.GPT_IMAGE_2,
        imagePrompt: 'https://example.com/a.png',
      })
    ).rejects.toThrow('Image too large');

    const [, metadata] = errorSpy.mock.calls[0] as [string, Record<string, unknown>];
    expect(Object.values(metadata).every(value => typeof value !== 'object')).toBe(true);
    expect(metadata).toMatchObject({ errorName: 'Error', errorMessage: 'Image too large (10.37MB).' });
  });

  it('logs the OpenAI request id on an API error', async () => {
    const errorSpy = vi.spyOn(Logger.globalInstance, 'error').mockImplementation(() => undefined);
    imagesGenerate.mockRejectedValue(
      Object.assign(Object.create(OpenAI.APIError.prototype) as APIErrorLike, {
        status: 500,
        requestID: 'req_500',
        message: '500 Server error',
      })
    );

    await expect(makeService().generate('make it blue', { model: ImageModels.GPT_IMAGE_2 })).rejects.toThrow();

    const [, metadata] = errorSpy.mock.calls[0] as [string, Record<string, unknown>];
    expect(metadata).toMatchObject({ requestId: 'req_500' });
  });

  it('passes a PNG source through when a mask is supplied, sending only the mask to the ImageProcessor', async () => {
    const dataUrl = `data:image/png;base64,${largeImage(PNG_HEADER).toString('base64')}`;
    await makeService().edit(dataUrl, 'make it blue', { model: ImageModels.GPT_IMAGE_2, mask: PNG_DATA_URL });

    const [imageFile] = (imagesEdit.mock.calls[0][0] as { image: File[] }).image;
    expect(invokeImageProcessor).toHaveBeenCalledTimes(1);
    expect(imageFile.name).toBe('image.png');
    expect(imageFile.size).toBe(LARGE_IMAGE_BYTES);
  });

  it('passes a WebP data URL through edit() as image/webp', async () => {
    const webp = Buffer.alloc(64);
    webp.write('RIFF', 0, 'ascii');
    webp.write('WEBP', 8, 'ascii');
    await makeService().edit(`data:image/webp;base64,${webp.toString('base64')}`, 'make it blue', {
      model: ImageModels.GPT_IMAGE_2,
    });

    const [imageFile] = (imagesEdit.mock.calls[0][0] as { image: File[] }).image;
    expect(invokeImageProcessor).not.toHaveBeenCalled();
    expect(imageFile.type).toBe('image/webp');
    expect(imageFile.name).toBe('image.webp');
  });

  it('passes edit() reference images through for a gpt-image model', async () => {
    vi.mocked(downloadImageAsBuffer).mockResolvedValue(largeImage(PNG_HEADER));
    const dataUrl = `data:image/png;base64,${largeImage(PNG_HEADER).toString('base64')}`;
    await makeService().edit(dataUrl, 'make it blue', {
      model: ImageModels.GPT_IMAGE_2,
      referenceImages: ['https://example.com/anchor.png'],
    });

    const images = (imagesEdit.mock.calls[0][0] as { image: File[] }).image;
    expect(invokeImageProcessor).not.toHaveBeenCalled();
    expect(images[1].name).toBe('reference-1.png');
    expect(images[1].size).toBe(LARGE_IMAGE_BYTES);
  });

  describe('without an ImageProcessor Lambda name', () => {
    const makeBareService = () => new OpenAIImageService('test-key', new Logger());

    it('still edits a gpt-image PNG source, which needs no processor', async () => {
      const dataUrl = `data:image/png;base64,${largeImage(PNG_HEADER).toString('base64')}`;
      await expect(
        makeBareService().edit(dataUrl, 'make it blue', { model: ImageModels.GPT_IMAGE_2 })
      ).resolves.toBeDefined();
      expect(invokeImageProcessor).not.toHaveBeenCalled();
    });

    it('rejects a source that does need the processor', async () => {
      const dataUrl = `data:image/gif;base64,${Buffer.from('GIF89a-not-accepted').toString('base64')}`;
      await expect(makeBareService().edit(dataUrl, 'make it blue', { model: ImageModels.GPT_IMAGE_2 })).rejects.toThrow(
        /ImageProcessor Lambda name is required/
      );
    });
  });

  it('passes a source of exactly 50MiB through and routes anything larger to the ImageProcessor', async () => {
    const cap = 50 * 1024 * 1024;
    const png = (size: number) => {
      const buffer = Buffer.alloc(size);
      Buffer.from(PNG_HEADER).copy(buffer);
      return `data:image/png;base64,${buffer.toString('base64')}`;
    };

    // Assert on call counts, not the mock itself: a failing matcher would otherwise try to
    // pretty-print the 50MB buffer argument and exhaust the worker's heap.
    await makeService().edit(png(cap), 'make it blue', { model: ImageModels.GPT_IMAGE_2 });
    expect(vi.mocked(invokeImageProcessor).mock.calls.length).toBe(0);

    await makeService().edit(png(cap + 1), 'make it blue', { model: ImageModels.GPT_IMAGE_2 });
    expect(vi.mocked(invokeImageProcessor).mock.calls.length).toBe(1);
  });

  it('keeps the PNG-under-4MB coercion for dall-e-2, which requires it', async () => {
    const dataUrl = `data:image/png;base64,${largeImage(PNG_HEADER).toString('base64')}`;
    await makeService().edit(dataUrl, 'make it blue', { model: ImageModels.DALL_E_2 });

    expect(invokeImageProcessor).toHaveBeenCalledWith(expect.any(Buffer), 'image-processor-lambda', 4);
  });
});

describe('native image usage capture', () => {
  const logger = new Logger({ metadata: { suite: 'usage' } });
  const usage = {
    input_tokens: 10,
    output_tokens: 20,
    total_tokens: 30,
    input_tokens_details: { text_tokens: 4, image_tokens: 6 },
  };
  beforeEach(() => {
    vi.mocked(downloadImageAsBuffer).mockResolvedValue(Buffer.from('image'));
    imagesGenerate.mockResolvedValue({ data: [{ b64_json: 'AAAA' }, { b64_json: 'BBBB' }], usage });
    imagesEdit.mockResolvedValue({ data: [{ b64_json: 'AAAA' }], usage });
    imagesVariation.mockResolvedValue({ data: [{ b64_json: 'AAAA' }], usage });
  });
  it('captures aggregate batch usage once without changing the SDK request or image return', async () => {
    const observer = vi.fn();
    const result = await new OpenAIImageService('key', logger, undefined, observer).generate('private prompt', {
      model: ImageModels.GPT_IMAGE_2,
      n: 2,
    });
    expect(result).toHaveLength(2);
    expect(observer).toHaveBeenCalledTimes(1);
    expect(observer.mock.calls[0][0]).toMatchObject({
      method: 'generate',
      input: { status: 'reported', value: 10 },
      output: { status: 'reported', value: 20 },
      requestedModel: ImageModels.GPT_IMAGE_2,
    });
    expect(imagesGenerate.mock.lastCall?.[0]).not.toHaveProperty('usageObserver');
    expect(JSON.stringify(observer.mock.calls)).not.toMatch(/private prompt|AAAA|BBBB/);
  });
  it('observes edits and variations as their native endpoint', async () => {
    const observer = vi.fn();
    const service = new OpenAIImageService('key', logger, 'image-processor', observer);
    await service.edit('data:image/png;base64,AAAA', 'prompt', { model: ImageModels.GPT_IMAGE_2 });
    expect(observer.mock.lastCall?.[0]).toMatchObject({ method: 'edit', requestedModel: ImageModels.GPT_IMAGE_2 });
    await service.generate('prompt', { model: 'dall-e-2', imagePrompt: 'data:image/png;base64,AAAA' });
    expect(observer.mock.lastCall?.[0]).toMatchObject({ method: 'variation' });
    expect(observer.mock.lastCall?.[0]).not.toHaveProperty('requestedModel');
  });
  it('marks a custom SDK-compatible endpoint as unverified without retaining its URL', async () => {
    const observer = vi.fn();
    vi.stubEnv('OPENAI_BASE_URL', 'https://private.example/v1?key=secret');
    try {
      await new OpenAIImageService('key', logger, undefined, observer).generate('prompt', {
        model: ImageModels.GPT_IMAGE_2,
      });
      expect(observer.mock.lastCall?.[0]).toMatchObject({
        providerSource: 'adapter',
        endpointProvenance: 'unverified',
      });
      expect(JSON.stringify(observer.mock.calls)).not.toMatch(/private.example|secret/);
    } finally {
      vi.unstubAllEnvs();
    }
    await new OpenAIImageService('key', logger, undefined, observer).generate('prompt', {
      model: ImageModels.GPT_IMAGE_2,
    });
    expect(observer.mock.lastCall?.[0]).toMatchObject({ endpointProvenance: 'native_openai' });
  });

  it('keeps image success and records an invalid capture when reading provider usage throws', async () => {
    imagesGenerate.mockResolvedValue({
      data: [{ b64_json: 'AAAA' }],
      get usage() {
        throw new Error('bad usage getter');
      },
    });
    const observer = vi.fn();
    await expect(
      new OpenAIImageService('key', logger, undefined, observer).generate('prompt', { model: ImageModels.GPT_IMAGE_2 })
    ).resolves.toEqual(['data:image/png;base64,AAAA']);
    expect(observer.mock.lastCall?.[0]).toMatchObject({ method: 'unknown', issues: ['capture_invalid'] });
  });

  it('keeps image success when usage is malformed or an observer throws', async () => {
    imagesGenerate.mockResolvedValue({ data: [{ b64_json: 'AAAA' }], usage: { input_tokens: 'private' } });
    const observer = vi.fn(() => {
      throw new Error('sink');
    });
    await expect(
      new OpenAIImageService('key', logger, undefined, observer).generate('prompt', { model: ImageModels.GPT_IMAGE_2 })
    ).resolves.toEqual(['data:image/png;base64,AAAA']);
    expect(observer.mock.lastCall?.[0]).toMatchObject({ input: { status: 'invalid' } });
  });
});

describe('OpenAI API error logging and input rejection', () => {
  const apiError = (props: { status: number; code?: string; param?: string; type?: string; message: string }) =>
    Object.assign(Object.create(OpenAI.APIError.prototype) as APIErrorLike, { requestID: 'req_err', ...props });
  // The shape OpenAI returns for a model it no longer serves on the images endpoints.
  const retiredModelError = () =>
    apiError({
      status: 400,
      code: 'invalid_value',
      param: 'model',
      type: 'image_generation_user_error',
      message: "400 The model 'gpt-image-1.5' does not exist.",
    });
  const unreadableImageError = (param = 'image') =>
    apiError({
      status: 400,
      code: 'invalid_image_file',
      param,
      type: 'image_generation_user_error',
      message: '400 Invalid image data.',
    });

  let logger: Logger;
  beforeEach(() => {
    vi.restoreAllMocks();
    imagesGenerate.mockReset();
    imagesEdit.mockReset();
    logger = new Logger();
    vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    vi.spyOn(Logger.globalInstance, 'error').mockImplementation(() => undefined);
  });

  const detailsLog = () =>
    vi
      .mocked(Logger.globalInstance.error)
      .mock.calls.find(([label]) => label === '[DEBUG] OpenAI API error details:')?.[1];

  // The structured logger writes its own `message` key over a `message` field, which left prod logs with only
  // status and code; the provider's text and param must survive under other keys.
  it("edit() keeps OpenAI's message and param in the error-level details log", async () => {
    imagesEdit.mockRejectedValue(retiredModelError());

    await expect(
      new OpenAIImageService('test-key', logger, 'image-processor-lambda').edit(PNG_DATA_URL, 'cut it out', {
        model: ImageModels.GPT_IMAGE_1_5,
      })
    ).rejects.toBeDefined();

    expect(detailsLog()).toEqual({
      model: ImageModels.GPT_IMAGE_1_5,
      status: 400,
      code: 'invalid_value',
      type: 'image_generation_user_error',
      param: 'model',
      errorMessage: "400 The model 'gpt-image-1.5' does not exist.",
      requestId: 'req_err',
    });
    expect(detailsLog()).not.toHaveProperty('message');
  });

  it("generate() keeps OpenAI's message and param in the error-level details log", async () => {
    imagesGenerate.mockRejectedValue(retiredModelError());

    await expect(
      new OpenAIImageService('test-key', logger).generate('a fox', { model: ImageModels.GPT_IMAGE_2 })
    ).rejects.toBeDefined();

    expect(detailsLog()).toMatchObject({
      param: 'model',
      errorMessage: "400 The model 'gpt-image-1.5' does not exist.",
    });
    expect(detailsLog()).not.toHaveProperty('message');
  });

  it.each(['image', 'image[0]', 'image[2]', 'mask'])(
    'edit() turns a 400 on the caller image `%s` into a warn-level input rejection',
    async param => {
      imagesEdit.mockRejectedValue(unreadableImageError(param));

      const thrown = await new OpenAIImageService('test-key', logger, 'image-processor-lambda')
        .edit(PNG_DATA_URL, 'make it blue', { model: ImageModels.GPT_IMAGE_2 })
        .catch((error: unknown) => error);

      expect(thrown).toBeInstanceOf(ImageInputRejectedError);
      expect((thrown as Error).message).toContain('(Invalid image data.)');
      expect(Logger.globalInstance.error).not.toHaveBeenCalled();
      // Nothing was made and the same file fails again, so the job fails without a retry.
      expect(classifyImageProviderError(thrown)).toMatchObject({ status: 'failed', retryable: false });
    }
  );

  it('generate() treats a refused reference image as an input rejection, not an incident', async () => {
    imagesGenerate.mockRejectedValue(unreadableImageError('image[1]'));

    await expect(
      new OpenAIImageService('test-key', logger).generate('a fox', { model: ImageModels.GPT_IMAGE_2 })
    ).rejects.toBeInstanceOf(ImageInputRejectedError);
    expect(Logger.globalInstance.error).not.toHaveBeenCalled();
  });
});

describe('buildInputRejectedError', () => {
  const error = (props: { status: number; param?: string | null; message?: string }) =>
    ({ message: '400 Invalid image data.', ...props }) as unknown as APIErrorLike;

  it('names the mask when the mask was refused', () => {
    expect(buildInputRejectedError(error({ status: 400, param: 'mask' }))?.message).toMatch(
      /^OpenAI could not use the mask/
    );
  });

  it.each([
    ['a request parameter we set', { status: 400, param: 'model' }],
    ['a size we resolved', { status: 400, param: 'size' }],
    ['no param', { status: 400, param: null }],
    ['a server error naming the image', { status: 500, param: 'image' }],
  ])('returns null for %s', (_label, props) => {
    expect(buildInputRejectedError(error(props))).toBeNull();
  });
});
