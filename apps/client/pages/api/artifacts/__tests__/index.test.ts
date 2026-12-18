import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createMocks } from 'node-mocks-http';
import '../index';

/**
 * The parser itself is pinned where `queryBool` is defined. These pin the plumbing: the bug
 * travelled qs.parse -> schema -> service, and only the last hop decides whether soft-deleted rows
 * are filtered, so a route that parsed correctly and then forwarded the raw query would still ship
 * it.
 */

// Collapse the baseApi().get().post() chain and capture the GET handler.
const mockRefs = vi.hoisted(() => ({
  getHandler: null as null | ((req: any, res: any) => unknown),
  postHandler: null as null | ((req: any, res: any) => unknown),
  baseApiOptions: undefined as Record<string, unknown> | undefined,
  listArgs: undefined as unknown[] | undefined,
  createArgs: undefined as unknown[] | undefined,
  createError: undefined as unknown,
  existingArtifact: null as null | Record<string, unknown>,
  settings: {} as Record<string, boolean | undefined>,
}));

vi.mock('@server/middlewares/baseApi', () => {
  const chain: any = {
    get: (fn: any) => {
      mockRefs.getHandler = fn;
      return chain;
    },
    post: (fn: any) => {
      mockRefs.postHandler = fn;
      return chain;
    },
  };
  return {
    baseApi: (options: Record<string, unknown>) => {
      mockRefs.baseApiOptions = options;
      return chain;
    },
  };
});

vi.mock('@bike4mind/database', () => ({
  artifactRepository: { __repo: 'artifacts', findOne: () => Promise.resolve(mockRefs.existingArtifact) },
  artifactContentRepository: { __repo: 'artifactContents' },
  artifactVersionRepository: { __repo: 'artifactVersions' },
  adminSettingsRepository: {
    getSettingsValue: (key: string) => Promise.resolve(mockRefs.settings[key]),
  },
}));

vi.mock('@bike4mind/server-utils/utils/resolveActiveOrg', () => ({
  resolveActiveOrg: async (_req: unknown, orgId?: string) => {
    if (!orgId?.trim()) return undefined;
    if (orgId === 'foreign-org') {
      const { ForbiddenError } = await import('@bike4mind/server-utils/utils/errors');
      throw new ForbiddenError('You are not a member of the selected organization.');
    }
    return orgId;
  },
}));

vi.mock('@bike4mind/server-utils/utils/artifactSourceRefsGuards', () => {
  const sharedGuard = vi.fn();
  return {
    sharedGuard,
    createArtifactSourceRefsGuard: vi.fn(() => sharedGuard),
    createOwnedArtifactSourceRefsGuard: vi.fn(),
  };
});

vi.mock('@bike4mind/services', () => ({
  artifactService: {
    list: (...args: unknown[]) => {
      mockRefs.listArgs = args;
      return Promise.resolve({ artifacts: [], pagination: { total: 0 } });
    },
    create: (...args: unknown[]) => {
      mockRefs.createArgs = args;
      if (mockRefs.createError) return Promise.reject(mockRefs.createError);
      return Promise.resolve({ artifact: { id: 'a1' } });
    },
  },
}));

// @bike4mind/server-utils/utils/artifactGate imports this leaf directly; mocking the services
// barrel does not intercept it.
vi.mock('@bike4mind/services/llm/artifactGating', () => ({
  resolveArtifactsEnabled: (adminEnabled: boolean, requestedByCaller: boolean | undefined) =>
    adminEnabled && requestedByCaller !== false,
}));

function invokeGet(query: Record<string, unknown>) {
  const { req, res } = createMocks({ method: 'GET', url: '/api/artifacts', query: query as any });
  (req as any).user = { id: 'user-1' };
  return { req, res };
}

const includeDeletedArg = () => (mockRefs.listArgs?.[1] as { includeDeleted?: unknown } | undefined)?.includeDeleted;

