vi.mock('../../helpers/modelAdmission', () => ({
  createToolModelAdmission: vi.fn(async () => ({ assert: vi.fn(async (_modelId: string) => {}) })),
}));
import { createToolModelAdmission } from '../../helpers/modelAdmission';

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ImageModerationBlockedError } from '@bike4mind/utils/imageModeration';
import { ImageModels, IMAGES_PER_EDIT_REQUEST, type GenerateImageToolCall } from '@bike4mind/common';
import { ImageModerationBlockedError as OpenAIModerationBlockedError } from '@bike4mind/utils';
import { Logger } from '@bike4mind/observability';
import type { ToolContext } from '../../base/types';
import { PRICEABLE_IMAGE_SIZES } from '../../../imageCostCalculator/OpenAIImageCostCalculator';
import { UrlProvenance, URL_NOT_IN_CONVERSATION_MESSAGE } from '../../base/urlProvenance';

// Before the scheduled image-model sunsets, so these cases hold whatever today is.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-01T00:00:00Z'));
});
afterEach(() => vi.useRealTimers());

// The agent-tool edit_image path must run the SAME moderation gate the
// queue-handler ImageEdit service uses, before context.imageGenerateStorage.upload().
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

// Mocks for the edit_image toolFn's OpenAI branch - see the 'imageEditTool - OpenAI branch'
// describe below. Same constructor-function pattern as RekognitionImageModerationService above.
const mockEditSpy = vi.fn();
const mockBflEditSpy = vi.fn();
vi.mock('@bike4mind/utils', async importOriginal => {
  const actual = await importOriginal<typeof import('@bike4mind/utils')>();
  return {
    ...actual,
    OpenAIImageService: vi.fn().mockImplementation(function () {
      return { edit: mockEditSpy };
    }),
    BFLImageService: vi.fn().mockImplementation(function () {
      return { edit: mockBflEditSpy };
    }),
  };
});

vi.mock('../../../../apiKeyService', () => ({
  getEffectiveApiKey: vi.fn().mockResolvedValue('fake-openai-key'),
}));

// Only for the self-host storage-provenance tests below - `downloadImageAsBuffer` runs for
// real (it is not part of the `@bike4mind/utils` mock above), so its HTTP fetch must be
// intercepted here rather than hitting the network. `isAxiosError` and everything else on the
// module stay real so `imageUrlToBase64`'s error-mapping catch keeps working.
const { mockAxiosGet } = vi.hoisted(() => ({ mockAxiosGet: vi.fn() }));
vi.mock('axios', async importOriginal => {
  const actual = await importOriginal<typeof import('axios')>();
  return {
    ...actual,
    default: { ...actual.default, get: mockAxiosGet },
  };
});

// Imported after the mocks so `processAndStoreImage` and `imageEditTool` pick up the mocked services.
const { mockSaveFromTool } = vi.hoisted(() => ({ mockSaveFromTool: vi.fn() }));
vi.mock('../../helpers/persistGeneratedFile', async importOriginal => {
  const actual = await importOriginal<typeof import('../../helpers/persistGeneratedFile')>();
  return { ...actual, saveGeneratedAssetFromTool: mockSaveFromTool };
});

const { mockFileTypeFromBuffer } = vi.hoisted(() => ({ mockFileTypeFromBuffer: vi.fn() }));
vi.mock('file-type', async importOriginal => {
  const actual = await importOriginal<typeof import('file-type')>();
  mockFileTypeFromBuffer.mockImplementation(actual.fileTypeFromBuffer);
  return { ...actual, fileTypeFromBuffer: mockFileTypeFromBuffer };
});

const { processAndStoreImage, getImageFromFileId, imageEditTool } = await import('./index');

// 1x1 transparent PNG - downloadImageAsBuffer() short-circuits data: URLs with no network call.
const PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

