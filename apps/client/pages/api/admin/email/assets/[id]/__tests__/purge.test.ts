// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Request, Response } from 'express';

// The real adminApi runs over a stubbed baseApi, so the full-admin gate under test is the production one.
const h = vi.hoisted(() => ({
  guard: undefined as unknown,
  findById: vi.fn(),
  markPurging: vi.fn(),
  deleteById: vi.fn(),
  deletePermanently: vi.fn(),
  invalidate: vi.fn(),
  audit: vi.fn(),
}));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const chain = {
      use: (guard: unknown) => ((h.guard = guard), chain),
      post: (fn: (req: Request, res: Response) => Promise<unknown>) => async (req: Request, res: Response) => {
        (h.guard as (req: Request, res: Response, next: () => void) => void)(req, res, () => undefined);
        return fn(req, res);
      },
    };
    return chain;
  },
}));
vi.mock('@bike4mind/server-utils/utils/adminAudit', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/server-utils/utils/adminAudit')>()),
  recordAdminActionFromRequest: h.audit,
}));
vi.mock('@bike4mind/database/models/infra/email/EmailAssetModel', () => ({
  emailAssetRepository: { findById: h.findById, markPurging: h.markPurging, deleteById: h.deleteById },
}));
vi.mock('@bike4mind/server-utils/utils/storage/index', () => ({
  getAppFilesStorage: () => ({ deletePermanently: h.deletePermanently }),
}));
vi.mock('@bike4mind/server-utils/services/cdn/invalidateRouterCdn', () => ({
  appFileCdnPath: (key: string) => `/files/${key}`,
  invalidateRouterPaths: h.invalidate,
}));

const { default: handler } = await import('../purge');
const run = handler as unknown as (req: Request, res: Response) => Promise<unknown>;

const ID = '64b000000000000000000001';
const KEY = 'email-assets/newsletters/2026-12/a.png';
const FULL_ADMIN = { id: 'admin-1', isAdmin: true, adminPermissions: [] };
const MANAGER = { id: 'admin-2', isAdmin: false, adminPermissions: ['email:manage'] };

const purge = async (user: object, body: unknown = { reason: 'Uploaded by mistake' }, id: unknown = ID) => {
  const res = {} as Response & { statusCode: number; body: Record<string, unknown> };
  res.status = vi.fn((code: number) => ((res.statusCode = code), res)) as unknown as Response['status'];
  res.json = vi.fn((payload: Record<string, unknown>) => ((res.body = payload), res)) as unknown as Response['json'];
  const req = { method: 'POST', query: { id }, body, user, logger: { info: vi.fn(), warn: vi.fn() } };
  await run(req as unknown as Request, res);
  return res;
};

describe('POST /api/admin/email/assets/[id]/purge', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.findById.mockResolvedValue({ _id: ID, key: KEY, originalName: 'a.png' });
    h.audit.mockResolvedValue(null);
    h.markPurging.mockResolvedValue({ _id: ID, key: KEY });
    h.deletePermanently.mockResolvedValue(undefined);
    h.invalidate.mockResolvedValue(undefined);
    h.deleteById.mockResolvedValue(true);
  });

  it('refuses an email-campaign manager who is not a full admin, before touching anything', async () => {
    await expect(purge(MANAGER)).rejects.toThrow('Only full administrators');
    expect(h.findById).not.toHaveBeenCalled();
    expect(h.deletePermanently).not.toHaveBeenCalled();
  });

  it('audits, marks purging, deletes the object, invalidates the CDN, then deletes the record', async () => {
    const res = await purge(FULL_ADMIN);
    expect(res.statusCode).toBe(200);
    expect(h.audit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'email.asset.purged', reason: 'Uploaded by mistake' })
    );
    expect(h.deletePermanently).toHaveBeenCalledWith(KEY);
    expect(h.invalidate).toHaveBeenCalledWith([`/files/${KEY}`], expect.objectContaining({ label: 'email-asset' }));
    expect(h.deleteById).toHaveBeenCalledWith(ID);
    const order = [h.audit, h.markPurging, h.deletePermanently, h.invalidate, h.deleteById].map(
      fn => fn.mock.invocationCallOrder[0]
    );
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it('keeps the hidden, purging record when the storage delete fails', async () => {
    h.deletePermanently.mockRejectedValue(new Error('storage down'));
    await expect(purge(FULL_ADMIN)).rejects.toThrow('storage down');
    expect(h.markPurging).toHaveBeenCalledWith(ID);
    expect(h.deleteById).not.toHaveBeenCalled();
  });

  it('destroys nothing when the audit write fails', async () => {
    h.audit.mockRejectedValue(new Error('audit down'));
    await expect(purge(FULL_ADMIN)).rejects.toThrow('audit down');
    expect(h.markPurging).not.toHaveBeenCalled();
    expect(h.deletePermanently).not.toHaveBeenCalled();
    expect(h.deleteById).not.toHaveBeenCalled();
  });

  it('requires a reason, a valid id and an existing image', async () => {
    await expect(purge(FULL_ADMIN, {})).rejects.toThrow();
    expect((await purge(FULL_ADMIN, undefined, 'nope')).statusCode).toBe(400);
    h.findById.mockResolvedValue(null);
    expect((await purge(FULL_ADMIN)).statusCode).toBe(404);
    expect(h.audit).not.toHaveBeenCalled();
  });
});
