// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Request, Response } from 'express';
import { createHash } from 'crypto';

const h = vi.hoisted(() => ({
  upload: vi.fn(),
  deletePermanently: vi.fn(),
  finishPurge: vi.fn(),
  findBySha256: vi.fn(),
  reuseExisting: vi.fn(),
  create: vi.fn(),
  audit: vi.fn(),
  adminOptions: undefined as unknown,
  routes: {} as Record<string, unknown>,
  checkImage: vi.fn(),
  getSettingsValue: vi.fn(),
  reserve: vi.fn(),
  record: vi.fn(),
  serviceArgs: [] as unknown[],
}));

vi.mock('@server/middlewares/adminApi', () => ({
  adminApi: (options: unknown) => {
    h.adminOptions = options;
    const chain = {
      get: (fn: unknown) => ((h.routes.GET = fn), chain),
      post: (fn: unknown) => ((h.routes.POST = fn), fn),
    };
    return chain;
  },
}));
vi.mock('@bike4mind/server-utils/utils/adminAudit', () => ({ recordAdminActionFromRequest: h.audit }));
vi.mock('@bike4mind/server-utils/utils/storage/index', () => ({
  getAppFilesStorage: () => ({ upload: h.upload, deletePermanently: h.deletePermanently }),
}));
vi.mock('@bike4mind/database/models/infra/email/EmailAssetModel', () => ({
  emailAssetRepository: { findBySha256: h.findBySha256, reuseExisting: h.reuseExisting, create: h.create },
}));
vi.mock('@server/email/emailAssetPurge', async importOriginal => ({
  ...(await importOriginal<typeof import('@server/email/emailAssetPurge')>()),
  finishEmailAssetPurge: h.finishPurge,
}));
vi.mock('@bike4mind/database/infra', () => ({ adminSettingsRepository: { getSettingsValue: h.getSettingsValue } }));
vi.mock('@bike4mind/server-utils/s3/imageModerationBudget', () => ({ reserveImageModerationCalls: h.reserve }));
vi.mock('@bike4mind/server-utils/moderation/imageModerationIncidents', () => ({
  imageModerationIncidents: { record: h.record },
}));
vi.mock('@bike4mind/utils/imageModeration', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/utils/imageModeration')>()),
  RekognitionImageModerationService: class {
    constructor(...args: unknown[]) {
      h.serviceArgs = args;
    }
    checkImage = h.checkImage;
  },
}));

import { EMAIL_CAMPAIGNS_MANAGE, EMAIL_CAMPAIGNS_READ } from '@bike4mind/common';
import {
  ImageModerationBlockedError,
  ModerationBudgetExceededError,
  ModerationUnavailableError,
  UnsupportedImageFormatError,
} from '@bike4mind/utils/imageModeration';
import { EMAIL_IMAGE_WARN_BYTES } from '@server/email/emailAssetImage';
import { EMAIL_ASSET_PURGE_STALE_MS } from '@server/email/emailAssetPurge';
import { makeAnimatedWebp, makeJpeg, makePng, makeWebp } from '@server/email/__fixtures__/emailImages';

const { default: handler, MAX_EMAIL_IMAGE_BYTES, EMAIL_IMAGE_SCAN_DEADLINE_MS } = await import('../assets');
const run = handler as unknown as (req: Request, res: Response) => Promise<unknown>;

const PNG = makePng();
const JPEG = makeJpeg();

const makeRes = () => {
  const res = {} as Response & { statusCode: number; body: Record<string, unknown> };
  res.status = vi.fn((code: number) => ((res.statusCode = code), res)) as unknown as Response['status'];
  res.json = vi.fn((payload: Record<string, unknown>) => ((res.body = payload), res)) as unknown as Response['json'];
  return res;
};

const makeReq = (contentType: string | undefined, chunks: Buffer[], query: Record<string, unknown> = {}) =>
  ({
    query,
    headers: contentType === undefined ? {} : { 'content-type': contentType },
    user: { id: 'admin-1' },
    logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
    destroy: vi.fn(),
    async *[Symbol.asyncIterator]() {
      for (const c of chunks) yield c;
    },
  }) as unknown as Request & { destroy: ReturnType<typeof vi.fn> };

const post = async (contentType: string | undefined, chunks: Buffer[], query?: Record<string, unknown>) => {
  const req = makeReq(contentType, chunks, query);
  const res = makeRes();
  await run(req, res);
  return { req, res };
};