function createFakeContext(): ToolContext {
  return {
    userId: 'u1',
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

// Builds a context whose `db.fabfiles.findAccessibleInIds` resolves to the given fabFile stub
// (null -> [], the shape the repo returns when the caller cannot access the id), and whose
// `storage.getSignedUrl` is mockable - everything `getImageFromFileId` touches.
function createFakeContextWithFabFile(fabFile: Record<string, unknown> | null): ToolContext {
  const context = createFakeContext();
  (context.db as unknown as { fabfiles: { findAccessibleInIds: ReturnType<typeof vi.fn> } }).fabfiles = {
    findAccessibleInIds: vi.fn().mockResolvedValue(fabFile ? [fabFile] : []),
  };
  context.storage = {
    upload: vi.fn(),
    getSignedUrl: vi.fn().mockResolvedValue('https://signed.example/image.png'),
    getPublicUrl: vi.fn(),
  } as unknown as ToolContext['storage'];
  return context;
}

describe('getImageFromFileId serveability guard (sibling of the upload/edit agent-tool bypass fix)', () => {
  // 24-char hex - must pass getImageFromFileId's ObjectId-shape check to reach the FabFile lookup.
  const VALID_FILE_ID = 'a'.repeat(24);

  it('refuses a held (pending) image — no signed URL is minted', async () => {
    const context = createFakeContextWithFabFile({
      mimeType: 'image/png',
      moderationStatus: 'pending',
      filePath: 'pending.png',
    });

    await expect(getImageFromFileId(VALID_FILE_ID, context)).rejects.toThrow('This image is not available.');
    expect(context.storage.getSignedUrl).not.toHaveBeenCalled();
  });

  it('refuses a blocked image — no signed URL is minted', async () => {
    const context = createFakeContextWithFabFile({
      mimeType: 'image/png',
      moderationStatus: 'blocked',
      filePath: 'blocked.png',
    });

    await expect(getImageFromFileId(VALID_FILE_ID, context)).rejects.toThrow('This image is not available.');
    expect(context.storage.getSignedUrl).not.toHaveBeenCalled();
  });

  it('denies a file the caller cannot access - NotFoundError, no signed URL minted', async () => {
    // Repo returns [] when the id is not owned by / shared with the caller (the IDOR fix): the
    // tool must not distinguish "not found" from "not yours", and must never sign the file.
    const context = createFakeContextWithFabFile(null);

    await expect(getImageFromFileId(VALID_FILE_ID, context)).rejects.toThrow(`File with ID ${VALID_FILE_ID} not found`);
    expect(context.storage.getSignedUrl).not.toHaveBeenCalled();
    // Pin the principal that reaches the repo: the lookup runs as the caller (context.userId),
    // never a widened one, and carries a lakeAccess arm so the denial cannot be an artifact of an
    // over-narrow query. (lakeAccess resolves to {} here - the fake context wires no lake repos.)
    const findAccessibleInIds = (
      context.db as unknown as { fabfiles: { findAccessibleInIds: ReturnType<typeof vi.fn> } }
    ).fabfiles.findAccessibleInIds;
    expect(findAccessibleInIds).toHaveBeenCalledWith(
      [VALID_FILE_ID],
      { userId: context.userId, userGroups: undefined },
      expect.anything()
    );
  });

  it('resolves a signed URL for a clean image, marked as trusted storage provenance', async () => {
    const context = createFakeContextWithFabFile({
      mimeType: 'image/png',
      moderationStatus: 'clean',
      filePath: 'clean.png',
    });

    const resolved = await getImageFromFileId(VALID_FILE_ID, context);

    expect(resolved).toEqual({
      url: 'https://signed.example/image.png',
      fabFileId: expect.any(String),
      trustConfiguredStorageOrigin: true,
    });
    expect(context.storage.getSignedUrl).toHaveBeenCalledWith('clean.png');
  });

  it('ignores a stored fileUrl and reports a file without filePath as inaccessible', async () => {
    const context = createFakeContextWithFabFile({
      mimeType: 'image/png',
      moderationStatus: 'clean',
      fileUrl: 'https://external.example/already-hosted.png',
    });

    await expect(getImageFromFileId(VALID_FILE_ID, context)).rejects.toThrow(/no accessible URL/);
    expect(context.storage.getSignedUrl).not.toHaveBeenCalled();
  });
});

describe('edit_image processAndStoreImage moderation gate (agent-tool serve-gate bypass)', () => {
  const EDIT = {
    model: 'gpt-image-1-5',
    provider: 'openai',
    prompt: 'make the sky purple',
    modelId: ImageModels.GPT_IMAGE_2,
  };

  beforeEach(() => {
    mockCheckImage.mockReset();
    mockSaveFromTool.mockReset().mockResolvedValue({ saved: true, fileId: 'f1', s3Key: 'k', fileName: 'n' });
  });

  it('block: moderation rejects the edited image — upload is NOT called and the call rejects', async () => {
    mockCheckImage.mockRejectedValue(
      new ImageModerationBlockedError([{ name: 'Explicit Nudity', parentName: '', confidence: 99.1 }])
    );
    const context = createFakeContext();

    await expect(processAndStoreImage(PNG_DATA_URL, context, EDIT)).rejects.toBeInstanceOf(ImageModerationBlockedError);

    expect(context.imageGenerateStorage.upload).not.toHaveBeenCalled();
    expect(mockSaveFromTool).not.toHaveBeenCalled();
  });

  it('clean image: moderation passes — upload IS called', async () => {
    mockCheckImage.mockResolvedValue(undefined);
    const context = createFakeContext();

    const result = await processAndStoreImage(PNG_DATA_URL, context, EDIT);

    expect(mockCheckImage).toHaveBeenCalledTimes(1);
    expect(context.imageGenerateStorage.upload).toHaveBeenCalledTimes(1);
    expect(result).toBe('generated/stored-key.png');
  });

  it('saves the edited image to files with the rendering model and the prompt', async () => {
    mockCheckImage.mockResolvedValue(undefined);
    const context = createFakeContext();

    await processAndStoreImage(PNG_DATA_URL, context, EDIT);

    expect(mockSaveFromTool).toHaveBeenCalledWith(context, {
      bytes: expect.any(Buffer),
      contentType: 'image/png',
      generation: {
        generator: 'image',
        provider: 'openai',
        modelId: EDIT.modelId,
        prompt: EDIT.prompt,
        jobId: expect.any(String),
      },
      generatedOutputKey: 'generated/stored-key.png',
    });
  });

  it('falls back to a .png key and image/png when the file type cannot be sniffed', async () => {
    mockCheckImage.mockResolvedValue(undefined);
    mockFileTypeFromBuffer.mockResolvedValueOnce(undefined);
    const context = createFakeContext();

    await processAndStoreImage(PNG_DATA_URL, context, EDIT);

    expect(vi.mocked(context.imageGenerateStorage.upload).mock.calls[0][1]).toMatch(/\.png$/);
    expect(mockSaveFromTool).toHaveBeenCalledWith(context, expect.objectContaining({ contentType: 'image/png' }));
  });

  it('a skipped save still returns the stored image', async () => {
    mockCheckImage.mockResolvedValue(undefined);
    mockSaveFromTool.mockResolvedValue({ saved: false, reason: 'storage_limit' });
    const context = createFakeContext();

    const result = await processAndStoreImage(PNG_DATA_URL, context, EDIT);

    expect(result).toBe('generated/stored-key.png');
  });
});

describe('imageEditTool - OpenAI branch', () => {
  beforeEach(() => {
    mockEditSpy.mockReset();
    // Stop right after dispatch: the assertion is about what reached the provider,
    // not about the post-edit moderation/storage pipeline.
    mockEditSpy.mockRejectedValue(new Error('stop-after-dispatch'));
  });

  it('forwards the requested quality to the OpenAI edit service', async () => {
    const context = createFakeContext();
    context.onStart = vi.fn();

    const { toolFn } = imageEditTool.implementation(context, {
      model: ImageModels.GPT_IMAGE_1_5,
      quality: 'high',
    } as GenerateImageToolCall);

    await toolFn({ image: PNG_DATA_URL, prompt: 'make it blue' });

    expect(mockEditSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ quality: 'high' })
    );
  });

  it('refuses a transparent background on gpt-image-2 instead of stepping down', async () => {
    const context = createFakeContext();

    const { toolFn } = imageEditTool.implementation(context, {
      editModel: ImageModels.GPT_IMAGE_2,
      background: 'transparent',
    } as GenerateImageToolCall);

    const result = await toolFn({ image: PNG_DATA_URL, prompt: 'remove the background' });

    expect(result).toContain('cannot render a transparent background');
    expect(mockEditSpy).not.toHaveBeenCalled();
  });

  it('keeps a transparent background on a capable edit model', async () => {
    const context = createFakeContext();

    const { toolFn } = imageEditTool.implementation(context, {
      editModel: ImageModels.GPT_IMAGE_1_5,
      background: 'transparent',
    } as GenerateImageToolCall);

    await toolFn({ image: PNG_DATA_URL, prompt: 'remove the background' });

    expect(mockEditSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ model: ImageModels.GPT_IMAGE_1_5, background: 'transparent' })
    );
  });
});