describe('GET /api/artifacts', () => {
  it('hands the service a real boolean false for ?includeDeleted=false', async () => {
    expect(mockRefs.getHandler).toBeTypeOf('function');
    const { req, res } = invokeGet({ includeDeleted: 'false' });

    await mockRefs.getHandler!(req, res);

    expect(includeDeletedArg()).toBe(false);
  });

  it('hands the service true for ?includeDeleted=true', async () => {
    const { req, res } = invokeGet({ includeDeleted: 'true' });

    await mockRefs.getHandler!(req, res);

    expect(includeDeletedArg()).toBe(true);
  });

  it('defaults to false when the caller omits the param', async () => {
    const { req, res } = invokeGet({});

    await mockRefs.getHandler!(req, res);

    expect(includeDeletedArg()).toBe(false);
  });
});

describe('GET /api/artifacts identifier filter', () => {
  beforeEach(() => {
    mockRefs.listArgs = undefined;
  });

  it('hands the identifier to the service', async () => {
    const { req, res } = invokeGet({ sessionId: 's1', type: 'react', identifier: 'todo_app' });

    await mockRefs.getHandler!(req, res);

    expect(mockRefs.listArgs?.[1]).toMatchObject({ sessionId: 's1', type: 'react', identifier: 'todo_app' });
  });

  it.each([
    ['a bracketed operator', { 'identifier[$ne]': 'x' }],
    ['an operator object', { identifier: { $ne: 'x' } }],
    ['a repeated param', { identifier: ['a', 'b'] }],
    ['an empty string', { identifier: '' }],
  ])('rejects %s before it reaches the query', async (_label, query) => {
    const { req, res } = invokeGet(query);

    await expect(Promise.resolve(mockRefs.getHandler!(req, res))).rejects.toThrow(/identifier/);
    expect(mockRefs.listArgs).toBeUndefined();
  });
});

describe('GET /api/artifacts includePages', () => {
  const includePagesArg = () => (mockRefs.listArgs?.[1] as { includePages?: unknown } | undefined)?.includePages;

  it.each([
    [{ includePages: 'true' }, true],
    [{ includePages: 'false' }, false],
    [{}, false],
  ])('hands the service includePages for %j', async (query, expected) => {
    const { req, res } = invokeGet(query);

    await mockRefs.getHandler!(req, res);

    expect(includePagesArg()).toBe(expected);
  });

  it('wires the merged library query into the service', async () => {
    const { req, res } = invokeGet({ includePages: 'true' });

    await mockRefs.getHandler!(req, res);

    expect(mockRefs.listArgs?.[2]).toHaveProperty('library.listLibrary');
  });
});

/**
 * The artifact opt-out has to hold at the route, not just in the browser: chat mode parses the
 * finished quest client-side and posts the rows itself, so a caller that skips the client check
 * would otherwise write a durable row for a user who turned artifacts off.
 */
function invokePost(body: Record<string, unknown>, experimentalFeatures?: Record<string, boolean>) {
  const { req, res } = createMocks({ method: 'POST', url: '/api/artifacts', body: body as any });
  (req as any).user = { id: 'user-1', preferences: { experimentalFeatures } };
  return { req, res };
}

const aiBody = (extraMetadata: Record<string, unknown> = {}) => ({
  type: 'html',
  title: 'Generated page',
  content: '<html></html>',
  metadata: { aiGenerated: true, createdFrom: 'chat', ...extraMetadata },
});

