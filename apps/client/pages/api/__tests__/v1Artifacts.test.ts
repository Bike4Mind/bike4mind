// @vitest-environment node
/**
 * Route tests for the public artifact endpoints under /api/v1/artifacts. Scope enforcement through
 * the real auth chain lives in pages/api/v1/artifacts/__tests__/scopes.integration.test.ts.
 *
 * `baseApi` is stubbed (no DB connect, no auth chain) but `nextRouteForContract` is NOT: the
 * contract's own prelude - param, query and body validation plus the non-prod response drift check -
 * runs for real, so a response that stops matching the published schema fails here. artifactService
 * is mocked; it has its own coverage in b4m-core/services.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';
import {
  ApiKeyScope,
  ArtifactResourceSchema,
  ArtifactVersionSchema,
  ListArtifactTypesResponseSchema,
  ListArtifactsResponseSchema,
  ListArtifactVersionsResponseSchema,
  createArtifactContract,
  createArtifactVersionContract,
  deleteArtifactContract,
  getArtifactContract,
  getArtifactVersionContract,
  listArtifactTypesContract,
  listArtifactVersionsContract,
  listArtifactsContract,
  searchArtifactsContract,
  updateArtifactContract,
} from '@bike4mind/common';
import { NotFoundError, UnauthorizedError } from '@bike4mind/server-utils/utils/errors';
import { encodeCursor } from '@server/utils/cursorPagination';

const {
  mockGet,
  mockCreate,
  mockUpdate,
  mockDelete,
  mockProjectGet,
  mockListOwned,
  mockSearch,
  mockListVersions,
  mockFindByVersion,
  mockFindContent,
  mockLatestContent,
  mockFindPointedVersion,
  mockFindPointedContent,
  mockFindContentByVersion,
  mockCanRead,
  mockCanUpdateSession,
  mockLoadPublishedUrls,
  baseApiOptions,
} = vi.hoisted(() => ({
  mockGet: vi.fn(),
  mockCreate: vi.fn(),
  mockUpdate: vi.fn(),
  mockDelete: vi.fn(),
  mockProjectGet: vi.fn(),
  mockListOwned: vi.fn(),
  mockSearch: vi.fn(),
  mockListVersions: vi.fn(),
  mockFindByVersion: vi.fn(),
  mockFindContent: vi.fn(),
  mockLatestContent: vi.fn(),
  mockFindPointedVersion: vi.fn(),
  mockFindPointedContent: vi.fn(),
  mockFindContentByVersion: vi.fn(),
  mockCanRead: vi.fn(),
  mockCanUpdateSession: vi.fn(),
  mockLoadPublishedUrls: vi.fn(),
  baseApiOptions: [] as { allowedMethods?: string[]; exemptReadsFromDailyRateLimit?: boolean }[],
}));

// Strip the middleware chain but keep next-connect's registrar shape, so
// nextRouteForContract's prelude (validation + drift check) still composes and runs.
vi.mock('@server/middlewares/baseApi', () => ({
  methodNotAllowedHandler:
    (allowed: readonly string[]) =>
    (_req: unknown, res: { setHeader: (k: string, v: string) => void; status: (n: number) => { end: () => void } }) => {
      res.setHeader('Allow', allowed.join(', '));
      res.status(405).end();
    },
  baseApi: (options: (typeof baseApiOptions)[number]) => {
    baseApiOptions.push(options);
    const compose =
      (...handlers: ((req: unknown, res: unknown, next: () => void) => unknown)[]) =>
      async (req: unknown, res: unknown) => {
        for (const handler of handlers) {
          let advanced = false;
          await handler(req, res, () => {
            advanced = true;
          });
          if (!advanced) return;
        }
      };
    const chain: Record<string, unknown> = {};
    chain.use = () => chain;
    chain.get = compose;
    chain.post = compose;
    chain.patch = compose;
    chain.delete = compose;
    return chain;
  },
}));
vi.mock('@bike4mind/server-utils/middlewares/rateLimit', () => ({
  rateLimit: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock('@bike4mind/server-utils/utils/userRateTier', () => ({ resolveUserRateLimitPerMin: () => 60 }));
vi.mock('@bike4mind/server-utils/installedApps/installedAppAdapters', () => ({
  revokeAppAdapters: () => ({ kind: 'revoke' }),
}));
vi.mock('@bike4mind/services', () => ({
  artifactService: {
    get: mockGet,
    create: mockCreate,
    update: mockUpdate,
    delete: mockDelete,
    canUserReadArtifact: mockCanRead,
  },
  projectService: { get: mockProjectGet },
}));
vi.mock('@server/artifacts/loadPublishedUrls', () => ({ loadPublishedUrls: mockLoadPublishedUrls }));
vi.mock('@bike4mind/database', () => ({
  artifactRepository: { listOwnedBeforeId: mockListOwned, searchOwnedBeforeId: mockSearch, findOne: vi.fn() },
  artifactContentRepository: {
    findById: mockFindContent,
    findLatestContent: mockLatestContent,
    findOne: mockFindPointedContent,
    findByArtifactVersion: mockFindContentByVersion,
  },
  artifactVersionRepository: {
    listByArtifactAfterVersion: mockListVersions,
    findByVersion: mockFindByVersion,
    findOne: mockFindPointedVersion,
  },
  projectRepository: {},
  questRepository: {},
  userRepository: {},
  sessionRepository: { shareable: { findUpdateAccessById: mockCanUpdateSession } },
}));

const { default: listOrCreate } = await import('@pages/api/v1/artifacts/index');
const { default: byId } = await import('@pages/api/v1/artifacts/[id]/index');
const { default: listVersions } = await import('@pages/api/v1/artifacts/[id]/versions/index');
const { default: getVersion } = await import('@pages/api/v1/artifacts/[id]/versions/[version]');
const { default: searchArtifacts } = await import('@pages/api/v1/artifacts/search');
const { default: listTypes } = await import('@pages/api/v1/artifacts/types');

const ARTIFACT_ID = 'mermaid-signup-flow-1';
const MONGO_ID = '65a000000000000000000001';
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), updateMetadata: vi.fn() };

function fire(
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  { query = {}, body }: { query?: Record<string, string>; body?: Record<string, unknown> } = {}
) {
  const { req, res } = createMocks({ method, query, body });
  Object.assign(req, { user: { id: 'u1', groups: [] }, logger });
  return { req, res };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- next-connect handlers are untyped at this seam
const call = (handler: unknown, req: unknown, res: unknown) => (handler as any)(req, res);

/** node-mocks-http surfaces a thrown error only if the caller catches it. */
async function statusOf(run: Promise<unknown>): Promise<number> {
  try {
    await run;
  } catch (err) {
    return (err as { statusCode?: number }).statusCode ?? 500;
  }
  throw new Error('expected the handler to throw');
}

