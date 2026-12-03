import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * Pins the "start chat with this lake" wiring in POST /api/sessions/create: when the request names
 * a lake, the handler access-gates it and seeds the session from the REAL resolveLakeSessionDefaults
 * (used here on purpose, only the gate + createSession are stubbed), with explicit request values
 * winning over the lake defaults. Without a lake, the resolver path must not run at all.
 */
const h = vi.hoisted(() => ({
  adminSettings: {},
  createSession: vi.fn(),
  assertLakeAccess: vi.fn(),
  toAccessContext: vi.fn(),
  findByIdAndUpdate: vi.fn(),
  logEvent: vi.fn(),
  createAttachmentLakeAccess: vi.fn(),
}));

// Runs the contract's real request parse, as nextRouteForContract does, ahead of the handler.
vi.mock('@server/middlewares/defineNextRoute', () => ({
  nextRouteForContract: (contract: { request: { parse: (b: unknown) => unknown } }) => {
    const routes: Record<string, (req: unknown, res: unknown) => unknown> = {};
    const chain = Object.assign((req: { method?: string }, res: unknown) => routes[req.method ?? 'POST']?.(req, res), {
      use: () => chain,
      // The same page also serves GET (listSessions); these tests only exercise POST.
      get: () => chain,
      post: (fn: (req: { body: unknown; validated?: unknown }, res: unknown) => unknown) => (
        (routes.POST = (req, res) => {
          const r = req as { body: unknown; validated?: unknown };
          r.validated = contract.request.parse(r.body);
          return fn(r, res);
        }),
        chain
      ),
    });
    return chain;
  },
}));
// dispatchByMethod (the page also serves GET) pulls the real baseApi, which needs a live DB module.
vi.mock('@server/middlewares/baseApi', () => ({ methodNotAllowedHandler: () => () => undefined }));
vi.mock('@bike4mind/database/models/infra/ops/AdminSettingsModel', async importOriginal => {
  const root = await import('@bike4mind/database');
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    adminSettingsRepository: root.adminSettingsRepository,
  };
});
vi.mock('@bike4mind/database/models/ai/DataLakeAccessGrantModel', async importOriginal => {
  const root = await import('@bike4mind/database');
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    dataLakeAccessGrantRepository: root.dataLakeAccessGrantRepository,
  };
});
vi.mock('@bike4mind/database/models/ai/DataLakeModel', async importOriginal => {
  const root = await import('@bike4mind/database');
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    dataLakeRepository: root.dataLakeRepository,
  };
});
vi.mock('@bike4mind/database', () => ({
  dataLakeRepository: {},
  adminSettingsRepository: h.adminSettings,
  dataLakeAccessGrantRepository: {
    listByLake: vi.fn().mockResolvedValue([]),
    listActiveByLakes: vi.fn().mockResolvedValue([]),
    listByPrincipal: vi.fn().mockResolvedValue([]),
    findGrant: vi.fn().mockResolvedValue(null),
    upsertGrant: vi.fn().mockResolvedValue({}),
    removeGrant: vi.fn().mockResolvedValue(true),
    removeAllForLake: vi.fn().mockResolvedValue(0),
  },
  projectRepository: {},
  agentRepository: {},
  sessionRepository: {},
  fabFileRepository: {},
  fallbackLakeSettingsRepository: {},
  userRepository: {},
  activityRepository: {},
  User: { findByIdAndUpdate: h.findByIdAndUpdate },
}));
vi.mock('@bike4mind/server-utils/utils/analyticsLog', () => ({ logEvent: h.logEvent }));
vi.mock('@bike4mind/server-utils/dataLakes/attachmentLakeAccess', () => ({
  createAttachmentLakeAccess: h.createAttachmentLakeAccess,
}));
vi.mock('@bike4mind/server-utils/dataLakes/toAccessContext', () => ({ toAccessContext: h.toAccessContext }));
vi.mock('@bike4mind/services', async () => {
  const actual = await vi.importActual<typeof import('@bike4mind/services')>('@bike4mind/services');
  return {
    sessionService: {
      createSession: h.createSession,
      // REAL resolver - the point is the wiring + precedence, not a re-mock of the mapping.
      resolveLakeSessionDefaults: actual.sessionService.resolveLakeSessionDefaults,
    },
    dataLakeService: { assertLakeAccess: h.assertLakeAccess },
    projectService: { get: vi.fn() },
  };
});

import handler from '../index';

