import { estimateImageCredits } from '@bike4mind/services/imageCost';
import { ApiKeyScope, CreditHolderType, ImageModels } from '@bike4mind/common';
import { reserveRequestCredits } from '@bike4mind/server-utils/billing/reserveRequestCredits';
vi.mock('@bike4mind/server-utils/billing/reserveRequestCredits', () => ({
  reserveRequestCredits: vi.fn(async ({ req }: Parameters<typeof reserveRequestCredits>[0]) => {
    const organizationId =
      req.apiKeyInfo?.billingOwnerType === CreditHolderType.Organization ? req.apiKeyInfo.organizationId : undefined;
    return {
      ownerId: organizationId ?? req.user?.id,
      ownerType: organizationId ? CreditHolderType.Organization : CreditHolderType.User,
      refund: vi.fn(),
      settle: vi.fn(async () => 1),
    };
  }),
}));
vi.mock('@bike4mind/server-utils/billing/freeTierDailyCapGate', () => ({
  checkFreeTierDailySpendCap: async () => undefined,
}));
vi.mock('@bike4mind/server-utils/billing/freeTierFeatureDailyLimit', () => ({
  checkFreeTierFeatureDailyLimit: async () => undefined,
}));
vi.mock('@bike4mind/services/imageCost', () => ({
  estimateImageCredits: vi.fn(() => ({ requiredCredits: 50, usdCost: 0.025 })),
}));

import { assertMediaModelAdmission } from '@bike4mind/server-utils/billing/assertMediaModelAdmission';
import { ForbiddenError } from '@bike4mind/utils';
vi.mock('@bike4mind/server-utils/billing/assertMediaModelAdmission', () => ({
  assertMediaModelAdmission: vi.fn(async () => {}),
}));

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
vi.mock('@server/auth/assertOutboundActionAllowed', () => ({
  outboundActionGate: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  assertOutboundActionAllowed: async () => undefined,
}));

vi.mock('@bike4mind/server-utils/utils/untrustedCompletionQuota', () => ({
  admitRequestCompletion: vi.fn().mockResolvedValue({ release: async () => {} }),
}));

const h = vi.hoisted(() => ({
  imageGenerate: vi.fn(),
  agentFindById: vi.fn(),
  agentUpdate: vi.fn(),
  fabFileCreate: vi.fn(),
  storageUpload: vi.fn(),
  storageGetSignedUrl: vi.fn(),
  getOperationsModel: vi.fn(),
  getEffectiveLLMApiKeys: vi.fn(),
  axiosGet: vi.fn(),
  moderateImageOrThrow: vi.fn(),
  recordImageUsage: vi.fn(async () => undefined),
}));

// The route calls `baseApi().post(...)` directly, with no `.use(...)` in the chain.
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => ({ post: (fn: unknown) => fn }),
}));

vi.mock('@bike4mind/database', () => ({
  agentRepository: { findById: h.agentFindById, update: h.agentUpdate },
  imageModerationIncidentRepository: {},
  apiKeyRepository: {},
  adminSettingsRepository: {},
  fabFileRepository: { create: h.fabFileCreate },
  usageEventRepository: { record: h.recordImageUsage },
}));

vi.mock('@bike4mind/server-utils/services/operationsModelService', () => ({
  OperationsModelService: { getOperationsModel: h.getOperationsModel },
}));

vi.mock('@bike4mind/services', () => ({
  apiKeyService: { getEffectiveLLMApiKeys: h.getEffectiveLLMApiKeys },
  fabFilesService: { signedUrlExpiresAt: (_url: string, seconds: number) => new Date(Date.now() + seconds * 1000) },
  meterCompletionBackend: (llm: unknown) => llm,
}));
vi.mock('@bike4mind/server-utils/billing/meterPlatformCompletion', () => ({
  createRequestCompletionMeter: () => vi.fn(),
}));

vi.mock('axios', () => ({ default: { get: h.axiosGet } }));