function artifactDoc(overrides: Record<string, unknown> = {}) {
  return {
    _id: MONGO_ID,
    id: ARTIFACT_ID,
    type: 'mermaid',
    title: 'Signup flow',
    version: 1,
    currentVersionId: 'v1',
    status: 'draft',
    tags: [],
    visibility: 'private',
    userId: 'u1',
    permissions: { canRead: [], canWrite: [], canDelete: [] },
    contentHash: 'h',
    createdAt: new Date('2026-10-01T12:00:00.000Z'),
    updatedAt: new Date('2026-10-01T12:00:00.000Z'),
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockGet.mockResolvedValue({ artifact: artifactDoc(), content: { content: 'graph TD; A-->B' } });
  mockCreate.mockResolvedValue({ artifact: artifactDoc() });
  mockUpdate.mockResolvedValue({ artifact: artifactDoc() });
  mockDelete.mockResolvedValue({ success: true });
  mockListOwned.mockResolvedValue({ data: [], hasMore: false });
  mockLoadPublishedUrls.mockResolvedValue(new Map());
  mockSearch.mockResolvedValue({ data: [], hasMore: false });
  mockListVersions.mockResolvedValue({ data: [], hasMore: false });
  mockFindByVersion.mockResolvedValue({ version: 1, contentId: 'c1', createdAt: new Date('2026-10-01T12:00:00Z') });
  mockFindContent.mockResolvedValue({ content: 'graph TD; A-->B' });
  mockLatestContent.mockResolvedValue({ content: 'unpointed newer row' });
  mockFindPointedVersion.mockResolvedValue({ version: 1, contentId: 'c1' });
  mockFindPointedContent.mockResolvedValue({ content: 'graph TD; A-->B' });
  mockFindContentByVersion.mockResolvedValue({ content: 'graph TD; A-->B' });
  mockCanRead.mockReturnValue(true);
  mockCanUpdateSession.mockResolvedValue({ id: 's1' });
  mockProjectGet.mockResolvedValue({ id: 'p1' });
});