// Billing must name the model that actually renders. `editModel` is resolved
// independently of the configured generation model and falls back to a hardcoded
// default when imageConfig.editModel is unset, so the two routinely diverge - and the
// provider invoice follows `editModel`. Same invariant as the queue path (ImageEdit.ts).
describe('imageEditTool - credit gate names the rendered model', () => {
  beforeEach(() => {
    mockEditSpy.mockReset();
    mockBflEditSpy.mockReset();
    // Stop right after dispatch: these assertions are about the onStart payload, which
    // is emitted before the provider call, not about the post-edit storage pipeline.
    mockEditSpy.mockRejectedValue(new Error('stop-after-dispatch'));
    mockBflEditSpy.mockRejectedValue(new Error('stop-after-dispatch'));
  });

  it('bills FLUX_PRO_FILL for a BFL generation model with no explicit editModel', async () => {
    const context = createFakeContext();
    context.onStart = vi.fn();

    const { toolFn } = imageEditTool.implementation(context, {
      model: ImageModels.FLUX_PRO_1_1,
    } as GenerateImageToolCall);

    // A mask is supplied so the BFL branch skips generateFullMask (sharp) and goes
    // straight to the provider call.
    await toolFn({ image: PNG_DATA_URL, mask: PNG_DATA_URL, prompt: 'make it warmer' });

    expect(context.onStart).toHaveBeenCalledWith(
      'edit_image',
      expect.objectContaining({ model: ImageModels.FLUX_PRO_FILL })
    );
    expect(mockBflEditSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ model: ImageModels.FLUX_PRO_FILL })
    );
  });

  it('bills GPT_IMAGE_1_5 for a non-editable OpenAI generation model with no explicit editModel', async () => {
    const context = createFakeContext();
    context.onStart = vi.fn();

    // DALL-E 3 cannot edit at all, so the fallback lands on GPT_IMAGE_1_5 - the widest
    // possible gap between the configured generation model and what actually renders.
    const { toolFn } = imageEditTool.implementation(context, {
      model: 'dall-e-3',
    } as unknown as GenerateImageToolCall);

    await toolFn({ image: PNG_DATA_URL, prompt: 'make it warmer' });

    expect(context.onStart).toHaveBeenCalledWith(
      'edit_image',
      expect.objectContaining({ model: ImageModels.GPT_IMAGE_1_5 })
    );
    expect(mockEditSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ model: ImageModels.GPT_IMAGE_1_5 })
    );
  });

  it('bills the explicitly configured editModel when one is set', async () => {
    const context = createFakeContext();
    context.onStart = vi.fn();

    const { toolFn } = imageEditTool.implementation(context, {
      model: ImageModels.FLUX_PRO_1_1,
      editModel: ImageModels.GPT_IMAGE_1_MINI,
    } as GenerateImageToolCall);

    await toolFn({ image: PNG_DATA_URL, prompt: 'make it warmer' });

    expect(context.onStart).toHaveBeenCalledWith(
      'edit_image',
      expect.objectContaining({ model: ImageModels.GPT_IMAGE_1_MINI })
    );
  });

  it('bills the successor when a stale client sends the retired gpt-image-1 as editModel', async () => {
    const context = createFakeContext();
    context.onStart = vi.fn();

    const { toolFn } = imageEditTool.implementation(context, {
      model: ImageModels.FLUX_PRO_1_1,
      editModel: ImageModels.GPT_IMAGE_1,
    } as GenerateImageToolCall);

    await toolFn({ image: PNG_DATA_URL, prompt: 'make it warmer' });

    expect(context.onStart).toHaveBeenCalledWith(
      'edit_image',
      expect.objectContaining({ model: ImageModels.GPT_IMAGE_2 })
    );
  });

  it('records the rendered model, not the generation model, on the saved file', async () => {
    mockCheckImage.mockReset().mockResolvedValue(undefined);
    mockSaveFromTool.mockReset();
    mockBflEditSpy.mockResolvedValue({ type: 'success', dataUrl: PNG_DATA_URL });
    const context = createFakeContext();

    const { toolFn } = imageEditTool.implementation(context, {
      model: ImageModels.FLUX_PRO_1_1,
    } as GenerateImageToolCall);

    await toolFn({ image: PNG_DATA_URL, mask: PNG_DATA_URL, prompt: 'make it warmer' });

    expect(mockSaveFromTool).toHaveBeenCalledWith(
      context,
      expect.objectContaining({
        generation: {
          generator: 'image',
          provider: 'bfl',
          modelId: ImageModels.FLUX_PRO_FILL,
          prompt: 'make it warmer',
          jobId: expect.any(String),
          request: expect.objectContaining({ model: ImageModels.FLUX_PRO_FILL, prompt: 'make it warmer' }),
        },
      })
    );
  });
});

