import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';
import { ApiKeyScope } from '@bike4mind/common';

/**
 * DELETE /api/publish/artifacts?sourceArtifactId=: the standalone Unpublish. It hands the whole
 * take-down to unpublishArtifactPages (covered against a real database in
 * artifactDeleteUnpublish.e2e.test.ts), so these pin the route's own contract.
 */

const { unpublishArtifactPages, isManagePublishedPageError } = vi.hoisted(() => ({
  unpublishArtifactPages: vi.fn(),
  isManagePublishedPageError: vi.fn(() => false),
}));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const handlers: Record<string, (req: unknown, res: unknown) => unknown> = {};
    const chain: Record<string, unknown> & ((req: { method?: string }, res: unknown) => unknown) = Object.assign(
      (req: { method?: string }, res: unknown) => handlers[req.method ?? 'GET']?.(req, res),
      {
        get: (handler: (req: unknown, res: unknown) => unknown) => ((handlers.GET = handler), chain),
        delete: (handler: (req: unknown, res: unknown) => unknown) => ((handlers.DELETE = handler), chain),
      }
    );
    return chain;
  },
}));
vi.mock('@server/services/publish/listPublishedPages', () => ({ listPublishedPages: vi.fn() }));
vi.mock('@server/services/publish/managePublishedPages', () => ({
  unpublishArtifactPages: (...args: unknown[]) => unpublishArtifactPages(...args),
  isManagePublishedPageError: (error: unknown) => isManagePublishedPageError(error),
  toLegacyErrorBody: (error: { message: string }) => ({ error: error.message, code: 'forbidden' }),
}));
vi.mock('@server/publish/publicationCredential', () => ({ publicationCredential: () => undefined }));

import handler from '../index';

const USER = { id: 'owner-1' };

const run = async (query: Record<string, unknown>, user: unknown = USER, apiKeyInfo?: unknown) => {
  const { req, res } = createMocks({ method: 'DELETE', query });
  Object.assign(req, {
    user,
    ...(apiKeyInfo !== undefined && { apiKeyInfo }),
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  });
  await (handler as unknown as (req: unknown, res: unknown) => Promise<unknown>)(req, res);
  return res;
};

describe('DELETE /api/publish/artifacts', () => {
  beforeEach(() => {
    unpublishArtifactPages.mockReset();
    isManagePublishedPageError.mockReset().mockReturnValue(false);
  });

  it('takes down every page of the named artifact and reports how many', async () => {
    unpublishArtifactPages.mockResolvedValue(201);

    const res = await run({ sourceArtifactId: 'artifact-1' });

    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toEqual({ unpublished: 201 });
    expect(unpublishArtifactPages).toHaveBeenCalledWith(
      expect.objectContaining({ user: USER, artifactId: 'artifact-1' })
    );
  });

  it('refuses to run without a sourceArtifactId', async () => {
    const res = await run({});

    expect(res._getStatusCode()).toBe(400);
    expect(unpublishArtifactPages).not.toHaveBeenCalled();
  });

  it('refuses a sourceArtifactId that is not a string', async () => {
    const res = await run({ sourceArtifactId: ['a', 'b'] });

    expect(res._getStatusCode()).toBe(400);
    expect(unpublishArtifactPages).not.toHaveBeenCalled();
  });

  it('answers 401 without a user', async () => {
    const res = await run({ sourceArtifactId: 'artifact-1' }, null);

    expect(res._getStatusCode()).toBe(401);
    expect(unpublishArtifactPages).not.toHaveBeenCalled();
  });

  it('maps a per-page refusal to its status instead of a 500', async () => {
    const refusal = Object.assign(new Error('Not authorized to delete this artifact'), { statusCode: 403 });
    unpublishArtifactPages.mockRejectedValue(refusal);
    isManagePublishedPageError.mockReturnValue(true);

    const res = await run({ sourceArtifactId: 'artifact-1' });

    expect(res._getStatusCode()).toBe(403);
    expect(res._getJSONData()).toEqual({ error: 'Not authorized to delete this artifact', code: 'forbidden' });
  });

  describe('API key scope', () => {
    const legacyCreatedAt = new Date('2020-01-01');

    it('refuses a key holding only notebooks:write, even a legacy one, without taking anything down', async () => {
      for (const createdAt of [new Date(), legacyCreatedAt]) {
        const apiKeyInfo = { scopes: [ApiKeyScope.WRITE_NOTEBOOKS], keyId: 'key-1', createdAt };
        await expect(run({ sourceArtifactId: 'artifact-1' }, USER, apiKeyInfo)).rejects.toMatchObject({
          statusCode: 403,
        });
      }
      expect(unpublishArtifactPages).not.toHaveBeenCalled();
    });

    it('refuses a legacy key with no scopes at all', async () => {
      const apiKeyInfo = { scopes: [], keyId: 'key-1', createdAt: legacyCreatedAt };
      await expect(run({ sourceArtifactId: 'artifact-1' }, USER, apiKeyInfo)).rejects.toMatchObject({
        statusCode: 403,
      });
      expect(unpublishArtifactPages).not.toHaveBeenCalled();
    });

    it('lets a key holding artifacts:publish through', async () => {
      unpublishArtifactPages.mockResolvedValue(2);
      const apiKeyInfo = { scopes: [ApiKeyScope.ARTIFACTS_PUBLISH], keyId: 'key-1', createdAt: new Date() };

      const res = await run({ sourceArtifactId: 'artifact-1' }, USER, apiKeyInfo);

      expect(res._getStatusCode()).toBe(200);
      expect(unpublishArtifactPages).toHaveBeenCalledTimes(1);
    });
  });
});
