import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Request } from 'express';

const h = vi.hoisted(() => ({
  upload: vi.fn(),
  deletePermanently: vi.fn(),
  findBySha256: vi.fn(),
  reuseExisting: vi.fn(),
  create: vi.fn(),
  audit: vi.fn(),
  checkImage: vi.fn(),
  getSettingsValue: vi.fn(),
  reserve: vi.fn(),
}));

vi.mock('@bike4mind/server-utils/utils/adminAudit', () => ({ recordAdminActionFromRequest: h.audit }));
vi.mock('@bike4mind/server-utils/utils/storage/index', () => ({
  getAppFilesStorage: () => ({ upload: h.upload, deletePermanently: h.deletePermanently }),
}));
vi.mock('@bike4mind/database/models/infra/email/EmailAssetModel', () => ({
  emailAssetRepository: { findBySha256: h.findBySha256, reuseExisting: h.reuseExisting, create: h.create },
}));
vi.mock('@bike4mind/database/infra', () => ({ adminSettingsRepository: { getSettingsValue: h.getSettingsValue } }));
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

import {
  ImageModerationBlockedError,
  ModerationBudgetExceededError,
  ModerationUnavailableError,
  UnsupportedImageFormatError,
} from '@bike4mind/utils/imageModeration';
import { makeJpeg, makePng, makeWebp } from '@server/email/__fixtures__/emailImages';
import { parseOriginalName, uploadEmailAsset, type UploadEmailAssetInput } from './uploadEmailAsset';

const PNG = makePng();

const req = () =>
  ({
    user: { id: 'owner-1' },
    logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
  }) as unknown as Request;

const upload = (input: Partial<UploadEmailAssetInput> = {}) =>
  uploadEmailAsset(req(), { body: PNG, originalName: null, actor: 'apiKey', ...input });

describe('uploadEmailAsset', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.upload.mockResolvedValue(undefined);
    h.deletePermanently.mockResolvedValue(undefined);
    h.findBySha256.mockResolvedValue(null);
    h.create.mockImplementation(async (input: Record<string, unknown>) => ({ _id: 'asset-new', ...input }));
    h.checkImage.mockResolvedValue(undefined);
    h.getSettingsValue.mockResolvedValue(undefined);
    h.reserve.mockResolvedValue(true);
  });

  it('persists the caller actor and records it in the audit details', async () => {
    const result = await upload({ product: 'newsletter' });
    expect(result).toMatchObject({ ok: true, deduped: false });
    expect(h.create).toHaveBeenCalledWith(
      expect.objectContaining({ actor: 'apiKey', uploadedBy: 'owner-1', products: ['newsletter'] })
    );
    expect(h.audit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'email.asset.uploaded',
        details: expect.objectContaining({ actor: 'apiKey', deduped: false, product: 'newsletter' }),
      })
    );
  });

  it('lets the sniffed bytes decide when no type is declared', async () => {
    expect(await upload({ body: makeJpeg() })).toMatchObject({ ok: true });
    expect(h.upload).toHaveBeenCalledWith(expect.any(Buffer), expect.stringMatching(/\.jpg$/), expect.anything());
  });

  it('rejects WebP and unrecognised bytes when no type is declared', async () => {
    for (const body of [makeWebp(), Buffer.from('not an image')]) {
      expect(await upload({ body })).toEqual({
        ok: false,
        status: 400,
        error: 'File contents do not match a PNG, JPEG or GIF image',
      });
    }
    expect(h.checkImage).not.toHaveBeenCalled();
  });

  it('rejects a declared type the bytes do not match', async () => {
    expect(await upload({ declaredMime: 'image/jpeg' })).toMatchObject({ ok: false, status: 400 });
  });

  it('rejects an empty body before sniffing', async () => {
    expect(await upload({ body: Buffer.alloc(0) })).toEqual({ ok: false, status: 400, error: 'Empty upload' });
  });

  it.each([
    [new ImageModerationBlockedError([]), 422],
    [new UnsupportedImageFormatError('too big'), 400],
    [new ModerationBudgetExceededError(1), 429],
    [new ModerationUnavailableError(1, new Error('down'), false), 503],
    [new Error('boom'), 503],
  ])('maps a moderation failure (%s) to %i and stores nothing', async (error, status) => {
    h.checkImage.mockRejectedValue(error);
    expect(await upload()).toMatchObject({ ok: false, status });
    expect(h.upload).not.toHaveBeenCalled();
    expect(h.create).not.toHaveBeenCalled();
  });

  it('returns the existing image for identical bytes', async () => {
    const existing = { _id: 'asset-1', key: 'email-assets/x.png', bytes: PNG.length };
    h.findBySha256.mockResolvedValue(existing);
    h.reuseExisting.mockResolvedValue(existing);
    expect(await upload({ product: 'newsletter' })).toMatchObject({ ok: true, deduped: true, asset: existing });
    expect(h.reuseExisting).toHaveBeenCalledWith('asset-1', 'newsletter');
    expect(h.upload).not.toHaveBeenCalled();
  });

  it('reports 409 while the matching image is being purged', async () => {
    h.findBySha256.mockResolvedValue({ _id: 'asset-1', key: 'k', purgingAt: new Date() });
    expect(await upload()).toMatchObject({ ok: false, status: 409 });
  });

  it('asks for a retry when the duplicate-key winner is gone before the lookup', async () => {
    h.create.mockRejectedValue(Object.assign(new Error('E11000 duplicate key'), { code: 11000 }));
    expect(await upload()).toEqual({
      ok: false,
      status: 409,
      error: 'The image library changed during upload. Try uploading again.',
    });
  });
});

describe('parseOriginalName', () => {
  it('keeps the base name, strips control characters, and nulls empty or non-string input', () => {
    expect(parseOriginalName('C:\\uploads\\hero\u0007.png')).toBe('hero.png');
    expect(parseOriginalName('   ')).toBeNull();
    expect(parseOriginalName(undefined)).toBeNull();
    expect(parseOriginalName(['a.png'])).toBeNull();
  });
});