describe('imageEditTool - credit gate counts the image that renders', () => {
  beforeEach(() => {
    mockEditSpy.mockReset();
    // Same stop-after-dispatch trick as the block above: onStart fires before the provider call.
    mockEditSpy.mockRejectedValue(new Error('stop-after-dispatch'));
  });

  // onStart and onFinish carry the one cost input both credit rails bill from -
  // ToolBuilder.settleImageCredits for classic chat and estimateGeneratedMediaUsd for agent
  // mode - so an n above 1 reaching it overcharged on both, for images edit() has never been
  // able to return.
  it('bills one image however many the model asks for', async () => {
    const context = createFakeContext();
    context.onStart = vi.fn();

    const { toolFn } = imageEditTool.implementation(context, {
      model: ImageModels.GPT_IMAGE_1_5,
    } as GenerateImageToolCall);

    await toolFn({ image: PNG_DATA_URL, prompt: 'make it warmer', n: 5 });

    expect(context.onStart).toHaveBeenCalledWith('edit_image', expect.objectContaining({ n: IMAGES_PER_EDIT_REQUEST }));
  });

  it('bills one image however many the image settings ask for', async () => {
    const context = createFakeContext();
    context.onStart = vi.fn();

    const { toolFn } = imageEditTool.implementation(context, {
      model: ImageModels.GPT_IMAGE_1_5,
      n: 5,
    } as GenerateImageToolCall);

    await toolFn({ image: PNG_DATA_URL, prompt: 'make it warmer' });

    expect(context.onStart).toHaveBeenCalledWith('edit_image', expect.objectContaining({ n: IMAGES_PER_EDIT_REQUEST }));
  });

  it('does not offer the provider an image count it would render and we would discard', async () => {
    const context = createFakeContext();
    context.onStart = vi.fn();

    const { toolFn } = imageEditTool.implementation(context, {
      model: ImageModels.GPT_IMAGE_1_5,
    } as GenerateImageToolCall);

    await toolFn({ image: PNG_DATA_URL, prompt: 'make it warmer', n: 5 });

    expect(mockEditSpy.mock.calls[0][2]).not.toHaveProperty('n');
  });

  it('stops advertising an image count the edit path cannot honor', () => {
    const { toolSchema } = imageEditTool.implementation(createFakeContext(), {
      model: ImageModels.GPT_IMAGE_1_5,
    } as GenerateImageToolCall);
    const { properties } = toolSchema.parameters as { properties: Record<string, unknown> };

    expect(properties).not.toHaveProperty('n');
  });
});

