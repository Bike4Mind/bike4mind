import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';
import { BadRequestError, NotFoundError } from '@bike4mind/utils';

/**
 * POST /api/organizations/[id]/upload-logo. The real `verifyOrgPermission` runs here (only the repository
 * under it is mocked), so the role bar itself is pinned: an upload deletes the current logo for the
 * whole org, so only the owner, the manager or a platform admin may start one, and everyone else gets
 * the same non-enumerating 404 before anything is read or deleted.
 */

const ORG_ID = '64b7f0c2a1b2c3d4e5f60718';
const OWNER = 'owner1';
const MEMBER = 'member1';
const APPOINTED_ADMIN = 'appointed1';

const mockRefs = vi.hoisted(() => ({
  postHandler: null as null | ((req: unknown, res: unknown) => unknown),
}));

vi.mock('@server/middlewares/baseApi', () => {
  const chain = {
    post: (fn: (req: unknown, res: unknown) => unknown) => {
      mockRefs.postHandler = fn;
      return chain;
    },
  };
  return { baseApi: () => chain };
});

const repoFindById = vi.hoisted(() => vi.fn());
const orgFindById = vi.hoisted(() => vi.fn());
const orgUpdateOne = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', () => ({
  organizationRepository: { findById: repoFindById },
  Organization: { findById: orgFindById, updateOne: orgUpdateOne },
}));

const appFileFindByIdAndDelete = vi.hoisted(() => vi.fn());
const appFileCtor = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/database/content', () => {
  class AppFile {
    id = 'newfile1';
    constructor(doc: Record<string, unknown>) {
      appFileCtor(doc);
    }
    save = vi.fn(async () => undefined);
    static findByIdAndDelete = appFileFindByIdAndDelete;
  }
  return { AppFile };
});

// Mirrors withTransaction: work queued with runAfterCommit runs only once the callback resolves.
vi.mock('@bike4mind/database', () => ({
  withTransaction: async (fn: (session: unknown) => unknown) => {
    const queue = new Map<string, () => Promise<unknown>>();
    const result = await fn({ queue });
    for (const work of queue.values()) await work();
    return result;
  },
  runAfterCommit: (
    session: { queue: Map<string, () => Promise<unknown>> },
    key: string,
    work: () => Promise<unknown>
  ) => {
    session.queue.set(key, work);
    return true;
  },
}));

const storageDelete = vi.hoisted(() => vi.fn(async () => undefined));
const storageGetSignedUrl = vi.hoisted(() => vi.fn(async () => 'https://signed.example/put'));
vi.mock('@bike4mind/fab-pipeline', () => ({
  S3Storage: class {
    delete = storageDelete;
    getSignedUrl = storageGetSignedUrl;
  },
}));

vi.mock('sst', () => ({ Resource: { appFilesBucket: { name: 'bucket' } } }));
const invalidate = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('@bike4mind/server-utils/services/cdn/invalidateRouterCdn', async importActual => ({
  ...(await importActual<typeof import('@bike4mind/server-utils/services/cdn/invalidateRouterCdn')>()),
  invalidateRouterPaths: invalidate,
}));
vi.mock('@server/utils/browserUploadUrl', () => ({
  resolveBrowserAppFileUploadUrl: (_id: string, url: string) => url,
}));

const recordAdminActionFromRequest = vi.hoisted(() => vi.fn(async () => null));
vi.mock('@bike4mind/server-utils/utils/adminAudit', () => ({ recordAdminActionFromRequest }));

import '../upload-logo';

const ORG = {
  id: ORG_ID,
  userId: OWNER,
  adminUserIds: [APPOINTED_ADMIN],
  users: [{ userId: OWNER }, { userId: MEMBER }, { userId: APPOINTED_ADMIN }],
};
const sessionChain = () => ({ session: vi.fn(async () => undefined) });

const invoke = async (user: { id: string; isAdmin: boolean }, orgId = ORG_ID) => {
  const { req, res } = createMocks({
    method: 'POST',
    query: { id: orgId },
    body: { fileName: 'logo.png', mimeType: 'image/png', fileSize: 1024 },
  });
  (req as unknown as { user: unknown; logger: unknown }).user = user;
  (req as unknown as { logger: unknown }).logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn() };
  await mockRefs.postHandler!(req, res);
  return res;
};

