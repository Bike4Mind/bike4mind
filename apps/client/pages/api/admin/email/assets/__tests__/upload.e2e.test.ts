// @vitest-environment node
/**
 * POST /api/admin/email/assets/upload through the REAL baseApi + adminApi chain (apiKeyAuth included) and the
 * real email asset repository on an in-memory mongod. Storage, the image scanner, its budget and the audit
 * writer are stubbed at their module seams.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import { createMocks } from 'node-mocks-http';
import mongoose from 'mongoose';
import type { MongoMemoryServer } from 'mongodb-memory-server';
import {
  createMongoServer,
  MONGO_TEST_TIMEOUT_MS,
} from '../../../../../../../../packages/database/src/__test__/createMongoServer';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

const h = vi.hoisted(() => ({
  validate: vi.fn(),
  findUser: vi.fn(),
  rateLimit: vi.fn(),
  upload: vi.fn(),
  deletePermanently: vi.fn(),
  checkImage: vi.fn(),
  reserve: vi.fn(),
  audit: vi.fn(),
}));

vi.mock('@bike4mind/server-utils/utils/apiKeyTrust', () => ({
  resolveUntrustedKeyLimits: async (_owner: unknown, key: { rateLimit: unknown }) => ({
    rateLimit: key.rateLimit,
    ownerUntrusted: false,
  }),
}));
vi.mock('@bike4mind/server-utils/utils/apiKeyRateLimitCheck', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  checkApiKeyRateLimit: (...a: unknown[]) => h.rateLimit(...a),
}));
vi.mock('@bike4mind/server-utils/middlewares/rateLimit', () => ({
  rateLimit: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock('@bike4mind/services/userApiKeyService/validate', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  validateUserApiKey: (...a: unknown[]) => h.validate(...a),
}));
vi.mock('@bike4mind/database', async orig => {
  const actual = await orig<Record<string, unknown>>();
  const RealUser = actual.User as Record<string, unknown>;
  return {
    ...actual,
    connectDB: vi.fn().mockResolvedValue(undefined),
    User: Object.assign(Object.create(RealUser), {
      findById: (...a: unknown[]) => h.findUser(...a),
      updateMany: vi.fn().mockResolvedValue(undefined),
    }),
    userRepository: { findById: (...a: unknown[]) => h.findUser(...a) },
  };
});
vi.mock('@bike4mind/database/connect', () => ({ connectDB: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@bike4mind/database/models/auth/UserModel', async orig => {
  const actual = await orig<Record<string, unknown>>();
  const RealUser = actual.User as Record<string, unknown>;
  return {
    ...actual,
    User: Object.assign(Object.create(RealUser), {
      findById: (...a: unknown[]) => h.findUser(...a),
      updateMany: vi.fn().mockResolvedValue(undefined),
    }),
    userRepository: { findById: (...a: unknown[]) => h.findUser(...a) },
  };
});
vi.mock('@server/auth/auth', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  auth: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock('@bike4mind/server-utils/utils/adminAudit', () => ({ recordAdminActionFromRequest: h.audit }));
vi.mock('@bike4mind/server-utils/utils/storage/index', () => ({
  getAppFilesStorage: () => ({ upload: h.upload, deletePermanently: h.deletePermanently }),
}));
vi.mock('@bike4mind/database/infra', () => ({
  adminSettingsRepository: { getSettingsValue: vi.fn().mockResolvedValue(undefined) },
}));
vi.mock('@bike4mind/server-utils/s3/imageModerationBudget', () => ({ reserveImageModerationCalls: h.reserve }));
vi.mock('@bike4mind/server-utils/moderation/imageModerationIncidents', () => ({
  imageModerationIncidents: { record: vi.fn() },
}));
vi.mock('@bike4mind/utils/imageModeration', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/utils/imageModeration')>()),
  RekognitionImageModerationService: class {
    checkImage = h.checkImage;
  },
}));

import { ApiKeyScope } from '@bike4mind/common';
import {
  ImageModerationBlockedError,
  ModerationBudgetExceededError,
  ModerationUnavailableError,
} from '@bike4mind/utils/imageModeration';
import { EmailAsset, emailAssetRepository } from '@bike4mind/database/models/infra/email/EmailAssetModel';
import { makePng, makeWebp } from '@server/email/__fixtures__/emailImages';
import { MAX_EMAIL_IMAGE_BYTES } from '@server/email/uploadEmailAsset';
import handler, { MAX_EMAIL_IMAGE_BASE64_LENGTH } from '../upload';

const PNG_B64 = makePng().toString('base64');

function withScopes(scopes: ApiKeyScope[]) {
  h.validate.mockResolvedValue({
    isValid: true,
    keyId: 'k1',
    userId: 'user-1',
    scopes,
    rateLimit: { requestsPerMinute: 60, requestsPerDay: 1000 },
  });
}

function ownerHolds(adminPermissions: string[]) {
  h.findUser.mockResolvedValue({
    id: 'user-1',
    _id: 'user-1',
    groups: [],
    level: 'PaidUser',
    isBanned: false,
    disputePending: false,
    adminPermissions,
  });
}

async function upload(body: object, headers: Record<string, string> = {}) {
  const { req, res } = createMocks(
    {
      method: 'POST',
      url: '/api/admin/email/assets/upload',
      headers: { 'x-api-key': 'sk-test-valid-key', 'content-type': 'application/json', ...headers },
      body,
    } as never,
    { eventEmitter: EventEmitter }
  );
  await handler(req as never, res as never);
  return res;
}

let mongo: MongoMemoryServer;

beforeAll(async () => {
  mongo = await createMongoServer();
  await mongoose.connect(mongo.getUri());
  await EmailAsset.init();
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

beforeEach(async () => {
  vi.clearAllMocks();
  await EmailAsset.deleteMany({});
  withScopes([ApiKeyScope.EMAIL_CAMPAIGNS_WRITE]);
  ownerHolds(['email:manage']);
  h.rateLimit.mockResolvedValue({ allowed: true, retryAfter: undefined, headers: {} });
  h.upload.mockResolvedValue(undefined);
  h.deletePermanently.mockResolvedValue(undefined);
  h.checkImage.mockResolvedValue(undefined);
  h.reserve.mockResolvedValue(true);
  vi.stubEnv('NEXT_PUBLIC_CDN_URL', 'https://cdn.example.com/');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('POST /api/admin/email/assets/upload with an API key', () => {
  it('stores a new image (201), and the admin library lists it under its product', async () => {
    const res = await upload({ fileName: 'hero.png', product: 'newsletter', contentBase64: PNG_B64 });
    expect(res._getStatusCode()).toBe(201);
    const body = res._getJSONData();
    expect(body).toMatchObject({ deduped: false, url: expect.stringContaining('https://cdn.example.com/') });
    expect(h.upload).toHaveBeenCalledTimes(1);

    const page = await emailAssetRepository.list({ product: 'newsletter', limit: 10 });
    expect(page.items.map(a => String(a._id))).toEqual([body.id]);
    expect(page.items[0]).toMatchObject({ actor: 'apiKey', originalName: 'hero.png' });
    expect(h.audit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ details: expect.objectContaining({ actor: 'apiKey' }) })
    );
  });

  it('saves the uploading agent as the actor', async () => {
    const image = { fileName: 'hero.png', contentBase64: PNG_B64 };
    const res = await upload(image, { 'user-agent': 'b4m-mcp/hosted' });
    expect(res._getStatusCode()).toBe(201);
    expect((await emailAssetRepository.list({ limit: 10 })).items[0]).toMatchObject({ actor: 'mcp' });
  });

  it.each(['session', 'apiKey', 'mcp', 'chat', 'desktop', 'cli'])('stores the %s actor', async actor => {
    await expect(new EmailAsset({ actor }).validate(['actor'])).resolves.toBeUndefined();
  });

  it('resolves identical bytes to the same image (200, deduped) and adds the second product', async () => {
    const first = (await upload({ fileName: 'a.png', product: 'newsletter', contentBase64: PNG_B64 }))._getJSONData();
    const res = await upload({ fileName: 'b.png', product: 'launch', contentBase64: PNG_B64 });
    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toMatchObject({ id: first.id, key: first.key, deduped: true });
    expect(h.upload).toHaveBeenCalledTimes(1);
    const page = await emailAssetRepository.list({ product: 'launch', limit: 10 });
    expect(page.items[0]?.products).toEqual(expect.arrayContaining(['newsletter', 'launch']));
  });

  it('keeps one library image and deletes the extra object when identical uploads overlap', async () => {
    // Both requests must pass the initial lookup before either inserts a record.
    h.upload.mockImplementation(async () => {
      await vi.waitFor(() => expect(h.upload).toHaveBeenCalledTimes(2), { timeout: 5_000 });
    });

    const responses = await Promise.all([
      upload({ fileName: 'a.png', product: 'newsletter', contentBase64: PNG_B64 }),
      upload({ fileName: 'b.png', product: 'launch', contentBase64: PNG_B64 }),
    ]);
    const [reused, created] = responses.sort((first, second) => first._getStatusCode() - second._getStatusCode());
    expect(reused._getStatusCode()).toBe(200);
    expect(created._getStatusCode()).toBe(201);
    const winner = created._getJSONData();
    expect(reused._getJSONData()).toMatchObject({ id: winner.id, key: winner.key, deduped: true });

    const uploadedKeys = h.upload.mock.calls.map(([, key]) => key);
    expect(uploadedKeys).toContain(winner.key);
    const extraKeys = uploadedKeys.filter(key => key !== winner.key);
    expect(extraKeys).toHaveLength(1);
    expect(h.deletePermanently.mock.calls).toEqual([[extraKeys[0]]]);

    const page = await emailAssetRepository.list({ limit: 10 });
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject({
      key: winner.key,
      products: expect.arrayContaining(['newsletter', 'launch']),
    });
  });

  it('rejects a key without admin:* or email-campaigns:write (403) before any upload', async () => {
    withScopes([ApiKeyScope.AI_GENERATE]);
    const res = await upload({ fileName: 'a.png', contentBase64: PNG_B64 });
    expect(res._getStatusCode()).toBe(403);
    expect(h.checkImage).not.toHaveBeenCalled();
    expect(h.upload).not.toHaveBeenCalled();
  });

  it('rejects an email-campaigns:write key whose owner lacks email:manage (403)', async () => {
    ownerHolds([]);
    const res = await upload({ fileName: 'a.png', contentBase64: PNG_B64 });
    expect(res._getStatusCode()).toBe(403);
    expect(h.checkImage).not.toHaveBeenCalled();
  });

  it('stores an image of exactly MAX_EMAIL_IMAGE_BYTES, whose padded base64 sits exactly at the length cap (201)', async () => {
    const atCap = makePng(MAX_EMAIL_IMAGE_BYTES).toString('base64');
    expect(atCap.length).toBe(MAX_EMAIL_IMAGE_BASE64_LENGTH);
    const res = await upload({ fileName: 'a.png', contentBase64: atCap });
    expect(res._getStatusCode()).toBe(201);
    expect(res._getJSONData()).toMatchObject({ bytes: MAX_EMAIL_IMAGE_BYTES, deduped: false });
  });

  it('413s base64 one block over the length cap without decoding it', async () => {
    const fromSpy = vi.spyOn(Buffer, 'from');
    try {
      const over = await upload({ fileName: 'a.png', contentBase64: 'A'.repeat(MAX_EMAIL_IMAGE_BASE64_LENGTH + 4) });
      expect(over._getStatusCode()).toBe(413);
      expect(over._getJSONData().error).toBe('Image is larger than 1 MB');
      expect(fromSpy.mock.calls.some(([, enc]) => enc === 'base64')).toBe(false);
    } finally {
      fromSpy.mockRestore();
    }
    expect(h.checkImage).not.toHaveBeenCalled();
  });

  it('413s base64 within the length cap that decodes past MAX_EMAIL_IMAGE_BYTES', async () => {
    const res = await upload({ fileName: 'a.png', contentBase64: 'A'.repeat(MAX_EMAIL_IMAGE_BASE64_LENGTH) });
    expect(res._getStatusCode()).toBe(413);
    expect(h.checkImage).not.toHaveBeenCalled();
  });

  it.each([
    ['a data: URL prefix', `data:image/png;base64,${PNG_B64}`],
    ['junk inside the alphabet check', `${PNG_B64.slice(0, -4)}!!!!`],
    ['a length that is not a multiple of 4', `${PNG_B64}A`],
  ])('rejects %s (400) without scanning', async (_label, contentBase64) => {
    const res = await upload({ fileName: 'a.png', contentBase64 });
    expect(res._getStatusCode()).toBe(400);
    expect(h.checkImage).not.toHaveBeenCalled();
  });

  it('says why line-wrapped base64 is refused', async () => {
    const res = await upload({ fileName: 'a.png', contentBase64: `${PNG_B64.slice(0, 8)}\n${PNG_B64.slice(8)}` });
    expect(res._getStatusCode()).toBe(400);
    expect(res._getJSONData().error).toContain('line breaks');
  });

  it.each([
    ['an empty file name', { fileName: '', contentBase64: PNG_B64 }],
    ['an invalid product', { fileName: 'a.png', product: 'Not A Slug', contentBase64: PNG_B64 }],
    ['an empty product', { fileName: 'a.png', product: '', contentBase64: PNG_B64 }],
    ['no content', { fileName: 'a.png' }],
  ])('rejects %s (400)', async (_label, body) => {
    expect((await upload(body))._getStatusCode()).toBe(400);
  });

  it('rejects WebP bytes (400)', async () => {
    const res = await upload({ fileName: 'a.webp', contentBase64: makeWebp().toString('base64') });
    expect(res._getStatusCode()).toBe(400);
    expect(h.upload).not.toHaveBeenCalled();
  });

  it.each([
    ['a blocked image', new ImageModerationBlockedError([{ name: 'Explicit', confidence: 99 }]), 422],
    ['an exhausted scan budget', new ModerationBudgetExceededError(1), 429],
    ['a scanner outage', new ModerationUnavailableError(3, new Error('down'), false), 503],
  ])('maps %s to %i and stores nothing', async (_label, error, status) => {
    h.checkImage.mockRejectedValue(error);
    const res = await upload({ fileName: 'a.png', contentBase64: PNG_B64 });
    expect(res._getStatusCode()).toBe(status);
    expect(h.upload).not.toHaveBeenCalled();
    expect((await emailAssetRepository.list({ limit: 10 })).items).toHaveLength(0);
  });
});