const GENERATED_KEY = '86cdc650-43d2-416e-aca6-23ff4fe23081.png';

// Wires the owner lookup resolveOwnedGeneratedImageUrl needs: GENERATED_KEY is referenced by one
// quest in session 's1', owned by `ownerUserId`.
function createFakeContextWithGeneratedImageOwner(ownerUserId: string): ToolContext {
  const context = createFakeContext();
  const db = context.db as unknown as Record<string, unknown>;
  db.quests = { findSessionIdsByImage: vi.fn().mockResolvedValue(['s1']) };
  db.sessions = { findAllByIds: vi.fn().mockResolvedValue([{ id: 's1', userId: ownerUserId }]) };
  context.imageGenerateStorage.getSignedUrl = vi.fn().mockResolvedValue('https://signed.example/generated.png');
  return context;
}

// onFinish is the payload both credit rails bill from, so a call that never reaches it is free
// and one that does must carry the full cost input.
describe('imageEditTool - billing follows delivery', () => {
  beforeEach(() => {
    mockCheckImage.mockReset().mockResolvedValue(undefined);
    mockBflEditSpy.mockReset();
  });

  it('bills a delivered edit from onFinish with the rendered cost input', async () => {
    mockBflEditSpy.mockResolvedValue({ type: 'success', dataUrl: PNG_DATA_URL });
    const context = createFakeContext();
    context.onFinish = vi.fn();
    context.onFeatureUsed = vi.fn();

    const { toolFn } = imageEditTool.implementation(context, {
      model: ImageModels.FLUX_PRO_1_1,
    } as GenerateImageToolCall);

    await toolFn({ image: PNG_DATA_URL, mask: PNG_DATA_URL, prompt: 'make it warmer' });

    expect(vi.mocked(context.onFeatureUsed!).mock.calls).toEqual([['image_edit']]);
    expect(context.onFinish).toHaveBeenCalledWith('edit_image', {
      model: ImageModels.FLUX_PRO_FILL,
      n: IMAGES_PER_EDIT_REQUEST,
      size: undefined,
      quality: undefined,
      paths: ['generated/stored-key.png'],
    });
  });

  it.each([
    ['rejects', () => mockBflEditSpy.mockRejectedValue(new Error('Invalid API key'))],
    ['asks for clarification', () => mockBflEditSpy.mockResolvedValue({ type: 'clarification', question: 'Which?' })],
  ])('never reaches onFinish when the provider %s', async (_label, arrange) => {
    arrange();
    const context = createFakeContext();
    context.onFeatureUsed = vi.fn();
    context.onStart = vi.fn();
    context.onFinish = vi.fn();

    const { toolFn } = imageEditTool.implementation(context, {
      model: ImageModels.FLUX_PRO_1_1,
    } as GenerateImageToolCall);

    await expect(toolFn({ image: PNG_DATA_URL, mask: PNG_DATA_URL, prompt: 'make it warmer' })).resolves.toMatch(
      /^Error: /
    );
    expect(context.onStart).toHaveBeenCalledTimes(1);
    expect(context.onFinish).not.toHaveBeenCalled();
    expect(context.onFeatureUsed).not.toHaveBeenCalled();
  });
});