describe('artifact contracts', () => {
  it('gate writes on notebooks:write and reads on either notebooks scope', () => {
    for (const contract of [
      createArtifactContract,
      updateArtifactContract,
      deleteArtifactContract,
      createArtifactVersionContract,
    ]) {
      expect(contract.scopes).toEqual([ApiKeyScope.WRITE_NOTEBOOKS]);
    }
    for (const contract of [
      listArtifactsContract,
      getArtifactContract,
      listArtifactVersionsContract,
      getArtifactVersionContract,
      searchArtifactsContract,
      listArtifactTypesContract,
    ]) {
      expect(contract.scopes).toEqual([ApiKeyScope.READ_NOTEBOOKS, ApiKeyScope.WRITE_NOTEBOOKS]);
    }
  });

  it('exempt every GET route, and only those, from the daily rate limit', () => {
    const gets = baseApiOptions.filter(o => o.allowedMethods?.[0] === 'get');
    const writes = baseApiOptions.filter(o => o.allowedMethods?.[0] !== 'get');

    expect(gets).toHaveLength(6);
    for (const options of gets) expect(options.exemptReadsFromDailyRateLimit).toBe(true);
    expect(writes).toHaveLength(4);
    for (const options of writes) expect(options.exemptReadsFromDailyRateLimit).toBeUndefined();
  });
});

describe('GET /api/v1/artifacts', () => {
  it('returns a content-free page matching the published schema', async () => {
    mockListOwned.mockResolvedValue({ data: [artifactDoc()], hasMore: true });
    const { req, res } = fire('GET', { query: { limit: '1' } });

    await call(listOrCreate, req, res);

    expect(res._getStatusCode()).toBe(200);
    const body = res._getJSONData();
    expect(ListArtifactsResponseSchema.safeParse(body).success).toBe(true);
    expect(body.data[0]).toMatchObject({ id: ARTIFACT_ID, content: null });
    expect(body.data[0]).not.toHaveProperty('permissions');
    expect(body.next_cursor).toBe(encodeCursor('v1.artifacts', MONGO_ID));
    expect(mockListOwned).toHaveBeenCalledWith('u1', { beforeId: undefined, limit: 1 });
    expect(res.getHeader('Cache-Control')).toBe('private, no-store');
  });

  it('looks publish state up once for the whole page and reports it per artifact', async () => {
    const otherId = 'mermaid-other-2';
    mockListOwned.mockResolvedValue({ data: [artifactDoc(), artifactDoc({ id: otherId })], hasMore: false });
    mockLoadPublishedUrls.mockResolvedValue(new Map([[ARTIFACT_ID, 'https://app.example.com/p/u/u1/signup-flow']]));
    const { req, res } = fire('GET');

    await call(listOrCreate, req, res);

    const body = res._getJSONData();
    expect(ListArtifactsResponseSchema.safeParse(body).success).toBe(true);
    expect(body.data[0]).toMatchObject({
      published: true,
      published_url: 'https://app.example.com/p/u/u1/signup-flow',
    });
    expect(body.data[1]).toMatchObject({ published: false, published_url: null });
    expect(mockLoadPublishedUrls).toHaveBeenCalledTimes(1);
    expect(mockLoadPublishedUrls).toHaveBeenCalledWith('u1', [ARTIFACT_ID, otherId]);
  });

  it('answers next_cursor null for an empty page even if hasMore is set', async () => {
    mockListOwned.mockResolvedValue({ data: [], hasMore: true });
    const { req, res } = fire('GET');

    await call(listOrCreate, req, res);

    expect(res._getJSONData()).toEqual({ data: [], next_cursor: null });
  });

  it('resumes before the id a cursor carries', async () => {
    const { req, res } = fire('GET', { query: { cursor: encodeCursor('v1.artifacts', MONGO_ID) } });

    await call(listOrCreate, req, res);

    expect(mockListOwned).toHaveBeenCalledWith('u1', { beforeId: MONGO_ID, limit: 25 });
    expect(res._getJSONData().next_cursor).toBeNull();
  });

  it.each([
    ['garbage', 'not-a-cursor'],
    ['another endpoint', encodeCursor('v1.files', MONGO_ID)],
    ['a non-ObjectId payload', encodeCursor('v1.artifacts', 'nope')],
  ])('rejects a cursor from %s with 422', async (_label, cursor) => {
    const { req, res } = fire('GET', { query: { cursor } });

    expect(await statusOf(call(listOrCreate, req, res))).toBe(422);
    expect(mockListOwned).not.toHaveBeenCalled();
  });
});

