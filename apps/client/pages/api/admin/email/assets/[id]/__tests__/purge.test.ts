// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Request, Response } from 'express';

// The real adminApi runs over a stubbed baseApi, so the full-admin gate under test is the production one.
const h = vi.hoisted(() => ({
  guard: undefined as unknown,
  findById: vi.fn(),
  markPurging: vi.fn(),
  deletePurging: vi.fn(),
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
  emailAssetRepository: {
    findById: h.findById,
    markPurging: h.markPurging,
    deletePurging: h.deletePurging,
  },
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
const BEFORE = { _id: ID, key: KEY, originalName: 'a.png', hiddenAt: null, purgingAt: null };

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
    h.findById.mockResolvedValue(BEFORE);
    h.markPurging.mockResolvedValue(BEFORE);
    h.audit.mockResolvedValue(null);
    h.deletePermanently.mockResolvedValue(undefined);
    h.invalidate.mockResolvedValue(undefined);
    h.deletePurging.mockResolvedValue(true);
  });

  it('refuses an email-campaign manager who is not a full admin, before touching anything', async () => {
    await expect(purge(MANAGER)).rejects.toThrow('Only full administrators');
    expect(h.findById).not.toHaveBeenCalled();
    expect(h.markPurging).not.toHaveBeenCalled();
    expect(h.deletePermanently).not.toHaveBeenCalled();
  });

  it('waits for the audit before marking, then deletes the object, invalidates the CDN and deletes the record', async () => {
    const audit = Promise.withResolvers<null>();
    h.audit.mockReturnValueOnce(audit.promise);
    const result = purge(FULL_ADMIN);
    await vi.waitFor(() => expect(h.audit).toHaveBeenCalledOnce());
    expect(h.markPurging).not.toHaveBeenCalled();
    expect(h.deletePermanently).not.toHaveBeenCalled();
    audit.resolve(null);
    const res = await result;
    expect(res.statusCode).toBe(200);
    expect(h.audit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'email.asset.purged', reason: 'Uploaded by mistake' })
    );
    expect(h.deletePermanently).toHaveBeenCalledWith(KEY);
    expect(h.invalidate).toHaveBeenCalledWith(
      [`/files/${KEY}`],
      expect.objectContaining({ label: 'email-asset', requireSuccess: true })
    );
    expect(h.deletePurging).toHaveBeenCalledWith(ID);
    const order = [h.findById, h.audit, h.markPurging, h.deletePermanently, h.invalidate, h.deletePurging].map(
      fn => fn.mock.invocationCallOrder[0]
    );
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it('keeps the hidden, purging record when the storage delete fails, since versions may already be gone', async () => {
    h.deletePermanently.mockRejectedValue(new Error('storage down'));
    await expect(purge(FULL_ADMIN)).rejects.toThrow('storage down');
    expect(h.invalidate).not.toHaveBeenCalled();
    expect(h.deletePurging).not.toHaveBeenCalled();
  });

  it('keeps the hidden, purging record when a step after the object delete fails', async () => {
    h.deletePurging.mockRejectedValue(new Error('db down'));
    await expect(purge(FULL_ADMIN)).rejects.toThrow('db down');
    expect(h.deletePermanently).toHaveBeenCalled();
  });

  it('keeps the record fenced if CDN invalidation fails, then completes a later retry', async () => {
    h.invalidate.mockRejectedValueOnce(new Error('could not start invalidation'));
    await expect(purge(FULL_ADMIN)).rejects.toThrow('could not start invalidation');
    expect(h.deletePermanently).toHaveBeenCalledOnce();
    expect(h.deletePurging).not.toHaveBeenCalled();

    expect((await purge(FULL_ADMIN)).statusCode).toBe(200);
    expect(h.deletePermanently).toHaveBeenCalledTimes(2);
    expect(h.deletePurging).toHaveBeenCalledExactlyOnceWith(ID);
  });

  it('creates no purge marker when the audit write fails', async () => {
    h.audit.mockRejectedValue(new Error('audit down'));
    await expect(purge(FULL_ADMIN)).rejects.toThrow('audit down');
    expect(h.markPurging).not.toHaveBeenCalled();
    expect(h.deletePermanently).not.toHaveBeenCalled();
    expect(h.deletePurging).not.toHaveBeenCalled();
  });

  it('requires a reason, a valid id and an existing image', async () => {
    await expect(purge(FULL_ADMIN, {})).rejects.toThrow();
    expect((await purge(FULL_ADMIN, undefined, 'nope')).statusCode).toBe(400);
    h.findById.mockResolvedValue(null);
    expect((await purge(FULL_ADMIN)).statusCode).toBe(404);
    expect(h.audit).not.toHaveBeenCalled();
  });
});
