// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Request, Response } from 'express';

const h = vi.hoisted(() => ({
  options: undefined as unknown,
  route: undefined as unknown,
  findById: vi.fn(),
  countDocuments: vi.fn(),
}));

vi.mock('@server/middlewares/adminApi', () => ({
  adminApi: (options: unknown) => {
    h.options = options;
    return { get: (fn: unknown) => ((h.route = fn), fn) };
  },
}));
vi.mock('@bike4mind/database/models/infra/email/EmailAssetModel', () => ({
  emailAssetRepository: { findById: h.findById },
}));
vi.mock('@bike4mind/database/models/infra/email/EmailTemplateModel', () => ({
  EmailTemplate: { countDocuments: h.countDocuments },
}));

import { EMAIL_CAMPAIGNS_READ } from '@bike4mind/common';

await import('../usage');

const ID = '64b000000000000000000001';
const KEY = 'email-assets/newsletters/2026-12/0b1c.png';

const call = async (id: unknown) => {
  const res = {} as Response & { statusCode: number; body: Record<string, unknown> };
  res.status = vi.fn((code: number) => ((res.statusCode = code), res)) as unknown as Response['status'];
  res.json = vi.fn((payload: Record<string, unknown>) => ((res.body = payload), res)) as unknown as Response['json'];
  await (h.route as (req: Request, res: Response) => Promise<unknown>)({ query: { id } } as unknown as Request, res);
  return res;
};

describe('GET /api/admin/email/assets/[id]/usage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.findById.mockResolvedValue({ _id: ID, key: KEY });
    h.countDocuments.mockResolvedValue(2);
  });

  it('needs email-campaign read over a session', () => {
    expect(h.options).toEqual({ adminPermissions: { GET: EMAIL_CAMPAIGNS_READ }, auth: 'jwtOnly' });
  });

  it('counts templates whose HTML holds the key, matched literally', async () => {
    const res = await call(ID);
    expect(res.body).toEqual({ templateCount: 2 });
    const { $regex } = h.countDocuments.mock.calls[0][0].htmlContent as { $regex: string };
    expect(new RegExp($regex).test(`<img src="https://cdn/${KEY}">`)).toBe(true);
    expect(new RegExp($regex).test(`<img src="https://cdn/${KEY.replace('.png', 'xpng')}">`)).toBe(false);
  });

  it('is a 404 for an unknown image and a 400 for a malformed id', async () => {
    h.findById.mockResolvedValue(null);
    expect((await call(ID)).statusCode).toBe(404);
    expect((await call('nope')).statusCode).toBe(400);
    expect(h.countDocuments).not.toHaveBeenCalled();
  });
});