describe('imageEditTool - generated-image key ownership', () => {
  beforeEach(() => {
    mockAxiosGet.mockReset();
    mockEditSpy.mockReset();
    mockEditSpy.mockRejectedValue(new Error('stop-after-dispatch'));
  });

  function buildToolFn(context: ToolContext) {
    context.onStart = vi.fn();
    return imageEditTool.implementation(context, { model: ImageModels.GPT_IMAGE_1_5 } as GenerateImageToolCall).toolFn;
  }

  it('edits a generated image the caller owns', async () => {
    // A self-host storage origin keeps the download off real DNS (see the provenance tests below).
    process.env.AWS_ENDPOINT_URL_S3 = 'http://minio:9000';
    try {
      mockAxiosGet.mockResolvedValue({ status: 200, headers: {}, data: Buffer.from('png-bytes') });
      const context = createFakeContextWithGeneratedImageOwner('u1');
      context.imageGenerateStorage.getSignedUrl = vi
        .fn()
        .mockResolvedValue(`http://minio:9000/bucket/${GENERATED_KEY}?X-Amz-Signature=abc`);

      await expect(buildToolFn(context)({ image: GENERATED_KEY, prompt: 'x' })).resolves.toMatch(/stop-after-dispatch/);
      expect(context.imageGenerateStorage.getSignedUrl).toHaveBeenCalledWith(GENERATED_KEY);
      expect(mockEditSpy).toHaveBeenCalled();
    } finally {
      delete process.env.AWS_ENDPOINT_URL_S3;
    }
  });

  it.each([
    ['source', { image: GENERATED_KEY, prompt: 'x' }],
    ['mask', { image: PNG_DATA_URL, mask: GENERATED_KEY, prompt: 'x' }],
  ])('refuses another user generated image as the %s - nothing reserved, signed or sent', async (_label, input) => {
    const context = createFakeContextWithGeneratedImageOwner('someone-else');

    await expect(buildToolFn(context)(input)).rejects.toThrow(/Could not resolve generated image/);
    // The chat credit rail has no refund for a call that throws, so a refusal must precede the reservation.
    expect(context.onStart).not.toHaveBeenCalled();
    expect(context.imageGenerateStorage.getSignedUrl).not.toHaveBeenCalled();
    expect(mockAxiosGet).not.toHaveBeenCalled();
    expect(mockEditSpy).not.toHaveBeenCalled();
  });

  it('refuses a malformed key without consulting the owner lookup', async () => {
    const context = createFakeContextWithGeneratedImageOwner('u1');

    await expect(buildToolFn(context)({ image: '../other-user/key.png', prompt: 'x' })).rejects.toThrow(
      /Could not resolve generated image/
    );
    expect((context.db.quests as { findSessionIdsByImage: unknown }).findSessionIdsByImage).not.toHaveBeenCalled();
    expect(context.imageGenerateStorage.getSignedUrl).not.toHaveBeenCalled();
  });

  it('refuses when the owner lookup fails - nothing reserved, signed or sent, no DB detail to the model', async () => {
    const context = createFakeContextWithGeneratedImageOwner('u1');
    (context.db.quests as { findSessionIdsByImage: ReturnType<typeof vi.fn> }).findSessionIdsByImage.mockRejectedValue(
      new Error('db down')
    );

    const error = await buildToolFn(context)({ image: GENERATED_KEY, prompt: 'x' }).catch((e: Error) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/Could not resolve generated image/);
    expect((error as Error).message).not.toMatch(/db down/);
    expect(context.logger.error).toHaveBeenCalled();
    expect(context.onStart).not.toHaveBeenCalled();
    expect(context.imageGenerateStorage.getSignedUrl).not.toHaveBeenCalled();
    expect(mockAxiosGet).not.toHaveBeenCalled();
    expect(mockEditSpy).not.toHaveBeenCalled();
  });

  it('refuses a generated key when the host did not wire the owner lookup', async () => {
    const context = createFakeContext();

    await expect(buildToolFn(context)({ image: GENERATED_KEY, prompt: 'x' })).rejects.toThrow(
      /Could not resolve generated image/
    );
    expect(context.imageGenerateStorage.getSignedUrl).not.toHaveBeenCalled();
    expect(mockEditSpy).not.toHaveBeenCalled();
  });
});