describe('POST /api/artifacts artifact gate', () => {
  beforeEach(() => {
    mockRefs.createArgs = undefined;
    mockRefs.settings = { EnableArtifacts: true, EnableArtifactsDefault: true };
  });

  it('refuses an AI-authored create when the user turned artifacts off', async () => {
    const { req, res } = invokePost(aiBody(), { enableArtifacts: false });

    await mockRefs.postHandler!(req, res);

    expect(res._getStatusCode()).toBe(403);
    // Released desktop builds match this exact body to tell the opt-out from other 403s.
    expect(res._getJSONData()).toEqual({ error: 'Artifacts are disabled for this user' });
    expect(mockRefs.createArgs).toBeUndefined();
  });

  it('refuses an AI-authored create when the admin master switch is off', async () => {
    mockRefs.settings = { EnableArtifacts: false, EnableArtifactsDefault: true };
    const { req, res } = invokePost(aiBody(), { enableArtifacts: true });

    await mockRefs.postHandler!(req, res);

    expect(res._getStatusCode()).toBe(403);
    expect(mockRefs.createArgs).toBeUndefined();
  });

  it('refuses an AI-authored create for a never-toggled user when the admin default is off', async () => {
    mockRefs.settings = { EnableArtifacts: true, EnableArtifactsDefault: false };
    const { req, res } = invokePost(aiBody(), {});

    await mockRefs.postHandler!(req, res);

    expect(res._getStatusCode()).toBe(403);
  });

  it('allows an AI-authored create when the user is opted in', async () => {
    const { req, res } = invokePost(aiBody(), { enableArtifacts: true });

    await mockRefs.postHandler!(req, res);

    expect(res._getStatusCode()).toBe(201);
    expect(mockRefs.createArgs?.[0]).toBe('user-1');
  });

  it('still allows a hand-authored create from a user who opted out', async () => {
    // The preference withdraws a feature; it does not seal the collection against the artifact
    // editor or the Knowledge viewer's create-on-404 fallback, neither of which sets aiGenerated.
    const { req, res } = invokePost(
      { type: 'html', title: 'Mine', content: '<html></html>' },
      { enableArtifacts: false }
    );

    await mockRefs.postHandler!(req, res);

    expect(res._getStatusCode()).toBe(201);
    expect(mockRefs.createArgs).toBeDefined();
  });
});

describe('POST /api/artifacts identifier', () => {
  it('keeps the reply identifier on the create', async () => {
    mockRefs.createArgs = undefined;
    mockRefs.settings = { EnableArtifacts: true, EnableArtifactsDefault: true };
    const { req, res } = invokePost(
      { ...aiBody(), sessionId: 's1', identifier: 'todo_app' },
      { enableArtifacts: true }
    );

    await mockRefs.postHandler!(req, res);

    expect(res._getStatusCode()).toBe(201);
    expect(mockRefs.createArgs?.[1]).toMatchObject({ sessionId: 's1', identifier: 'todo_app' });
  });
});

describe('POST /api/artifacts organization scope', () => {
  beforeEach(() => {
    mockRefs.createArgs = undefined;
    mockRefs.settings = { EnableArtifacts: true, EnableArtifactsDefault: true };
  });

  const body = (organizationId?: string) => ({ type: 'html', title: 'Page', content: '<html></html>', organizationId });

  it('rejects an organizationId the caller is not a member of with 403', async () => {
    const { req, res } = invokePost(body('foreign-org'));

    await expect(Promise.resolve(mockRefs.postHandler!(req, res))).rejects.toMatchObject({ statusCode: 403 });
    expect(mockRefs.createArgs).toBeUndefined();
  });

  it.each(['', '  '])('stores no organization for a blank organizationId (%j)', async blank => {
    const { req, res } = invokePost(body(blank));

    await mockRefs.postHandler!(req, res);

    expect(res._getStatusCode()).toBe(201);
    expect(mockRefs.createArgs?.[1]).toMatchObject({ organizationId: undefined });
  });

  it('creates under an organization the caller belongs to', async () => {
    const { req, res } = invokePost(body('member-org'));

    await mockRefs.postHandler!(req, res);

    expect(res._getStatusCode()).toBe(201);
    expect(mockRefs.createArgs?.[1]).toMatchObject({ organizationId: 'member-org' });
  });
});