describe('POST /api/v1/artifacts', () => {
  const BODY = { type: 'mermaid', title: 'Signup flow', content: 'graph TD; A-->B' };

  it('creates a private artifact and returns 201 with its content', async () => {
    const { req, res } = fire('POST', { body: { ...BODY, session_id: 's1', tags: ['x'] } });

    await call(listOrCreate, req, res);

    expect(res._getStatusCode()).toBe(201);
    const body = res._getJSONData();
    expect(ArtifactResourceSchema.safeParse(body).success).toBe(true);
    expect(body.content).toBe('graph TD; A-->B');
    expect(mockCreate).toHaveBeenCalledWith(
      'u1',
      {
        type: 'mermaid',
        title: 'Signup flow',
        content: 'graph TD; A-->B',
        description: undefined,
        sessionId: 's1',
        projectId: undefined,
        tags: ['x'],
        visibility: 'private',
        metadata: {},
      },
      expect.anything()
    );
  });

  it('rejects an unknown or camelCase body field before creating anything', async () => {
    for (const extra of [{ sessionId: 's1' }, { visibility: 'public' }, { metadata: { aiGenerated: true } }]) {
      const { req, res } = fire('POST', { body: { ...BODY, ...extra } });
      await expect(call(listOrCreate, req, res)).rejects.toThrow();
    }
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('answers 404 for a session the caller cannot edit, through the guard handed to the service', async () => {
    mockCanUpdateSession.mockResolvedValue(null);
    // The real service calls the adapter before any write; the mock does the same.
    mockCreate.mockImplementation(
      async (
        userId: string,
        params: { sessionId?: string },
        adapters: { assertSourceRefsAccessible: (u: string, r: object) => Promise<void> }
      ) => {
        await adapters.assertSourceRefsAccessible(userId, { sessionId: params.sessionId });
        return { artifact: artifactDoc() };
      }
    );
    const { req, res } = fire('POST', { body: { ...BODY, session_id: 'someone-elses' } });

    expect(await statusOf(call(listOrCreate, req, res))).toBe(404);
    expect(mockCanUpdateSession).toHaveBeenCalledWith(expect.anything(), 'someone-elses', { includeGlobalWrite: true });
  });

  it('files the artifact under a project the caller can read', async () => {
    const { req, res } = fire('POST', { body: { ...BODY, project_id: 'p1' } });

    await call(listOrCreate, req, res);

    expect(res._getStatusCode()).toBe(201);
    expect(mockProjectGet).toHaveBeenCalledWith('u1', { id: 'p1' }, expect.anything());
    expect(mockCreate).toHaveBeenCalledWith('u1', expect.objectContaining({ projectId: 'p1' }), expect.anything());
  });

  it('answers 404 for a project the caller cannot read', async () => {
    mockProjectGet.mockRejectedValue(new NotFoundError('Project not found'));
    const { req, res } = fire('POST', { body: { ...BODY, project_id: 'someone-elses' } });

    expect(await statusOf(call(listOrCreate, req, res))).toBe(404);
    expect(mockCreate).not.toHaveBeenCalled();
  });
});

describe('GET /api/v1/artifacts/{id}', () => {
  it('returns the artifact with its current content', async () => {
    const { req, res } = fire('GET', { query: { id: ARTIFACT_ID } });

    await call(byId, req, res);

    expect(res._getStatusCode()).toBe(200);
    const body = res._getJSONData();
    expect(ArtifactResourceSchema.safeParse(body).success).toBe(true);
    expect(body.content).toBe('graph TD; A-->B');
    expect(mockGet).toHaveBeenCalledWith(
      'u1',
      { id: ARTIFACT_ID, includeContent: true, includeVersions: false },
      expect.anything()
    );
    expect(res.getHeader('Cache-Control')).toBe('private, no-store');
  });

  it('answers a public stranger from the viewer shape with null session and project ids', async () => {
    const { userId, permissions, sessionId, projectId, _id, ...viewer } = artifactDoc({ visibility: 'public' });
    mockGet.mockResolvedValue({ access: 'public', artifact: viewer, content: { content: 'graph TD; A-->B' } });
    const { req, res } = fire('GET', { query: { id: ARTIFACT_ID } });

    await call(byId, req, res);

    const body = res._getJSONData();
    expect(ArtifactResourceSchema.safeParse(body).success).toBe(true);
    expect(body.session_id).toBeNull();
    expect(body.project_id).toBeNull();
    expect(JSON.stringify(body)).not.toContain('u1');
  });

  it('rethrows a fault that is not an access denial unchanged instead of hiding it as 404', async () => {
    const fault = new Error('db down');
    mockGet.mockRejectedValue(fault);
    const { req, res } = fire('GET', { query: { id: ARTIFACT_ID } });

    await expect(call(byId, req, res)).rejects.toBe(fault);
  });

  it.each([
    ['missing', new NotFoundError('Artifact not found')],
    ['unreadable', new UnauthorizedError('Access denied')],
  ])('answers 404 for a %s artifact', async (_label, err) => {
    mockGet.mockRejectedValue(err);
    const { req, res } = fire('GET', { query: { id: 'whatever' } });

    expect(await statusOf(call(byId, req, res))).toBe(404);
  });
});

describe('PATCH /api/v1/artifacts/{id}', () => {
  it('passes only the present fields and answers with the sent content', async () => {
    mockUpdate.mockResolvedValue({
      artifact: artifactDoc({ version: 2, currentVersionId: 'v2' }),
      version: { version: 2 },
    });
    const { req, res } = fire('PATCH', { query: { id: ARTIFACT_ID }, body: { content: 'new' } });

    await call(byId, req, res);

    expect(res._getStatusCode()).toBe(200);
    const body = res._getJSONData();
    expect(ArtifactResourceSchema.safeParse(body).success).toBe(true);
    expect(body.content).toBe('new');
    expect(mockUpdate).toHaveBeenCalledWith('u1', { id: ARTIFACT_ID, content: 'new' }, expect.anything());
    expect(mockLatestContent).not.toHaveBeenCalled();
  });

  it('answers the pointed stored content to a caller who can read the artifact', async () => {
    const { req, res } = fire('PATCH', { query: { id: ARTIFACT_ID }, body: { title: 'Renamed' } });

    await call(byId, req, res);

    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toMatchObject({ content: 'graph TD; A-->B' });
    expect(mockCanRead).toHaveBeenCalledWith('u1', expect.objectContaining({ id: ARTIFACT_ID }));
    expect(mockFindPointedVersion).toHaveBeenCalledWith({ _id: 'v1', artifactId: ARTIFACT_ID, version: 1 });
    expect(mockFindPointedContent).toHaveBeenCalledWith({ _id: 'c1', artifactId: ARTIFACT_ID, version: 1 });
    expect(mockLatestContent).not.toHaveBeenCalled();
  });

  it('reads the captured numeric version for a legacy artifact without a pointer', async () => {
    mockUpdate.mockResolvedValue({ artifact: artifactDoc({ version: 4, currentVersionId: undefined }) });
    mockFindContentByVersion.mockResolvedValue({ content: 'version four' });
    const { req, res } = fire('PATCH', { query: { id: ARTIFACT_ID }, body: { title: 'Legacy metadata' } });
    await call(byId, req, res);
    expect(res._getJSONData()).toMatchObject({ version: 4, content: 'version four' });
    expect(mockFindContentByVersion).toHaveBeenCalledWith(ARTIFACT_ID, 4);
    expect(mockLatestContent).not.toHaveBeenCalled();
  });

  // update admits permissions.canWrite but get only canRead, so a read-gated re-read would 404 a
  // write that already committed, and an ungated content load would leak what the caller cannot GET.
  it('answers 200 with content null for a write-only sharee that sent no content', async () => {
    mockGet.mockRejectedValue(new UnauthorizedError('Access denied'));
    mockCanRead.mockReturnValue(false);
    mockUpdate.mockResolvedValue({ artifact: artifactDoc({ title: 'Renamed', userId: 'owner' }) });
    const { req, res } = fire('PATCH', { query: { id: ARTIFACT_ID }, body: { title: 'Renamed' } });

    await call(byId, req, res);

    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toMatchObject({ title: 'Renamed', content: null });
    expect(mockLatestContent).not.toHaveBeenCalled();
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('echoes the sent content to a write-only sharee', async () => {
    mockCanRead.mockReturnValue(false);
    mockUpdate.mockResolvedValue({
      artifact: artifactDoc({ userId: 'owner', version: 2, currentVersionId: 'v2' }),
      version: { version: 2 },
    });
    const { req, res } = fire('PATCH', { query: { id: ARTIFACT_ID }, body: { content: 'new' } });

    await call(byId, req, res);

    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toMatchObject({ content: 'new' });
    expect(mockLatestContent).not.toHaveBeenCalled();
  });

  it('answers 404 for a read-only sharee', async () => {
    mockUpdate.mockRejectedValue(new UnauthorizedError('Write access denied'));
    const { req, res } = fire('PATCH', { query: { id: ARTIFACT_ID }, body: { title: 'x' } });

    expect(await statusOf(call(byId, req, res))).toBe(404);
  });

  it('rejects an unknown body field before updating', async () => {
    const { req, res } = fire('PATCH', { query: { id: ARTIFACT_ID }, body: { visibility: 'public' } });

    await expect(call(byId, req, res)).rejects.toThrow();
    expect(mockUpdate).not.toHaveBeenCalled();
  });
});

describe('DELETE /api/v1/artifacts/{id}', () => {
  it('returns 204 with no body', async () => {
    const { req, res } = fire('DELETE', { query: { id: ARTIFACT_ID } });

    await call(byId, req, res);

    expect(res._getStatusCode()).toBe(204);
    expect(res._getData()).toBe('');
    expect(mockDelete).toHaveBeenCalledWith(
      'u1',
      { id: ARTIFACT_ID, hardDelete: false },
      expect.objectContaining({ installedApps: { kind: 'revoke' } })
    );
  });

  it.each([
    ['missing', new NotFoundError('Artifact not found')],
    ['undeletable', new UnauthorizedError('Delete access denied')],
  ])('answers 404 for a %s artifact', async (_label, err) => {
    mockDelete.mockRejectedValue(err);
    const { req, res } = fire('DELETE', { query: { id: ARTIFACT_ID } });

    expect(await statusOf(call(byId, req, res))).toBe(404);
  });
});

describe('GET /api/v1/artifacts/{id}/versions', () => {
  const VERSION = { _id: 'v1', version: 1, changeDescription: 'Created artifact', createdAt: new Date() };

  it('checks read access, then pages versions with a version cursor', async () => {
    mockListVersions.mockResolvedValue({ data: [VERSION], hasMore: true });
    const { req, res } = fire('GET', { query: { id: ARTIFACT_ID, limit: '1' } });

    await call(listVersions, req, res);

    const body = res._getJSONData();
    expect(ListArtifactVersionsResponseSchema.safeParse(body).success).toBe(true);
    expect(body.data[0]).toMatchObject({ version: 1, content: null });
    expect(body.next_cursor).toBe(encodeCursor('v1.artifacts.versions', '1'));
    expect(mockListVersions).toHaveBeenCalledWith(ARTIFACT_ID, { afterVersion: undefined, limit: 1 });
    expect(res.getHeader('Cache-Control')).toBe('private, no-store');
  });

  it('rethrows a fault that is not an access denial unchanged instead of hiding it as 404', async () => {
    const fault = new Error('db down');
    mockGet.mockRejectedValue(fault);
    const { req, res } = fire('GET', { query: { id: ARTIFACT_ID } });

    await expect(call(listVersions, req, res)).rejects.toBe(fault);
    expect(mockListVersions).not.toHaveBeenCalled();
  });

  it('resumes after the version a cursor carries', async () => {
    const { req, res } = fire('GET', {
      query: { id: ARTIFACT_ID, cursor: encodeCursor('v1.artifacts.versions', '3') },
    });

    await call(listVersions, req, res);

    expect(mockListVersions).toHaveBeenCalledWith(ARTIFACT_ID, { afterVersion: 3, limit: 25 });
  });

  it.each(['0', '1.5', 'abc'])('rejects a cursor carrying %s with 422', async payload => {
    const { req, res } = fire('GET', {
      query: { id: ARTIFACT_ID, cursor: encodeCursor('v1.artifacts.versions', payload) },
    });

    expect(await statusOf(call(listVersions, req, res))).toBe(422);
    expect(mockListVersions).not.toHaveBeenCalled();
  });

  it('answers 404 for an artifact the caller cannot read', async () => {
    mockGet.mockRejectedValue(new UnauthorizedError('Access denied'));
    const { req, res } = fire('GET', { query: { id: ARTIFACT_ID } });

    expect(await statusOf(call(listVersions, req, res))).toBe(404);
    expect(mockListVersions).not.toHaveBeenCalled();
  });
});

describe('GET /api/v1/artifacts/{id}/versions/{version}', () => {
  it('returns the version with its content', async () => {
    const { req, res } = fire('GET', { query: { id: ARTIFACT_ID, version: '1' } });

    await call(getVersion, req, res);

    const body = res._getJSONData();
    expect(ArtifactVersionSchema.safeParse(body).success).toBe(true);
    expect(body).toMatchObject({ version: 1, content: 'graph TD; A-->B' });
    expect(mockFindByVersion).toHaveBeenCalledWith(ARTIFACT_ID, 1);
    expect(res.getHeader('Cache-Control')).toBe('private, no-store');
  });

  it('answers 404 for a version row whose content row is missing', async () => {
    mockFindContent.mockResolvedValue(null);
    const { req, res } = fire('GET', { query: { id: ARTIFACT_ID, version: '1' } });

    expect(await statusOf(call(getVersion, req, res))).toBe(404);
  });

  it.each(['0', '-1', '1.5', 'latest'])('answers 404 for version %s without a lookup', async version => {
    const { req, res } = fire('GET', { query: { id: ARTIFACT_ID, version } });

    expect(await statusOf(call(getVersion, req, res))).toBe(404);
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('answers 404 for a version that does not exist', async () => {
    mockFindByVersion.mockResolvedValue(null);
    const { req, res } = fire('GET', { query: { id: ARTIFACT_ID, version: '9' } });

    expect(await statusOf(call(getVersion, req, res))).toBe(404);
  });

  it('answers 404 for an artifact the caller cannot read', async () => {
    mockGet.mockRejectedValue(new UnauthorizedError('Access denied'));
    const { req, res } = fire('GET', { query: { id: ARTIFACT_ID, version: '1' } });

    expect(await statusOf(call(getVersion, req, res))).toBe(404);
    expect(mockFindByVersion).not.toHaveBeenCalled();
  });
});

describe('POST /api/v1/artifacts/{id}/versions', () => {
  const BODY = { content: 'graph TD; A-->B-->C', change_description: 'Added C', version_tag: 'v2' };

  it('creates a version from the present fields and answers 201 with the sent content', async () => {
    mockUpdate.mockResolvedValue({ artifact: artifactDoc({ version: 2, versionTag: 'v2' }) });
    const { req, res } = fire('POST', { query: { id: ARTIFACT_ID }, body: BODY });

    await call(listVersions, req, res);

    expect(res._getStatusCode()).toBe(201);
    const body = res._getJSONData();
    expect(ArtifactResourceSchema.safeParse(body).success).toBe(true);
    expect(body).toMatchObject({ version: 2, version_tag: 'v2', content: BODY.content });
    expect(mockUpdate).toHaveBeenCalledWith(
      'u1',
      { id: ARTIFACT_ID, content: BODY.content, createNewVersion: true, versionTag: 'v2', versionMessage: 'Added C' },
      expect.anything()
    );
  });

  it('leaves omitted optional fields absent', async () => {
    const { req, res } = fire('POST', { query: { id: ARTIFACT_ID }, body: { content: 'x' } });

    await call(listVersions, req, res);

    expect(mockUpdate).toHaveBeenCalledWith(
      'u1',
      { id: ARTIFACT_ID, content: 'x', createNewVersion: true },
      expect.anything()
    );
  });

  it.each([{}, { content: '' }, { content: 'x', versionTag: 'v2' }, { content: 'x', visibility: 'public' }])(
    'rejects body %j before writing',
    async body => {
      const { req, res } = fire('POST', { query: { id: ARTIFACT_ID }, body });
      await expect(call(listVersions, req, res)).rejects.toThrow();
      expect(mockUpdate).not.toHaveBeenCalled();
    }
  );

  it('answers 404 for an artifact the caller cannot edit', async () => {
    mockUpdate.mockRejectedValue(new UnauthorizedError('no'));
    const { req, res } = fire('POST', { query: { id: ARTIFACT_ID }, body: BODY });
    expect(await statusOf(call(listVersions, req, res))).toBe(404);
  });

  it.each([
    ['a read-only sharee', 'Write access denied'],
    ['a public artifact the caller does not own', 'Only the owner or a writer can edit this artifact'],
  ])('answers 404 for %s', async (_label, message) => {
    mockUpdate.mockRejectedValue(new UnauthorizedError(message));
    const { req, res } = fire('POST', { query: { id: ARTIFACT_ID }, body: BODY });
    expect(await statusOf(call(listVersions, req, res))).toBe(404);
  });

  it('answers 405 with an Allow header for an unsupported method', async () => {
    const { req, res } = fire('PUT', { query: { id: ARTIFACT_ID }, body: BODY });

    await call(listVersions, req, res);

    expect(res._getStatusCode()).toBe(405);
    expect(res.getHeader('Allow')).toBe('GET, POST');
    expect(mockUpdate).not.toHaveBeenCalled();
  });
});

describe('GET /api/v1/artifacts/search', () => {
  const doc = (id: string, title = 'Signup flow') => artifactDoc({ _id: id, id, title });

  it('returns a content-free page scoped to the caller and carries a cursor when more remain', async () => {
    mockSearch.mockResolvedValue({ data: [doc('65a000000000000000000003')], hasMore: true });
    const { req, res } = fire('GET', { query: { q: 'signup', type: 'mermaid', limit: '1' } });

    await call(searchArtifacts, req, res);

    const body = res._getJSONData();
    expect(ListArtifactsResponseSchema.safeParse(body).success).toBe(true);
    expect(body.data[0]).toMatchObject({ id: '65a000000000000000000003', content: null });
    expect(body.next_cursor).toBe(encodeCursor('v1.artifacts.search', '65a000000000000000000003'));
    expect(mockSearch).toHaveBeenCalledWith('u1', 'signup', { type: 'mermaid', beforeId: undefined, limit: 1 });
    expect(res.getHeader('Cache-Control')).toBe('private, no-store');
  });

  it('resumes before the id a cursor carries and ends with a null cursor', async () => {
    mockSearch.mockResolvedValue({ data: [doc('65a000000000000000000001')], hasMore: false });
    const cursor = encodeCursor('v1.artifacts.search', '65a000000000000000000003');
    const { req, res } = fire('GET', { query: { q: 'signup', limit: '5', cursor } });

    await call(searchArtifacts, req, res);

    expect(res._getJSONData().next_cursor).toBeNull();
    expect(mockSearch).toHaveBeenCalledWith('u1', 'signup', {
      type: undefined,
      beforeId: '65a000000000000000000003',
      limit: 5,
    });
  });

  it.each([{}, { q: 'x', type: 'nope' }, { q: '' }])('rejects query %j before searching', async query => {
    const { req, res } = fire('GET', { query });
    await expect(call(searchArtifacts, req, res)).rejects.toThrow();
    expect(mockSearch).not.toHaveBeenCalled();
  });

  it.each([
    encodeCursor('v1.artifacts', '65a000000000000000000003'),
    'junk',
    encodeCursor('v1.artifacts.search', 'nope'),
  ])('answers 422 for a foreign or malformed cursor %s', async cursor => {
    const { req, res } = fire('GET', { query: { q: 'x', cursor } });
    expect(await statusOf(call(searchArtifacts, req, res))).toBe(422);
    expect(mockSearch).not.toHaveBeenCalled();
  });
});

describe('GET /api/v1/artifacts/types', () => {
  it('publishes every registered type in snake_case with its categories', async () => {
    const { req, res } = fire('GET');

    await call(listTypes, req, res);

    const body = res._getJSONData();
    expect(ListArtifactTypesResponseSchema.safeParse(body).success).toBe(true);
    expect(body.types.find((t: { type: string }) => t.type === 'mermaid')).toMatchObject({
      name: 'Mermaid Diagram',
      category: 'visualization',
      mime_type: 'text/plain',
    });
    expect(body.categories).toContain('visualization');
    expect(res.getHeader('Cache-Control')).toBe('private, no-store');
  });
});