const makeRes = () => {
  const json = vi.fn();
  return { res: { json, status: vi.fn(() => ({ json })) } as never, json };
};
const post = (body: Record<string, unknown>) => ({ method: 'POST', user: { id: 'u1' }, ability: {}, body }) as never;
const run = (req: unknown, res: unknown) => (handler as (req: unknown, res: unknown) => Promise<void>)(req, res);

const paramsOf = () => h.createSession.mock.calls[0][1] as Record<string, unknown>;

describe('POST /api/sessions/create - lake-derived session defaults', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.createSession.mockResolvedValue({ id: 's1', name: 'New Notebook', knowledgeIds: [], agentIds: [] });
    h.findByIdAndUpdate.mockResolvedValue(undefined);
    h.toAccessContext.mockResolvedValue({ userId: 'u1', isAdmin: false, userTags: [] });
  });

  it('seeds the session from the lake when dataLakeId is given', async () => {
    h.assertLakeAccess.mockResolvedValue({ datalakeTag: 'datalake:acme', preferredSystemPromptId: 'triage_router' });
    const { res } = makeRes();

    await run(post({ name: 'New Notebook', dataLakeId: 'acme' }), res);

    expect(h.assertLakeAccess).toHaveBeenCalledWith(
      'acme',
      expect.anything(),
      expect.objectContaining({ db: expect.objectContaining({ settings: h.adminSettings }) })
    );
    expect(paramsOf()).toMatchObject({
      name: 'New Notebook',
      forceKnowledgeRetrieval: true,
      includeLibraryFiles: false,
      retrievalTags: ['datalake:acme'],
      systemPromptId: 'triage_router',
      // Always resolved onto a lake session; this lake set no mode -> the default.
      corpusGroundingMode: 'retrieve',
    });
  });

  it("carries a lake's explicit grounding mode onto the session", async () => {
    h.assertLakeAccess.mockResolvedValue({ datalakeTag: 'datalake:acme', groundingMode: 'inline' });
    const { res } = makeRes();

    await run(post({ name: 'N', dataLakeId: 'acme' }), res);

    expect(paramsOf().corpusGroundingMode).toBe('inline');
  });

  it('lets an explicit request systemPromptId/retrievalTags win over the lake defaults', async () => {
    h.assertLakeAccess.mockResolvedValue({ datalakeTag: 'datalake:acme', preferredSystemPromptId: 'triage_router' });
    const { res } = makeRes();

    await run(
      post({ name: 'N', dataLakeId: 'acme', systemPromptId: 'user_choice', retrievalTags: ['mock:breast'] }),
      res
    );

    const params = paramsOf();
    expect(params.systemPromptId).toBe('user_choice');
    expect(params.retrievalTags).toEqual(['mock:breast']);
  });

  it('lets an explicit includeLibraryFiles win over the lake default', async () => {
    h.assertLakeAccess.mockResolvedValue({ datalakeTag: 'datalake:acme' });
    const { res } = makeRes();

    await run(post({ name: 'N', dataLakeId: 'acme', includeLibraryFiles: true }), res);

    expect(paramsOf().includeLibraryFiles).toBe(true);
  });

  it('does not run the lake path (no access gate) when no dataLakeId is given', async () => {
    const { res } = makeRes();

    await run(post({ name: 'Plain' }), res);

    expect(h.assertLakeAccess).not.toHaveBeenCalled();
    expect(h.toAccessContext).not.toHaveBeenCalled();
    const params = paramsOf();
    expect('systemPromptId' in params).toBe(false);
    expect('forceKnowledgeRetrieval' in params).toBe(false);
    expect('includeLibraryFiles' in params).toBe(false);
  });
});

describe('POST /api/sessions/create - knowledge access wiring', () => {
  it('hands createSession the attachment-door lake resolver for the caller', async () => {
    h.createSession.mockResolvedValue({ id: 's1', name: 'N', knowledgeIds: [], agentIds: [] });
    const lakeAccess = { lakeMemberships: [], dataLakeTags: ['lake:x'], dataLakeTagPrefixes: [] };
    h.createAttachmentLakeAccess.mockReturnValue(async () => lakeAccess);
    const logger = { warn: vi.fn(), info: vi.fn(), error: vi.fn() };
    const req = { method: 'POST', user: { id: 'u1' }, ability: {}, logger, body: { name: 'N', knowledgeIds: [] } };
    const { res } = makeRes();

    await run(req, res);

    const adapters = h.createSession.mock.calls.at(-1)![2] as {
      resolveAttachmentLakeAccess: () => Promise<unknown>;
    };
    await expect(adapters.resolveAttachmentLakeAccess()).resolves.toBe(lakeAccess);
    expect(h.createAttachmentLakeAccess).toHaveBeenCalledWith(req.user, logger);
  });
});