describe('POST /api/organizations/[id]/upload-logo', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    repoFindById.mockResolvedValue(ORG);
    orgFindById.mockReturnValue({
      populate: vi.fn(async () => ({ ...ORG, name: 'Acme', logo: { id: 'oldfile1', path: 'organizations/old.png' } })),
    });
    orgUpdateOne.mockImplementation(sessionChain);
    appFileFindByIdAndDelete.mockImplementation(sessionChain);
  });

  it.each([
    ['a plain member', { id: MEMBER, isAdmin: false }],
    ['a non-member', { id: 'stranger1', isAdmin: false }],
  ])('refuses %s with a 404 and deletes nothing', async (_label, user) => {
    await expect(invoke(user)).rejects.toBeInstanceOf(NotFoundError);
    expect(repoFindById).toHaveBeenLastCalledWith(ORG_ID);
    expect(orgFindById).not.toHaveBeenCalled();
    expect(storageDelete).not.toHaveBeenCalled();
    expect(appFileFindByIdAndDelete).not.toHaveBeenCalled();
    expect(orgUpdateOne).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
    expect(recordAdminActionFromRequest).not.toHaveBeenCalled();
  });

  it.each([
    ['the owner', { id: OWNER, isAdmin: false }],
    ['a rostered org manager', { id: APPOINTED_ADMIN, isAdmin: false }],
    ['a platform admin', { id: 'admin1', isAdmin: true }],
  ])('lets %s replace the logo', async (_label, user) => {
    const res = await invoke(user);

    expect(repoFindById).toHaveBeenLastCalledWith(ORG_ID);
    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toMatchObject({ url: 'https://signed.example/put', fileId: 'newfile1' });
    expect(storageDelete).toHaveBeenCalledWith('organizations/old.png');
    expect(invalidate).toHaveBeenCalledWith(['/org-files/old.png'], expect.objectContaining({ label: 'org-logo' }));
    expect(recordAdminActionFromRequest).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'org.logo.updated',
        actorScope: 'organization',
        changes: [{ field: 'logoFileId', before: 'oldfile1', after: 'newfile1' }],
      })
    );
  });

  it('keeps the old logo and purges nothing when the transaction fails', async () => {
    storageGetSignedUrl.mockRejectedValueOnce(new Error('presign failed'));

    await expect(invoke({ id: OWNER, isAdmin: false })).rejects.toThrow('presign failed');
    expect(storageDelete).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
  });

  it('deletes the old bytes before invalidating the CDN, both after the writes', async () => {
    await invoke({ id: OWNER, isAdmin: false });

    expect(storageDelete.mock.invocationCallOrder[0]).toBeLessThan(invalidate.mock.invocationCallOrder[0]);
    expect(appFileFindByIdAndDelete.mock.invocationCallOrder[0]).toBeLessThan(
      storageDelete.mock.invocationCallOrder[0]
    );
  });

  it('answers 200 and skips the CDN purge when the post-commit delete fails', async () => {
    storageDelete.mockRejectedValueOnce(new Error('s3 down'));

    const res = await invoke({ id: OWNER, isAdmin: false });
    expect(res._getStatusCode()).toBe(200);
    expect(invalidate).not.toHaveBeenCalled();
  });

  it('invalidates nothing when the org had no logo', async () => {
    orgFindById.mockReturnValue({ populate: vi.fn(async () => ({ ...ORG, name: 'Acme', logo: null })) });

    const res = await invoke({ id: OWNER, isAdmin: false });
    expect(res._getStatusCode()).toBe(200);
    expect(invalidate).not.toHaveBeenCalled();
  });

  it('binds the declared fileSize into the presigned PUT, so S3 refuses a logo of any other length', async () => {
    const res = await invoke({ id: OWNER, isAdmin: false });

    expect(res._getStatusCode()).toBe(200);
    expect(storageGetSignedUrl).toHaveBeenCalledWith(
      expect.stringMatching(new RegExp(`^organizations/${ORG_ID}/`)),
      'put',
      {
        expiresIn: 600,
        ContentType: 'image/png',
        ContentLength: 1024,
      }
    );
    expect(appFileCtor).toHaveBeenCalledWith(expect.objectContaining({ size: 1024 }));
  });

  it('answers 404 when the org does not exist', async () => {
    repoFindById.mockResolvedValue(null);

    await expect(invoke({ id: OWNER, isAdmin: false })).rejects.toBeInstanceOf(NotFoundError);
    expect(storageDelete).not.toHaveBeenCalled();
  });

  it('rejects a malformed org id before any lookup', async () => {
    await expect(invoke({ id: OWNER, isAdmin: false }, 'not-an-id')).rejects.toBeInstanceOf(BadRequestError);
    expect(repoFindById).not.toHaveBeenCalled();
    expect(orgFindById).not.toHaveBeenCalled();
  });
});