describe('POST /api/artifacts reference guard', () => {
  it('hands the service the shared-access guard, not the owner-only one', async () => {
    mockRefs.settings = { EnableArtifacts: true, EnableArtifactsDefault: true };
    const guards = await import('@bike4mind/server-utils/utils/artifactSourceRefsGuards');
    const { req, res } = invokePost({ type: 'html', title: 'Page', content: '<html></html>' });

    await mockRefs.postHandler!(req, res);

    const adapters = mockRefs.createArgs?.[2] as { assertSourceRefsAccessible: unknown };
    expect(guards.createArtifactSourceRefsGuard).toHaveBeenCalledWith((req as any).user);
    expect(adapters.assertSourceRefsAccessible).toBe((guards as any).sharedGuard);
    expect(guards.createOwnedArtifactSourceRefsGuard).not.toHaveBeenCalled();
  });
});

describe('POST /api/artifacts API key scope posture', () => {
  const postWithKey = (apiKeyInfo?: Record<string, unknown>) => {
    const { req, res } = invokePost({ type: 'html', title: 'Page', content: '<html></html>' });
    if (apiKeyInfo) Object.assign(req, { apiKeyInfo });
    return { req, res };
  };

  beforeEach(() => {
    mockRefs.createArgs = undefined;
    mockRefs.settings = { EnableArtifacts: true, EnableArtifactsDefault: true };
  });

  // The legacy window has no cutoff yet, so every unconfined key is legacy and passes.
  it.each([
    ['a notebooks:write key', { scopes: ['notebooks:write'] }],
    ['an admin key', { scopes: ['admin:*'] }],
    ['a legacy read-only key', { scopes: ['notebooks:read'], createdAt: new Date('2024-01-01') }],
    ['a JWT caller', undefined],
  ])('creates the artifact for %s', async (_label, apiKeyInfo) => {
    const { req, res } = postWithKey(apiKeyInfo);
    await mockRefs.postHandler!(req, res);
    expect(mockRefs.createArgs).toBeDefined();
  });

  it('declares the notebook scopes and legacy grandfathering on the door', () => {
    expect(mockRefs.baseApiOptions).toMatchObject({
      requiredScopes: ['notebooks:read', 'notebooks:write', 'admin:*'],
      grandfatherLegacyKeys: true,
    });
  });

  // Stand-in for a post-cutoff key: the legacy window has no cutoff yet, and a key holding a
  // confined scope is never grandfathered.
  it('refuses a non-legacy key holding only notebooks:read and creates nothing', async () => {
    const { req, res } = postWithKey({ scopes: ['notebooks:read', 'embed:chat'] });
    await expect(Promise.resolve(mockRefs.postHandler!(req, res))).rejects.toMatchObject({ statusCode: 403 });
    expect(mockRefs.createArgs).toBeUndefined();
  });

  it('creates the artifact for a non-legacy key holding notebooks:write', async () => {
    const { req, res } = postWithKey({ scopes: ['notebooks:write', 'embed:chat'] });
    await mockRefs.postHandler!(req, res);
    expect(mockRefs.createArgs).toBeDefined();
  });

  it.each([
    ['an exchange key holding notebooks:read', { scopes: ['notebooks:read'], oauthExchangeClientId: 'client-1' }],
  ])('refuses %s and creates nothing', async (_label, apiKeyInfo) => {
    const { req, res } = postWithKey(apiKeyInfo);
    await expect(Promise.resolve(mockRefs.postHandler!(req, res))).rejects.toMatchObject({ statusCode: 403 });
    expect(mockRefs.createArgs).toBeUndefined();
  });
});

