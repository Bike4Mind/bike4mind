// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Request, Response } from 'express';

const h = vi.hoisted(() => ({
  routes: {} as Record<string, unknown>,
  options: [] as unknown[],
  hide: vi.fn(),
  restore: vi.fn(),
  findById: vi.fn(),
  audit: vi.fn(),
}));

vi.mock('@server/middlewares/adminApi', () => ({
  adminApi: (options: unknown) => {
    h.options.push(options);
    return {
      delete: (fn: unknown) => ((h.routes.DELETE = fn), fn),
      post: (fn: unknown) => ((h.routes.POST = fn), fn),
    };
  },
}));
vi.mock('@bike4mind/server-utils/utils/adminAudit', () => ({ recordAdminActionFromRequest: h.audit }));
vi.mock('@bike4mind/database/models/infra/email/EmailAssetModel', () => ({
  emailAssetRepository: { hide: h.hide, restore: h.restore, findById: h.findById },
}));

import { EMAIL_CAMPAIGNS_MANAGE } from '@bike4mind/common';

await import('../../[id]');
await import('../restore');
type Route = (req: Request, res: Response) => Promise<unknown>;

const ID = '64b000000000000000000001';
const asset = { _id: ID, key: 'email-assets/newsletters/2026-12/a.png', originalName: 'a.png' };

const call = async (method: 'DELETE' | 'POST', id: unknown) => {
  const res = {} as Response & { statusCode: number; body: Record<string, unknown> };
  res.status = vi.fn((code: number) => ((res.statusCode = code), res)) as unknown as Response['status'];
  res.json = vi.fn((payload: Record<string, unknown>) => ((res.body = payload), res)) as unknown as Response['json'];
  await (h.routes[method] as Route)({ query: { id }, user: { id: 'admin-1' } } as unknown as Request, res);
  return res;
};

describe('email image hide and restore routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.hide.mockResolvedValue({ ...asset, hiddenAt: new Date() });
    h.findById.mockResolvedValue(asset);
    h.restore.mockResolvedValue({ ...asset, hiddenAt: null });
  });

  it('both need email-campaign manage over a session', () => {
    expect(h.options).toEqual([
      { adminPermissions: { DELETE: EMAIL_CAMPAIGNS_MANAGE }, auth: 'jwtOnly' },
      { adminPermissions: { POST: EMAIL_CAMPAIGNS_MANAGE }, auth: 'jwtOnly' },
    ]);
  });

  it('DELETE hides the image and audits it', async () => {
    const res = await call('DELETE', ID);
    expect(res.statusCode).toBe(200);
    expect(h.hide).toHaveBeenCalledWith(ID);
    expect(h.audit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'email.asset.hidden' }));
  });

  it('DELETE is a 404 for an unknown image and a 400 for a malformed id', async () => {
    h.hide.mockResolvedValue(null);
    expect((await call('DELETE', ID)).statusCode).toBe(404);
    expect((await call('DELETE', 'nope')).statusCode).toBe(400);
    expect((await call('DELETE', [ID, ID])).statusCode).toBe(400);
    expect(h.audit).not.toHaveBeenCalled();
  });

  it('POST restore un-hides and audits', async () => {
    const res = await call('POST', ID);
    expect(res.statusCode).toBe(200);
    expect(h.restore).toHaveBeenCalledWith(ID);
    expect(h.audit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'email.asset.restored' })
    );
  });

  it('POST restore is a 409 while the image is being purged and a 404 when unknown', async () => {
    h.restore.mockResolvedValue(null);
    expect((await call('POST', ID)).statusCode).toBe(409);
    h.findById.mockResolvedValue(null);
    expect((await call('POST', ID)).statusCode).toBe(404);
    expect(h.audit).not.toHaveBeenCalled();
  });
});