vi.mock('@bike4mind/server-utils/utils/storage/index', () => ({
  getFilesStorage: () => ({
    upload: h.storageUpload,
    getSignedUrl: h.storageGetSignedUrl,
    getMetadata: async () => ({ etag: '"etag-1"' }),
  }),
}));

// Only the image-generation call and the settings read are stubbed; checkStorageLimit and
// the error classes stay real, so the quota gate under test is the real implementation.
vi.mock('@bike4mind/utils', async importOriginal => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    getSettingsMap: vi.fn(async () => ({})),
    aiImageService: vi.fn(() => ({ generate: h.imageGenerate })),
  };
});

// Only moderateImageOrThrow is stubbed here - every other export of this barrel (image
// generation/edit, chat completion, etc.) stays real. This lets tests drive both a clean
// pass and an infrastructure failure directly, instead of only through the B4M_SELF_HOST
// bypass built into the real gate.
vi.mock('@bike4mind/services/llm/imageModerationGate', async importOriginal => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    moderateImageOrThrow: h.moderateImageOrThrow,
  };
});

import handler from '../generate-avatar';
import { BadRequestError } from '@bike4mind/utils';

const AGENT = { id: 'agent-1', userId: 'u1', name: 'Test Agent' };

// The downloaded avatar is always exactly this many bytes in these tests, so the quota
// fixtures below can be sized to cross (or stay under) the limit on the image bytes alone.
const AVATAR_IMAGE_BYTES = 500_000;
const STORAGE_LIMIT_MB = 1; // checkStorageLimit converts this to a 1,000,000-byte limit

const makeReq = (user: Record<string, unknown>) => ({
  method: 'POST',
  query: { id: 'agent-1' },
  body: {},
  user,
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
});

const makeRes = () => {
  const json = vi.fn();
  const status = vi.fn(() => ({ json }));
  const res = { json, status } as never;
  return { res, json, status };
};

const run = (user: Record<string, unknown>, res: unknown) =>
  (handler as (req: unknown, res: unknown) => Promise<void>)(makeReq(user), res);