// Regression for the self-host storage-provenance gap a reviewer found in this tool's own
// resolution layer: `resolveImageInputUrl` must carry whether a URL was freshly minted by
// `getSignedUrl()` through to `downloadImageAsBuffer`, and a literal caller-supplied URL that
// merely shares the configured storage origin must never inherit that trust.
describe('imageEditTool - self-host storage provenance (source and mask)', () => {
  const VALID_FILE_ID = 'b'.repeat(24);

  beforeEach(() => {
    process.env.AWS_ENDPOINT_URL_S3 = 'http://minio:9000';
    mockAxiosGet.mockReset();
    mockEditSpy.mockReset();
    // Stop right after dispatch - these assertions are about whether the download/provider
    // stage was reached, not about the post-edit moderation/storage pipeline.
    mockEditSpy.mockRejectedValue(new Error('stop-after-dispatch'));
  });

  afterEach(() => {
    delete process.env.AWS_ENDPOINT_URL_S3;
  });

  it('blocks a literal URL on the configured storage origin used directly as the source image', async () => {
    const context = createFakeContext();
    context.onStart = vi.fn();
    const { toolFn } = imageEditTool.implementation(context, {
      model: ImageModels.GPT_IMAGE_1_5,
    } as GenerateImageToolCall);

    await expect(toolFn({ image: 'http://minio:9000/admin/health', prompt: 'x' })).rejects.toThrow(
      /blocked for security reasons/
    );
    expect(mockAxiosGet).not.toHaveBeenCalled();
    expect(mockEditSpy).not.toHaveBeenCalled();
  });

  it('blocks a literal URL on the configured storage origin used directly as the mask', async () => {
    const context = createFakeContext();
    context.onStart = vi.fn();
    const { toolFn } = imageEditTool.implementation(context, {
      model: ImageModels.GPT_IMAGE_1_5,
    } as GenerateImageToolCall);

    await expect(toolFn({ image: PNG_DATA_URL, mask: 'http://minio:9000/admin/health', prompt: 'x' })).rejects.toThrow(
      /blocked for security reasons/
    );
    expect(mockAxiosGet).not.toHaveBeenCalled();
    expect(mockEditSpy).not.toHaveBeenCalled();
  });

  it('allows a self-host signed URL resolved from a fabFile id as the source image', async () => {
    mockAxiosGet.mockResolvedValue({ status: 200, headers: {}, data: Buffer.from('png-bytes') });
    const context = createFakeContextWithFabFile({
      mimeType: 'image/png',
      moderationStatus: 'clean',
      filePath: 'clean.png',
    });
    context.storage.getSignedUrl = vi.fn().mockResolvedValue('http://minio:9000/bucket/clean.png?X-Amz-Signature=abc');
    context.onStart = vi.fn();
    const { toolFn } = imageEditTool.implementation(context, {
      model: ImageModels.GPT_IMAGE_1_5,
    } as GenerateImageToolCall);

    // The OpenAI branch catches the provider error and returns it as a string result rather
    // than rejecting - the assertion below just needs proof the download (and provider call)
    // was reached, not a particular error-handling shape.
    await expect(toolFn({ image: VALID_FILE_ID, prompt: 'make it warmer' })).resolves.toMatch(/stop-after-dispatch/);

    expect(mockAxiosGet).toHaveBeenCalled();
    expect(mockEditSpy).toHaveBeenCalled();
  });

  it('allows a self-host signed URL resolved from a generated-image key as the mask', async () => {
    mockAxiosGet.mockResolvedValue({ status: 200, headers: {}, data: Buffer.from('png-bytes') });
    const context = createFakeContextWithGeneratedImageOwner('u1');
    context.imageGenerateStorage.getSignedUrl = vi
      .fn()
      .mockResolvedValue(`http://minio:9000/bucket/${GENERATED_KEY}?X-Amz-Signature=abc`);
    context.onStart = vi.fn();
    const { toolFn } = imageEditTool.implementation(context, {
      model: ImageModels.GPT_IMAGE_1_5,
    } as GenerateImageToolCall);

    await expect(toolFn({ image: PNG_DATA_URL, mask: GENERATED_KEY, prompt: 'make it warmer' })).resolves.toMatch(
      /stop-after-dispatch/
    );

    expect(mockAxiosGet).toHaveBeenCalled();
    expect(mockEditSpy).toHaveBeenCalled();
  });
});

describe('imageEditTool - URL provenance', () => {
  beforeEach(() => {
    mockAxiosGet.mockReset();
    mockEditSpy.mockReset();
    mockEditSpy.mockRejectedValue(new Error('stop-after-dispatch'));
  });

  function toolFnWith(seen: string) {
    const context = createFakeContext();
    context.onStart = vi.fn();
    context.urlProvenance = new UrlProvenance();
    context.urlProvenance.recordText(seen);
    return imageEditTool.implementation(context, { model: ImageModels.GPT_IMAGE_1_5 } as GenerateImageToolCall).toolFn;
  }

  it('refuses a source image URL the conversation never contained, without downloading', async () => {
    const toolFn = toolFnWith('edit https://images.test/cat.png');
    await expect(toolFn({ image: 'https://images.test/cat.png?d=secret', prompt: 'x' })).rejects.toThrow(
      URL_NOT_IN_CONVERSATION_MESSAGE
    );
    expect(mockAxiosGet).not.toHaveBeenCalled();
  });

  it('refuses a mask URL the conversation never contained', async () => {
    const toolFn = toolFnWith('nothing here');
    await expect(toolFn({ image: PNG_DATA_URL, mask: 'https://images.test/mask.png', prompt: 'x' })).rejects.toThrow(
      URL_NOT_IN_CONVERSATION_MESSAGE
    );
    expect(mockAxiosGet).not.toHaveBeenCalled();
  });

  it('still accepts a data URL', async () => {
    const toolFn = toolFnWith('nothing here');
    await expect(toolFn({ image: PNG_DATA_URL, prompt: 'x' })).resolves.toMatch(/stop-after-dispatch/);
  });
});

describe('imageEditTool - size', () => {
  // The schema used to offer dall-e-2's 256x256/512x512: the default GPT-Image edit model
  // rejects them, and the ledger has no row for them so it billed the 1024x1024 price.
  it('offers only sizes the cost calculator can price in the tool schema', () => {
    const { toolSchema } = imageEditTool.implementation(createFakeContext(), {
      model: ImageModels.GPT_IMAGE_1_5,
    } as GenerateImageToolCall);
    const { properties } = toolSchema.parameters as { properties: Record<string, { enum?: string[] }> };

    expect(properties.size.enum).toEqual([...PRICEABLE_IMAGE_SIZES]);
  });
});