describe('POST /api/admin/email/assets', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.upload.mockResolvedValue(undefined);
    h.deletePermanently.mockResolvedValue(undefined);
    h.findBySha256.mockResolvedValue(null);
    h.reuseExisting.mockResolvedValue(null);
    h.create.mockImplementation(async (input: Record<string, unknown>) => ({ _id: 'asset-new', ...input }));
    h.checkImage.mockResolvedValue(undefined);
    h.getSettingsValue.mockResolvedValue(undefined);
    h.reserve.mockResolvedValue(true);
    process.env.NEXT_PUBLIC_CDN_URL = 'https://cdn.example.com/';
  });
  afterEach(() => {
    delete process.env.NEXT_PUBLIC_CDN_URL;
    delete process.env.APP_URL;
    delete process.env.B4M_SELF_HOST;
  });

  it('is JWT-only: listing needs email-campaign read, uploading needs manage', () => {
    expect(h.adminOptions).toMatchObject({
      adminPermissions: { GET: EMAIL_CAMPAIGNS_READ, POST: EMAIL_CAMPAIGNS_MANAGE },
      auth: 'jwtOnly',
    });
    expect(Object.keys((h.adminOptions as { adminPermissions: object }).adminPermissions)).toEqual(['GET', 'POST']);
    expect(h.adminOptions).not.toHaveProperty('requiredScopes');
  });

  it('stores a PNG under a server-built key with the sniffed type and cache headers', async () => {
    const { res } = await post('image/png', [PNG]);
    expect(res.statusCode).toBe(200);
    const key = res.body.key as string;
    expect(key).toMatch(/^email-assets\/newsletters\/\d{4}-\d{2}\/[0-9a-f-]{36}\.png$/);
    expect(res.body.url).toBe(`https://cdn.example.com/${key}`);
    expect(h.upload).toHaveBeenCalledWith(PNG, key, {
      ContentType: 'image/png',
      ContentLength: PNG.length,
      CacheControl: 'public, max-age=31536000, immutable',
    });
    expect(h.audit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'email.asset.uploaded', target: expect.objectContaining({ id: key }) })
    );
    expect(res.body).toMatchObject({ bytes: PNG.length, sizeWarning: false });
  });

  it('records who uploaded: a person in the console, or Desktop', async () => {
    await post('image/png', [PNG]);
    expect(h.create).toHaveBeenLastCalledWith(expect.objectContaining({ actor: 'session' }));

    const req = makeReq('image/png', [PNG]);
    req.headers['user-agent'] = 'b4m-desktop/1.0.0';
    await run(req, makeRes());
    expect(h.create).toHaveBeenLastCalledWith(expect.objectContaining({ actor: 'desktop' }));
  });

  it('accepts a declared type with parameters and returns an absolute URL for a relative CDN base', async () => {
    process.env.NEXT_PUBLIC_CDN_URL = '/api/app-files/serve';
    process.env.APP_URL = 'https://app.example.com';
    const { res } = await post('image/jpeg; charset=binary', [JPEG]);
    expect(res.statusCode).toBe(200);
    expect(res.body.url).toBe(`https://app.example.com/api/app-files/serve/${res.body.key as string}`);
    expect(res.body.key).toMatch(/\.jpg$/);
  });

  it.each([['image/svg+xml'], ['text/plain'], ['application/octet-stream'], [undefined]])(
    'rejects declared type %s before reading the body',
    async contentType => {
      const { res } = await post(contentType, [PNG]);
      expect(res.statusCode).toBe(400);
      expect(h.upload).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['JPEG bytes declared as PNG', JPEG],
    ['SVG markup declared as PNG', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')],
    ['text declared as PNG', Buffer.from('not an image at all')],
  ])('rejects %s', async (_name, bytes) => {
    const { res } = await post('image/png', [bytes]);
    expect(res.statusCode).toBe(400);
    expect(h.upload).not.toHaveBeenCalled();
  });

  it('rejects a PNG with a whole signature but cut-short image data', async () => {
    const { res } = await post('image/png', [PNG.subarray(0, PNG.length - 20)]);
    expect(res.statusCode).toBe(400);
    expect(res.body.error).toBe('Image file is incomplete or corrupt');
    expect(h.upload).not.toHaveBeenCalled();
  });

  it('rejects an empty body', async () => {
    const { res } = await post('image/png', []);
    expect(res.statusCode).toBe(400);
    expect(h.upload).not.toHaveBeenCalled();
  });

  it('accepts exactly 1 MiB and 413s one byte over, mid-stream', async () => {
    const exact = makePng(MAX_EMAIL_IMAGE_BYTES);
    expect(exact.length).toBe(MAX_EMAIL_IMAGE_BYTES);
    expect((await post('image/png', [exact])).res.statusCode).toBe(200);

    vi.clearAllMocks();
    const { req, res } = await post('image/png', [exact, Buffer.alloc(1)]);
    expect(res.statusCode).toBe(413);
    expect(req.destroy).toHaveBeenCalled();
    expect(h.upload).not.toHaveBeenCalled();
  });

  it('rejects a declared WebP before reading the body', async () => {
    const { res } = await post('image/webp', [makeWebp()]);
    expect(res.statusCode).toBe(400);
    expect(res.body.error).toBe('Only PNG, JPEG and GIF images are accepted');
    expect(h.upload).not.toHaveBeenCalled();
  });

  it.each([
    ['static WebP', makeWebp()],
    ['animated WebP', makeAnimatedWebp()],
  ])('rejects %s bytes declared as PNG', async (_name, bytes) => {
    const { res } = await post('image/png', [bytes]);
    expect(res.statusCode).toBe(400);
    expect(res.body.error).toBe('File contents do not match a PNG, JPEG or GIF image');
    expect(h.checkImage).not.toHaveBeenCalled();
  });

  it('scans the sniffed bytes with the per-user detector budget before storing', async () => {
    const { req, res } = await post('image/png', [PNG]);
    expect(res.statusCode).toBe(200);
    expect(h.checkImage).toHaveBeenCalledWith(PNG, 'image/png', expect.any(Object));
    const { reserveDetectorCalls } = h.checkImage.mock.calls[0][2] as { reserveDetectorCalls: (n: number) => unknown };
    await reserveDetectorCalls(2);
    expect(h.reserve).toHaveBeenCalledWith(req.user, 2);
    expect(h.checkImage.mock.invocationCallOrder[0]).toBeLessThan(h.upload.mock.invocationCallOrder[0]);
  });

  it('bounds the scan well inside the 60 s server Lambda timeout', async () => {
    await post('image/png', [PNG]);
    expect(h.serviceArgs[2]).toEqual({ deadlineMs: EMAIL_IMAGE_SCAN_DEADLINE_MS });
    expect(EMAIL_IMAGE_SCAN_DEADLINE_MS).toBeLessThanOrEqual(45_000);
  });

  it('422s a blocked image without storing, auditing or returning a URL, and records the incident', async () => {
    h.checkImage.mockRejectedValue(new ImageModerationBlockedError([{ name: 'Explicit', confidence: 99 }]));
    const { res } = await post('image/png', [PNG]);
    expect(res.statusCode).toBe(422);
    expect(res.body).not.toHaveProperty('url');
    expect(h.upload).not.toHaveBeenCalled();
    expect(h.audit).not.toHaveBeenCalled();
    expect(h.record).toHaveBeenCalledWith(expect.objectContaining({ userId: 'admin-1', surface: 'upload' }));
  });

  it('400s an image the scanner refuses, naming size rather than format, without storing', async () => {
    h.checkImage.mockRejectedValue(new UnsupportedImageFormatError('image/png'));
    const { res } = await post('image/png', [PNG]);
    expect(res.statusCode).toBe(400);
    expect(res.body.error).toMatch(/smaller image/);
    expect(res.body.error).not.toMatch(/format/);
    expect(h.upload).not.toHaveBeenCalled();
  });

  it('429s with an allowance message when the detector budget is spent, without storing or auditing', async () => {
    h.checkImage.mockRejectedValue(new ModerationBudgetExceededError(1));
    const { res } = await post('image/png', [PNG]);
    expect(res.statusCode).toBe(429);
    expect(res.body.error).toMatch(/daily image scanning allowance/);
    expect(h.upload).not.toHaveBeenCalled();
    expect(h.audit).not.toHaveBeenCalled();
  });

  it.each([
    ['scanner unavailable', () => new ModerationUnavailableError(3, new Error('down'), false)],
    ['an unexpected error', () => new Error('boom')],
  ])('fails closed with 503 when %s, without storing or auditing', async (_name, makeErr) => {
    h.checkImage.mockRejectedValue(makeErr());
    const { req, res } = await post('image/png', [PNG]);
    expect(res.statusCode).toBe(503);
    expect(res.body.error).toBe("Images can't be checked right now. Try again in a few minutes.");
    expect(h.upload).not.toHaveBeenCalled();
    expect(h.audit).not.toHaveBeenCalled();
    expect(req.logger.error).toHaveBeenCalled();
  });

  it('skips the scan when ImageModerationEnabled is false', async () => {
    h.getSettingsValue.mockResolvedValue(false);
    const { res } = await post('image/png', [PNG]);
    expect(h.getSettingsValue).toHaveBeenCalledWith('ImageModerationEnabled');
    expect(h.checkImage).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(200);
  });

  it('skips the scan on self-host', async () => {
    process.env.B4M_SELF_HOST = 'true';
    const { res } = await post('image/png', [PNG]);
    expect(h.checkImage).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(200);
  });

  it('flags sizeWarning only above EMAIL_IMAGE_WARN_BYTES', async () => {
    const atLimit = makePng(EMAIL_IMAGE_WARN_BYTES);
    expect((await post('image/png', [atLimit])).res.body).toMatchObject({
      bytes: EMAIL_IMAGE_WARN_BYTES,
      sizeWarning: false,
    });
    const over = makePng(EMAIL_IMAGE_WARN_BYTES + 1);
    expect((await post('image/png', [over])).res.body).toMatchObject({
      bytes: EMAIL_IMAGE_WARN_BYTES + 1,
      sizeWarning: true,
    });
  });

  describe('library record and dedupe', () => {
    const existing = (overrides: Record<string, unknown> = {}) => ({
      _id: 'asset-1',
      key: 'email-assets/newsletters/2026-01/old.png',
      bytes: PNG.length,
      width: 1,
      height: 1,
      purgingAt: null,
      ...overrides,
    });

    it('writes a record with the sha256, dimensions, name and product after storing the object', async () => {
      const { res } = await post('image/png', [PNG], { product: 'notebooks', name: 'C:\\shots\\hero\u0007.png' });
      expect(res.statusCode).toBe(200);
      const key = res.body.key as string;
      expect(h.create).toHaveBeenCalledWith(
        expect.objectContaining({
          sha256: createHash('sha256').update(PNG).digest('hex'),
          key,
          contentType: 'image/png',
          width: 1,
          height: 1,
          products: ['notebooks'],
          originalName: 'hero.png',
          uploadedBy: 'admin-1',
          actor: 'session',
        })
      );
      expect(h.upload.mock.invocationCallOrder[0]).toBeLessThan(h.create.mock.invocationCallOrder[0]);
      expect(res.body).toMatchObject({ id: 'asset-new', width: 1, height: 1, deduped: false });
    });

    it('stores an untagged image with no name when neither param is given', async () => {
      await post('image/png', [PNG]);
      expect(h.create).toHaveBeenCalledWith(expect.objectContaining({ products: [], originalName: null }));
    });

    it('reuses the existing image for identical bytes: same key and URL, tag added, no new object', async () => {
      h.findBySha256.mockResolvedValue(existing({ hiddenAt: new Date() }));
      h.reuseExisting.mockResolvedValue(existing({ products: ['notebooks'], hiddenAt: null }));
      const { res } = await post('image/png', [PNG], { product: 'notebooks' });
      expect(res.statusCode).toBe(200);
      expect(h.reuseExisting).toHaveBeenCalledWith('asset-1', 'notebooks');
      expect(h.upload).not.toHaveBeenCalled();
      expect(h.create).not.toHaveBeenCalled();
      expect(res.body).toMatchObject({
        id: 'asset-1',
        key: 'email-assets/newsletters/2026-01/old.png',
        url: 'https://cdn.example.com/email-assets/newsletters/2026-01/old.png',
        deduped: true,
      });
      expect(h.audit).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ details: expect.objectContaining({ deduped: true, product: 'notebooks' }) })
      );
    });

    it('409s an image that is being deleted, without storing anything', async () => {
      h.findBySha256.mockResolvedValue(existing({ purgingAt: new Date() }));
      const { res } = await post('image/png', [PNG]);
      expect(res.statusCode).toBe(409);
      expect(h.finishPurge).not.toHaveBeenCalled();
      expect(h.reuseExisting).not.toHaveBeenCalled();
      expect(h.upload).not.toHaveBeenCalled();
    });

    it('finishes a purge that stopped partway, then stores the bytes as a new image', async () => {
      const stale = existing({ purgingAt: new Date(Date.now() - EMAIL_ASSET_PURGE_STALE_MS - 1000) });
      h.findBySha256.mockResolvedValue(stale);
      h.finishPurge.mockResolvedValue(undefined);
      const { res } = await post('image/png', [PNG]);
      expect(res.statusCode).toBe(200);
      expect(h.finishPurge).toHaveBeenCalledWith(stale, expect.anything());
      expect(h.reuseExisting).not.toHaveBeenCalled();
      expect(h.upload).toHaveBeenCalledTimes(1);
      expect(h.create).toHaveBeenCalledTimes(1);
      expect(h.finishPurge.mock.invocationCallOrder[0]).toBeLessThan(h.upload.mock.invocationCallOrder[0]);
    });

    it('409s when the image starts purging between the lookup and the reuse', async () => {
      h.findBySha256.mockResolvedValue(existing());
      h.reuseExisting.mockResolvedValue(null);
      const { res } = await post('image/png', [PNG]);
      expect(res.statusCode).toBe(409);
      expect(h.upload).not.toHaveBeenCalled();
    });

    it('on losing the unique-index race, deletes its own object and returns the winner', async () => {
      h.create.mockRejectedValue(Object.assign(new Error('E11000 duplicate key'), { code: 11000 }));
      h.findBySha256.mockResolvedValueOnce(null).mockResolvedValueOnce(existing());
      h.reuseExisting.mockResolvedValue(existing());
      const { res } = await post('image/png', [PNG]);
      const ownKey = h.upload.mock.calls[0][1] as string;
      expect(h.deletePermanently).toHaveBeenCalledWith(ownKey);
      expect(res.statusCode).toBe(200);
      expect(res.body).toMatchObject({ id: 'asset-1', key: 'email-assets/newsletters/2026-01/old.png', deduped: true });
    });

    it('asks for a retry if the winning record is deleted before the duplicate lookup', async () => {
      h.create.mockRejectedValue(Object.assign(new Error('E11000 duplicate key'), { code: 11000 }));
      h.findBySha256.mockResolvedValue(null);
      const { res } = await post('image/png', [PNG]);
      expect(res.statusCode).toBe(409);
      expect(h.deletePermanently).toHaveBeenCalledWith(h.upload.mock.calls[0][1]);
    });

    it('still returns the winner when deleting its own duplicate object fails', async () => {
      h.create.mockRejectedValue(Object.assign(new Error('E11000 duplicate key'), { code: 11000 }));
      h.deletePermanently.mockRejectedValue(new Error('s3 down'));
      h.findBySha256.mockResolvedValueOnce(null).mockResolvedValueOnce(existing());
      h.reuseExisting.mockResolvedValue(existing());
      const { req, res } = await post('image/png', [PNG]);
      expect(res.statusCode).toBe(200);
      expect(req.logger.warn).toHaveBeenCalled();
    });

    it('rethrows a record write failure that is not a duplicate key', async () => {
      h.create.mockRejectedValue(new Error('db down'));
      await expect(post('image/png', [PNG])).rejects.toThrow('db down');
      expect(h.deletePermanently).not.toHaveBeenCalled();
    });

    it('writes no object and no record when moderation is unavailable', async () => {
      h.checkImage.mockRejectedValue(new ModerationUnavailableError(3, new Error('down'), false));
      const { res } = await post('image/png', [PNG]);
      expect(res.statusCode).toBe(503);
      expect(h.upload).not.toHaveBeenCalled();
      expect(h.create).not.toHaveBeenCalled();
      expect(h.findBySha256).not.toHaveBeenCalled();
    });

    it.each([[''], ['Bad'], ['has space'], [['a', 'b']]])('400s product %j before moderation', async product => {
      const { res } = await post('image/png', [PNG], { product });
      expect(res.statusCode).toBe(400);
      expect(res.body.error).toBe('Invalid product');
      expect(h.checkImage).not.toHaveBeenCalled();
      expect(h.upload).not.toHaveBeenCalled();
    });

    it('caps the original name at 255 characters', async () => {
      await post('image/png', [PNG], { name: `${'a'.repeat(300)}.png` });
      expect((h.create.mock.calls[0][0] as { originalName: string }).originalName).toHaveLength(255);
    });
  });
});
