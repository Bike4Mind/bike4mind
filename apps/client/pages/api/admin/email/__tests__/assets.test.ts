// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Request, Response } from 'express';

const h = vi.hoisted(() => ({
  upload: vi.fn(),
  audit: vi.fn(),
  adminOptions: undefined as unknown,
  routes: {} as Record<string, unknown>,
}));

vi.mock('@server/middlewares/adminApi', () => ({
  adminApi: (options: unknown) => {
    h.adminOptions = options;
    return { post: (fn: unknown) => ((h.routes.POST = fn), fn) };
  },
}));
vi.mock('@bike4mind/server-utils/utils/adminAudit', () => ({ recordAdminActionFromRequest: h.audit }));
vi.mock('@bike4mind/server-utils/utils/storage/index', () => ({ getAppFilesStorage: () => ({ upload: h.upload }) }));

import { makeJpeg, makePng } from '@server/email/__fixtures__/emailImages';

const { default: handler, MAX_EMAIL_IMAGE_BYTES } = await import('../assets');
const run = handler as unknown as (req: Request, res: Response) => Promise<unknown>;

const PNG = makePng();
const JPEG = makeJpeg();

const makeRes = () => {
  const res = {} as Response & { statusCode: number; body: Record<string, unknown> };
  res.status = vi.fn((code: number) => ((res.statusCode = code), res)) as unknown as Response['status'];
  res.json = vi.fn((payload: Record<string, unknown>) => ((res.body = payload), res)) as unknown as Response['json'];
  return res;
};

const makeReq = (contentType: string | undefined, chunks: Buffer[]) =>
  ({
    headers: contentType === undefined ? {} : { 'content-type': contentType },
    user: { id: 'admin-1' },
    logger: { info: vi.fn() },
    destroy: vi.fn(),
    async *[Symbol.asyncIterator]() {
      for (const c of chunks) yield c;
    },
  }) as unknown as Request & { destroy: ReturnType<typeof vi.fn> };

const post = async (contentType: string | undefined, chunks: Buffer[]) => {
  const req = makeReq(contentType, chunks);
  const res = makeRes();
  await run(req, res);
  return { req, res };
};

describe('POST /api/admin/email/assets', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.upload.mockResolvedValue(undefined);
    process.env.NEXT_PUBLIC_CDN_URL = 'https://cdn.example.com/';
  });
  afterEach(() => {
    delete process.env.NEXT_PUBLIC_CDN_URL;
    delete process.env.APP_URL;
  });

  it('is POST-only and requires settings:manage', () => {
    expect(h.adminOptions).toMatchObject({ adminPermissions: { POST: 'settings:manage' }, auth: 'jwtOnly' });
    expect(Object.keys((h.adminOptions as { adminPermissions: object }).adminPermissions)).toEqual(['POST']);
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
});