describe('imageEditTool - OpenAI content-policy refusal logging', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('logs a policy block at warn, not error', async () => {
    mockEditSpy.mockReset();
    mockEditSpy.mockRejectedValue(new OpenAIModerationBlockedError('blocked by policy', 'req-1'));
    const warn = vi.spyOn(Logger.globalInstance, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(Logger.globalInstance, 'error').mockImplementation(() => {});
    const context = createFakeContext();
    context.onStart = vi.fn();

    const { toolFn } = imageEditTool.implementation(context, {} as GenerateImageToolCall);
    await toolFn({ image: PNG_DATA_URL, prompt: 'make it blue' });

    expect(warn).toHaveBeenCalledWith(expect.stringContaining('OpenAI image'), {
      kind: 'moderation_blocked',
      provider: 'openai',
      requestId: 'req-1',
    });
    expect(error).not.toHaveBeenCalled();
  });
});

describe('imageEditTool - generation lineage', () => {
  const SOURCE_FILE_ID = 'c'.repeat(24);
  const MASK_FILE_ID = 'd'.repeat(24);

  beforeEach(() => {
    // A self-host storage origin keeps the signed-URL downloads on the axios mock, off real DNS.
    process.env.AWS_ENDPOINT_URL_S3 = 'http://minio:9000';
    mockAxiosGet.mockReset().mockResolvedValue({ status: 200, headers: {}, data: Buffer.from('png-bytes') });
    mockCheckImage.mockReset().mockResolvedValue(undefined);
    mockSaveFromTool.mockReset();
    mockBflEditSpy.mockReset().mockResolvedValue({ type: 'success', dataUrl: PNG_DATA_URL });
  });

  afterEach(() => {
    delete process.env.AWS_ENDPOINT_URL_S3;
  });

  function contextWithFabFiles(): ToolContext {
    const context = createFakeContextWithFabFile(null);
    const fabfiles = (context.db as unknown as { fabfiles: { findAccessibleInIds: ReturnType<typeof vi.fn> } })
      .fabfiles;
    fabfiles.findAccessibleInIds.mockImplementation(async (ids: string[]) =>
      ids.map(id => ({ id, mimeType: 'image/png', moderationStatus: 'clean', filePath: `${id}.png` }))
    );
    context.storage.getSignedUrl = vi.fn().mockResolvedValue('http://minio:9000/bucket/file.png?X-Amz-Signature=abc');
    return context;
  }

  function editWith(context: ToolContext, input: { image: string; mask?: string }) {
    context.onStart = vi.fn();
    const { toolFn } = imageEditTool.implementation(context, {
      model: ImageModels.FLUX_PRO_1_1,
    } as GenerateImageToolCall);
    return toolFn({ ...input, prompt: 'make it warmer' });
  }

  it('records the source file as edit_source and a file mask as mask', async () => {
    const context = contextWithFabFiles();

    await editWith(context, { image: SOURCE_FILE_ID, mask: MASK_FILE_ID });

    expect(mockSaveFromTool).toHaveBeenCalledWith(
      context,
      expect.objectContaining({
        derivedFrom: [
          { fileId: SOURCE_FILE_ID, role: 'edit_source' },
          { fileId: MASK_FILE_ID, role: 'mask' },
        ],
      })
    );
  });

  it('records only edit_source when the mask is not a file', async () => {
    const context = contextWithFabFiles();

    await editWith(context, { image: SOURCE_FILE_ID, mask: PNG_DATA_URL });

    expect(mockSaveFromTool).toHaveBeenCalledWith(
      context,
      expect.objectContaining({ derivedFrom: [{ fileId: SOURCE_FILE_ID, role: 'edit_source' }] })
    );
  });

  it('records no lineage for URL inputs', async () => {
    const context = createFakeContext();

    await editWith(context, { image: PNG_DATA_URL, mask: PNG_DATA_URL });

    expect(mockSaveFromTool).toHaveBeenCalledTimes(1);
    expect(mockSaveFromTool.mock.calls[0][1]).not.toHaveProperty('derivedFrom');
  });

  it('records no lineage for generated-image key inputs', async () => {
    const context = createFakeContextWithGeneratedImageOwner('u1');
    context.imageGenerateStorage.getSignedUrl = vi
      .fn()
      .mockResolvedValue(`http://minio:9000/bucket/${GENERATED_KEY}?X-Amz-Signature=abc`);

    await editWith(context, { image: GENERATED_KEY, mask: GENERATED_KEY });

    expect(mockSaveFromTool).toHaveBeenCalledTimes(1);
    expect(mockSaveFromTool.mock.calls[0][1]).not.toHaveProperty('derivedFrom');
  });
});

describe('imageEdit model admission', () => {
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
      const { toolFn } = imageEditTool.implementation(context, {
        model: ImageModels.GPT_IMAGE_2,
        editModel: ImageModels.GPT_IMAGE_2,
      });
      await expect(toolFn({ prompt: 'an image', image: 'data:image/png;base64,AAAA' })).rejects.toBe(refusal);
      expect(createToolModelAdmission).toHaveBeenLastCalledWith(context);
      expect(assertAdmission).toHaveBeenCalledWith(ImageModels.GPT_IMAGE_2, { feature: 'image', viaApiKey });
    }
  );
});
