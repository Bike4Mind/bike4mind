// @vitest-environment node
/**
 * Route tests for `DELETE /api/artifacts/[id]`: how `unpublish` is read, and that an API key needs
 * artifacts:publish to take live pages down. The live-page teardown itself is covered against a real
 * database in server/services/artifacts/artifactDeleteUnpublish.e2e.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';
import { ApiKeyScope } from '@bike4mind/common';

const { mockDelete, mockUnpublishPages } = vi.hoisted(() => ({
  mockDelete: vi.fn(),
  mockUnpublishPages: vi.fn(),
}));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const chain: Record<string, unknown> = {};
    const register =
      (...handlers: ((req: unknown, res: unknown, next: () => void) => unknown)[]) =>
      async (req: unknown, res: unknown) => {
        for (const handler of handlers) await handler(req, res, () => undefined);
      };
    chain.get = () => chain;
    chain.put = () => chain;
    chain.delete = register;
    return chain;
  },
}));
vi.mock('@bike4mind/services', () => ({ artifactService: { delete: mockDelete } }));
vi.mock('@bike4mind/database', () => ({
  artifactRepository: {},
  artifactContentRepository: {},
  artifactVersionRepository: {},
}));
vi.mock('@bike4mind/server-utils/artifacts/artifactAccess', () => ({
  ARTIFACT_DB: {},
  hideArtifactDenial: (error: unknown) => error,
}));
vi.mock('@bike4mind/server-utils/installedApps/installedAppAdapters', () => ({ revokeAppAdapters: () => ({}) }));
vi.mock('@server/publish/publicationCredential', () => ({ publicationCredential: () => ({ kind: 'session' }) }));
vi.mock('@server/services/publish/managePublishedPages', () => ({
  unpublishArtifactPages: mockUnpublishPages,
  isManagePublishedPageError: () => false,
  toLegacyErrorBody: () => ({}),
}));

const { default: handler } = await import('@pages/api/artifacts/[id]/index');
const { default: errorHandler } = await import('@server/middlewares/errorHandler');
const { ConfirmationRequiredError } = await import('@server/services/publish/exposureCeiling');

const ARTIFACT_ID = 'artifact-1';

function deleteRequest({
  body,
  query = {},
  scopes,
}: {
  body?: unknown;
  query?: Record<string, string>;
  scopes?: string[];
}) {
  const { req, res } = createMocks({ method: 'DELETE', query: { id: ARTIFACT_ID, ...query }, body });
  Object.assign(req, {
    user: { id: 'user-1' },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    ...(scopes && { apiKeyInfo: { scopes } }),
  });
  return { req, res };
}

/** Runs the handler and, when it asks the service to delete, the live-pages adapter it passed. */
async function run(request: ReturnType<typeof deleteRequest>) {
  // @ts-expect-error node-mocks-http request/response vs the Next handler types
  await handler(request.req, request.res);
  const adapters = mockDelete.mock.calls[0]?.[2] as { livePages?: { unpublish: (id: string) => Promise<unknown> } };
  await adapters?.livePages?.unpublish(ARTIFACT_ID);
}

describe('DELETE /api/artifacts/[id]', () => {
  beforeEach(() => {
    mockDelete.mockReset().mockResolvedValue({ success: true });
    mockUnpublishPages.mockReset().mockResolvedValue(1);
  });

  it('leaves live pages alone by default', async () => {
    await run(deleteRequest({}));

    expect(mockDelete).toHaveBeenCalledTimes(1);
    expect(mockDelete.mock.calls[0][2]).not.toHaveProperty('livePages');
    expect(mockUnpublishPages).not.toHaveBeenCalled();
  });

  it('takes live pages down when the body asks', async () => {
    await run(deleteRequest({ body: { unpublish: true } }));

    expect(mockUnpublishPages).toHaveBeenCalledWith(expect.objectContaining({ artifactId: ARTIFACT_ID }));
  });

  it('reads unpublish from the query when the client sends no body', async () => {
    await run(deleteRequest({ query: { unpublish: 'true' } }));

    expect(mockUnpublishPages).toHaveBeenCalledTimes(1);
  });

  it('rejects an unpublish value that is not a boolean instead of reading it as false', async () => {
    await expect(run(deleteRequest({ body: { unpublish: 1 } }))).rejects.toThrow('unpublish must be true or false');
    expect(mockDelete).not.toHaveBeenCalled();
  });

  it('refuses an API key without artifacts:publish when asked to unpublish, deleting nothing', async () => {
    await expect(
      run(deleteRequest({ body: { unpublish: true }, scopes: [ApiKeyScope.WRITE_NOTEBOOKS] }))
    ).rejects.toThrow('artifacts:publish');
    expect(mockDelete).not.toHaveBeenCalled();
  });

  it('lets that same key delete while leaving the live pages up', async () => {
    await run(deleteRequest({ body: { unpublish: false }, scopes: [ApiKeyScope.WRITE_NOTEBOOKS] }));

    expect(mockDelete).toHaveBeenCalledTimes(1);
    expect(mockUnpublishPages).not.toHaveBeenCalled();
  });

  it('lets a key with artifacts:publish unpublish', async () => {
    await run(
      deleteRequest({
        body: { unpublish: true },
        scopes: [ApiKeyScope.WRITE_NOTEBOOKS, ApiKeyScope.ARTIFACTS_PUBLISH],
      })
    );

    expect(mockUnpublishPages).toHaveBeenCalledTimes(1);
  });

  it('answers 202 needs_confirmation and deletes nothing when a ceilinged key must confirm a page', async () => {
    vi.stubEnv('APP_URL', 'https://app.test');
    const softDelete = vi.fn();
    mockDelete.mockImplementation(async (_userId, _params, adapters) => {
      await adapters.livePages.unpublish(ARTIFACT_ID);
      softDelete();
      return { success: true };
    });
    mockUnpublishPages.mockRejectedValue(
      new ConfirmationRequiredError({ _id: 'conf-1', expiresAt: new Date('2026-10-02T10:30:00.000Z') })
    );
    const request = deleteRequest({
      query: { unpublish: 'true' },
      scopes: [ApiKeyScope.WRITE_NOTEBOOKS, ApiKeyScope.ARTIFACTS_PUBLISH],
    });

    // @ts-expect-error node-mocks-http request/response vs the Next handler types
    const error = await handler(request.req, request.res).catch((e: unknown) => e);
    // @ts-expect-error node-mocks-http request/response vs the express handler types
    errorHandler(error, request.req, request.res, () => undefined);

    expect(request.res._getStatusCode()).toBe(202);
    expect(request.res._getJSONData()).toMatchObject({ status: 'needs_confirmation', confirmation_id: 'conf-1' });
    expect(softDelete).not.toHaveBeenCalled();
    vi.unstubAllEnvs();
  });
});
