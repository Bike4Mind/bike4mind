import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';

/**
 * Route tests for DELETE /api/publish/annotations/[publicId]/[id]: who may remove someone else's
 * comment. On an org-tier page that is the owner only while they are still an org member, or an
 * org manager (publicationControl.mayManagePublication).
 */

const { mocks } = vi.hoisted(() => ({
  mocks: { annotation: vi.fn(), artifact: vi.fn(), org: vi.fn(), softDelete: vi.fn() },
}));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const h: Record<string, (req: unknown, res: unknown) => unknown> = {};
    const chain = Object.assign(
      (req: unknown, res: unknown) => h[(req as { method?: string }).method ?? 'GET']?.(req, res),
      {
        use: () => chain,
        patch: (fn: (req: unknown, res: unknown) => unknown) => ((h.PATCH = fn), chain),
        delete: (fn: (req: unknown, res: unknown) => unknown) => ((h.DELETE = fn), chain),
      }
    );
    return chain;
  },
}));
vi.mock('@server/middlewares/optionalAuth', () => ({ optionalAuth: (_r: unknown, _s: unknown, n: () => void) => n() }));
vi.mock('@server/services/publish', () => ({ toAnnotationDto: (a: unknown) => a }));
vi.mock('@bike4mind/server-utils/utils/objectId', () => ({ isValidObjectId: () => true }));
vi.mock('@bike4mind/database', () => ({
  Annotation: { findOne: () => Promise.resolve(mocks.annotation()) },
  PublishedArtifact: { findOne: () => ({ select: () => ({ lean: () => Promise.resolve(mocks.artifact()) }) }) },
  Organization: { findById: () => ({ select: () => ({ lean: () => Promise.resolve(mocks.org()) }) }) },
}));

import handler from '../[publicId]/[id]';

const ORG_ID = 'b'.repeat(24);

const remove = async (userId: string) => {
  const { req, res } = createMocks({ method: 'DELETE', query: { publicId: 'pub1', id: 'a'.repeat(24) } });
  Object.assign(req, { user: { id: userId }, logger: { info: vi.fn() } });
  await (handler as unknown as (req: unknown, res: unknown) => Promise<void>)(req, res);
  return res;
};

beforeEach(() => {
  Object.values(mocks).forEach(m => m.mockReset());
  mocks.annotation.mockReturnValue({ authorId: 'commenter', softDelete: mocks.softDelete });
  mocks.artifact.mockReturnValue({ ownerId: 'owner1', tier: 'organization', scopeId: ORG_ID });
});

describe("DELETE /api/publish/annotations/[publicId]/[id] - someone else's comment on an org-tier page", () => {
  it('403s an owner who has left the org the page was published into', async () => {
    mocks.org.mockReturnValue({ userId: 'boss', users: [{ userId: 'mgr' }], adminUserIds: ['mgr'] });

    const res = await remove('owner1');

    expect(res._getStatusCode()).toBe(403);
    expect(mocks.softDelete).not.toHaveBeenCalled();
  });

  it('lets the owner delete while they are still a member of that org', async () => {
    mocks.org.mockReturnValue({ userId: 'boss', users: [{ userId: 'owner1' }], adminUserIds: [] });

    const res = await remove('owner1');

    expect(res._getStatusCode()).toBe(204);
    expect(mocks.softDelete).toHaveBeenCalledWith('owner1');
  });

  it('lets an org manager delete even though they do not own the page', async () => {
    mocks.org.mockReturnValue({ userId: 'boss', users: [{ userId: 'mgr' }], adminUserIds: ['mgr'] });

    const res = await remove('mgr');

    expect(res._getStatusCode()).toBe(204);
  });
});