describe('POST /api/artifacts exposure ceiling', () => {
  const postAs = (body: Record<string, unknown>, exposureCeiling?: 'private' | 'organization' | 'public') => {
    const { req, res } = invokePost({ type: 'html', title: 'Page', content: '<html></html>', ...body });
    Object.assign(req, { apiKeyInfo: { scopes: ['notebooks:write'], ...(exposureCeiling && { exposureCeiling }) } });
    return Promise.resolve(mockRefs.postHandler!(req, res));
  };

  beforeEach(() => {
    mockRefs.createArgs = undefined;
    mockRefs.settings = { EnableArtifacts: true, EnableArtifactsDefault: true };
  });

  it.each([
    [{ visibility: 'public' }, 'public'],
    [{ permissions: { isPublic: true } }, 'public'],
    [{ visibility: 'organization' }, 'organization'],
    [{ permissions: { canRead: ['someone-else'] } }, 'organization'],
  ])('refuses %j from a private-ceiling key and creates nothing', async (body, audience) => {
    await expect(postAs(body, 'private')).rejects.toMatchObject({
      statusCode: 403,
      additionalInfo: { errorCode: 'exposure_ceiling_exceeded', exposure_ceiling: 'private', audience },
    });
    expect(mockRefs.createArgs).toBeUndefined();
  });

  it('creates a private artifact for a private-ceiling key', async () => {
    await postAs({ permissions: { canRead: ['user-1'] } }, 'private');
    expect(mockRefs.createArgs).toBeDefined();
  });

  it.each([[undefined], ['public' as const]])('creates a public artifact for a key with ceiling %s', async ceiling => {
    await postAs({ visibility: 'public' }, ceiling);
    expect(mockRefs.createArgs).toBeDefined();
  });
});

describe('POST /api/artifacts duplicate id', () => {
  const duplicateKeyError = Object.assign(new Error('E11000 duplicate key'), { code: 11000 });
  const body = { id: 'artifact_html_page_1_0', type: 'html', title: 'Page', content: '<html></html>' };

  beforeEach(() => {
    mockRefs.settings = { EnableArtifacts: true, EnableArtifactsDefault: true };
    mockRefs.createError = duplicateKeyError;
    mockRefs.existingArtifact = null;
  });

  afterEach(() => {
    mockRefs.createError = undefined;
  });

  it("returns the caller's existing row with 200, without its private fields", async () => {
    mockRefs.existingArtifact = {
      id: body.id,
      userId: 'user-1',
      type: 'html',
      title: 'Page',
      version: 1,
      permissions: { canRead: ['user-1'] },
      metadata: { questId: 'q1' },
    };
    const { req, res } = invokePost(body);

    await mockRefs.postHandler!(req, res);

    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toEqual({ artifact: { id: body.id, type: 'html', title: 'Page', version: 1 } });
  });

  it('returns 409 and none of the row when another user owns the id', async () => {
    mockRefs.existingArtifact = { id: body.id, userId: 'user-2', title: 'Secret' };
    const { req, res } = invokePost(body);

    await mockRefs.postHandler!(req, res);

    expect(res._getStatusCode()).toBe(409);
    expect(res._getJSONData()).toEqual({ error: 'An artifact with this id already exists' });
  });

  it('returns 409 for a deleted row of the caller', async () => {
    mockRefs.existingArtifact = { id: body.id, userId: 'user-1', deletedAt: new Date() };
    const { req, res } = invokePost(body);

    await mockRefs.postHandler!(req, res);

    expect(res._getStatusCode()).toBe(409);
  });

  it('returns 409 when the artifact row is not written yet', async () => {
    const { req, res } = invokePost(body);

    await mockRefs.postHandler!(req, res);

    expect(res._getStatusCode()).toBe(409);
  });

  it('still throws a duplicate error when the caller gave no id', async () => {
    const { id: _id, ...noId } = body;
    const { req, res } = invokePost(noId);

    await expect(Promise.resolve(mockRefs.postHandler!(req, res))).rejects.toBe(duplicateKeyError);
  });

  it('still throws any other error', async () => {
    const other = new Error('boom');
    mockRefs.createError = other;
    const { req, res } = invokePost(body);

    await expect(Promise.resolve(mockRefs.postHandler!(req, res))).rejects.toBe(other);
  });
});
