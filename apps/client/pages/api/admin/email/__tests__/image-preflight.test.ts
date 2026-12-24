// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Request, Response } from 'express';
import { EMAIL_CAMPAIGNS_MANAGE } from '@bike4mind/common';
import { BadRequestError } from '@bike4mind/server-utils/utils/errors';

const h = vi.hoisted(() => ({
  preflight: vi.fn(),
  adminOptions: undefined as unknown,
}));

vi.mock('@server/middlewares/adminApi', () => ({
  adminApi: (options: unknown) => {
    h.adminOptions = options;
    return { post: (fn: unknown) => fn };
  },
}));
vi.mock('@server/email/emailImagePreflight', () => ({ preflightEmailImages: h.preflight }));

const { default: handler, config, MAX_PREFLIGHT_HTML_CHARS } = await import('../image-preflight');
const run = handler as unknown as (req: Request, res: Response) => Promise<unknown>;

const call = async (body: unknown) => {
  const res = { json: vi.fn() } as unknown as Response & { json: ReturnType<typeof vi.fn> };
  await run({ body } as Request, res);
  return res;
};

describe('POST /api/admin/email/image-preflight', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('is POST-only and requires the same email-campaign manager permission as the upload route', () => {
    expect(h.adminOptions).toMatchObject({ adminPermissions: { POST: EMAIL_CAMPAIGNS_MANAGE }, auth: 'jwtOnly' });
    expect(Object.keys((h.adminOptions as { adminPermissions: object }).adminPermissions)).toEqual(['POST']);
    expect(h.adminOptions).not.toHaveProperty('requiredScopes');
  });

  it('lets the largest multibyte html through the body parser so the schema decides', async () => {
    const html = '\u4e00'.repeat(MAX_PREFLIGHT_HTML_CHARS);
    const limitKb = /^(\d+)kb$/.exec(config.api.bodyParser.sizeLimit)?.[1];
    expect(limitKb).toBeDefined();
    expect(Buffer.byteLength(JSON.stringify({ html }), 'utf8')).toBeLessThanOrEqual(Number(limitKb) * 1024);

    h.preflight.mockResolvedValue({ ok: true, results: [] });
    await call({ html });
    expect(h.preflight).toHaveBeenCalledWith(html);
  });

  it('returns the preflight result for the submitted html', async () => {
    const result = {
      ok: false,
      results: [{ src: 'https://example.com/x.png', ok: false, reason: 'host-not-allowed' }],
    };
    h.preflight.mockResolvedValue(result);
    const res = await call({ html: '<img src="https://example.com/x.png">' });
    expect(h.preflight).toHaveBeenCalledWith('<img src="https://example.com/x.png">');
    expect(res.json).toHaveBeenCalledWith(result);
  });

  it.each([
    ['missing html', {}],
    ['empty html', { html: '' }],
    ['non-string html', { html: 42 }],
    ['oversize html', { html: 'x'.repeat(MAX_PREFLIGHT_HTML_CHARS + 1) }],
  ])('rejects %s with a 400', async (_label, body) => {
    await expect(call(body)).rejects.toBeInstanceOf(BadRequestError);
    expect(h.preflight).not.toHaveBeenCalled();
  });
});