describe('POST /api/agents/[id]/generate-avatar - storage quota', () => {
  const ORIGINAL_SELF_HOST = process.env.B4M_SELF_HOST;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.B4M_SELF_HOST = 'true';
    h.imageGenerate.mockResolvedValue(['https://provider.test/avatar.png']);
    h.agentFindById.mockResolvedValue(AGENT);
    h.agentUpdate.mockResolvedValue(AGENT);
    h.fabFileCreate.mockResolvedValue({ id: 'file-1' });
    h.storageUpload.mockResolvedValue('avatar.png');
    h.storageGetSignedUrl.mockResolvedValue('https://s3.test/avatar.png');
    h.getOperationsModel.mockResolvedValue({
      modelId: 'text-model',
      llm: {
        complete: vi.fn(
          async (_model: unknown, _messages: unknown, _opts: unknown, onToken: (t: string[]) => unknown) =>
            onToken(['A vivid portrait prompt.'])
        ),
      },
      imageModelId: 'test-image-model',
      imageModelInfo: { backend: 'openai' },
    });
    h.getEffectiveLLMApiKeys.mockResolvedValue({ openai: 'sk-test' });
    h.axiosGet.mockResolvedValue({ data: Buffer.alloc(AVATAR_IMAGE_BYTES) });
    h.moderateImageOrThrow.mockResolvedValue(undefined);
  });

  afterEach(() => {
    process.env.B4M_SELF_HOST = ORIGINAL_SELF_HOST;
  });

  it('preserves the paid-plan refusal before avatar prompt or image generation', async () => {
    const refusal = new ForbiddenError('paid plan required', { errorCode: 'model_requires_subscription' });
    vi.mocked(assertMediaModelAdmission).mockRejectedValueOnce(refusal);
    const { res } = makeRes();
    await expect(
      run({ id: 'u1', isAdmin: false, storageLimit: STORAGE_LIMIT_MB, currentStorageSize: 0 }, res)
    ).rejects.toBe(refusal);
    expect(assertMediaModelAdmission).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'u1' }),
      'test-image-model',
      true,
      undefined,
      undefined,
      { feature: 'image', viaApiKey: false }
    );
    const operations = await h.getOperationsModel.mock.results[0].value;
    expect(operations.llm.complete).not.toHaveBeenCalled();
    expect(h.storageUpload).not.toHaveBeenCalled();
    expect(reserveRequestCredits).not.toHaveBeenCalled();
  });

  it('reserves avatar credits before generation and settles the generated image', async () => {
    const { res } = makeRes();
    const req = Object.assign(
      makeReq({ id: 'u1', isAdmin: false, storageLimit: STORAGE_LIMIT_MB, currentStorageSize: 0 }),
      {
        apiKeyInfo: {
          scopes: [ApiKeyScope.WRITE_AGENTS],
          billingOwnerType: CreditHolderType.Organization,
          organizationId: 'billing-org',
        },
      }
    );
    await (handler as (req: unknown, res: unknown) => Promise<void>)(req, res);
    expect(vi.mocked(reserveRequestCredits).mock.calls[0][0].req).toBe(req);
    expect(assertMediaModelAdmission).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'u1' }),
      'test-image-model',
      true,
      'billing-org',
      undefined,
      { feature: 'image', viaApiKey: true }
    );
    expect(reserveRequestCredits).toHaveBeenCalledWith(
      expect.objectContaining({
        req: expect.objectContaining({ user: expect.objectContaining({ id: 'u1' }) }),
        requiredCredits: 50,
        featureLabel: 'avatar generation',
      })
    );
    expect(vi.mocked(reserveRequestCredits).mock.invocationCallOrder[0]).toBeLessThan(
      h.imageGenerate.mock.invocationCallOrder[0]
    );
    const reservation = await vi.mocked(reserveRequestCredits).mock.results[0].value;
    expect(reservation.settle).toHaveBeenCalledWith(
      50,
      expect.objectContaining({ type: 'image_generation_usage', model: 'test-image-model' })
    );
    expect(reservation.refund).not.toHaveBeenCalled();
    expect(h.recordImageUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'u1',
        ownerId: 'billing-org',
        ownerType: CreditHolderType.Organization,
        feature: 'image_generation',
        creditsCharged: 1,
      })
    );
  });

  it.each([ImageModels.GPT_IMAGE_1_5, ImageModels.GPT_IMAGE_2])(
    'reserves the same automatic quality it renders with %s',
    async model => {
      const operations = await h.getOperationsModel();
      h.getOperationsModel.mockResolvedValue({
        ...operations,
        imageModelId: model,
        imageModelInfo: { id: model, backend: 'openai' },
      });
      const { res } = makeRes();
      await run({ id: 'u1', isAdmin: false, storageLimit: STORAGE_LIMIT_MB, currentStorageSize: 0 }, res);
      expect(estimateImageCredits).toHaveBeenCalledWith(
        expect.objectContaining({ id: model }),
        1,
        expect.objectContaining({ quality: 'auto' })
      );
      expect(h.imageGenerate).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ model, quality: 'auto' })
      );
    }
  );

  it('refunds the avatar reservation on provider failure', async () => {
    h.imageGenerate.mockRejectedValueOnce(new Error('provider failed'));
    const { res } = makeRes();
    await run({ id: 'u1', isAdmin: false, storageLimit: STORAGE_LIMIT_MB, currentStorageSize: 0 }, res);
    const reservation = await vi.mocked(reserveRequestCredits).mock.results[0].value;
    expect(reservation.refund).toHaveBeenCalledOnce();
    expect(reservation.settle).not.toHaveBeenCalled();
  });

  it('refuses a user already over their storage quota, before uploading or creating a FabFile', async () => {
    const { res } = makeRes();
    // currentStorageSize alone (600,000) is well under the 1,000,000-byte limit; only
    // adding the 500,000-byte image pushes it over. A regression that stops forwarding
    // imageBuffer.length (e.g. checkStorageLimit(req.user!, 0)) would let this through.
    const overQuotaUser = { id: 'u1', isAdmin: false, storageLimit: STORAGE_LIMIT_MB, currentStorageSize: 600_000 };

    const err = await run(overQuotaUser, res).catch(e => e);
    expect(err).toBeInstanceOf(BadRequestError);
    expect(err.message).toMatch(/storage limit/i);

    expect(h.storageUpload).not.toHaveBeenCalled();
    expect(h.fabFileCreate).not.toHaveBeenCalled();
  });

  it('allows a user within quota through to upload and FabFile creation', async () => {
    const { res } = makeRes();
    // Headroom before the image (501,000 bytes) is only just above the 500,000-byte
    // image, so this only passes if the real image size is forwarded and compared correctly.
    const withinQuotaUser = { id: 'u1', isAdmin: false, storageLimit: STORAGE_LIMIT_MB, currentStorageSize: 499_000 };

    await run(withinQuotaUser, res);

    expect(h.storageUpload).toHaveBeenCalledTimes(1);
    expect(h.fabFileCreate).toHaveBeenCalledTimes(1);
    expect(h.getOperationsModel).toHaveBeenCalledTimes(1);
    expect(h.getOperationsModel).toHaveBeenCalledWith({ endUserId: 'u1' });
  });

  // Marked clean up front, so it records the version that covers: its own S3 event must not rescan it.
  it("records the uploaded object's ETag with the avatar's up-front verdict", async () => {
    const { res } = makeRes();
    await run({ id: 'u1', isAdmin: false, storageLimit: STORAGE_LIMIT_MB, currentStorageSize: 0 }, res);

    expect(h.fabFileCreate).toHaveBeenCalledWith(
      expect.objectContaining({ moderationStatus: 'clean', moderationETag: 'etag-1' })
    );
  });

  it('persists only the new visual leaves, pointing at the stored signed URL', async () => {
    const { res } = makeRes();
    const withinQuotaUser = { id: 'u1', isAdmin: false, storageLimit: STORAGE_LIMIT_MB, currentStorageSize: 0 };

    await run(withinQuotaUser, res);

    expect(h.agentUpdate).toHaveBeenCalledWith({
      id: 'agent-1',
      'visual.portraitUrl': 'https://s3.test/avatar.png',
      'visual.generationPrompt': 'A vivid portrait prompt.',
    });
  });

  it('surfaces a BadRequestError from image-model selection as a 400, without ever reaching the storage step', async () => {
    const { res } = makeRes();
    const anyUser = { id: 'u1', isAdmin: false, storageLimit: STORAGE_LIMIT_MB, currentStorageSize: 0 };
    // No imageModel in the request body and no operations image model configured, so the
    // route throws "No image generation model available" well before download/moderation/storage.
    h.getOperationsModel.mockResolvedValue({
      modelId: 'text-model',
      llm: { complete: vi.fn(async () => undefined) },
      imageModelId: undefined,
      imageModelInfo: undefined,
    });

    const err = await run(anyUser, res).catch(e => e);
    expect(err).toBeInstanceOf(BadRequestError);
    expect(err.message).toMatch(/no image generation model available/i);

    expect(h.axiosGet).not.toHaveBeenCalled();
    expect(h.storageUpload).not.toHaveBeenCalled();
  });

  it('fails closed on a moderation-infrastructure error instead of returning the unmoderated provider URL', async () => {
    const { res, json, status } = makeRes();
    const withinQuotaUser = { id: 'u1', isAdmin: false, storageLimit: STORAGE_LIMIT_MB, currentStorageSize: 0 };
    h.moderateImageOrThrow.mockRejectedValue(new Error('Rekognition request timed out'));

    await run(withinQuotaUser, res);

    expect(status).toHaveBeenCalledWith(500);
    expect(json).not.toHaveBeenCalledWith(expect.objectContaining({ portraitUrl: expect.anything() }));
    expect(h.storageUpload).not.toHaveBeenCalled();
    expect(h.fabFileCreate).not.toHaveBeenCalled();
    expect(h.agentUpdate).not.toHaveBeenCalled();
  });
});
