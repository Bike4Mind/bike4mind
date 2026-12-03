import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ApiKeyScope } from '@bike4mind/common';

/**
 * Phase 3 (manage-but-not-member admission): a caller may ask POST /api/sessions/create to admit
 * a session to a lake they are not a member of, but only if canManageLake actually grants it - an
 * unauthorized id must be REJECTED (the request fails), never silently dropped from the session.
 */
const h = vi.hoisted(() => ({
  createSession: vi.fn(),
  resolveCanManageLake: vi.fn(),
  findById: vi.fn(),
  findIdsWithAdminRights: vi.fn(),
  sessionUpdate: vi.fn(),
  findByIdAndUpdate: vi.fn(),
  logEvent: vi.fn(),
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
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', async importOriginal => {
  const root = await import('@bike4mind/database');
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    organizationRepository: root.organizationRepository,
  };
});
vi.mock('@bike4mind/database', () => ({
  dataLakeRepository: { findById: h.findById },
  dataLakeAccessGrantRepository: {
    listByLake: vi.fn().mockResolvedValue([]),
    listActiveByLakes: vi.fn().mockResolvedValue([]),
    listByPrincipal: vi.fn().mockResolvedValue([]),
    findGrant: vi.fn().mockResolvedValue(null),
    upsertGrant: vi.fn().mockResolvedValue({}),
    removeGrant: vi.fn().mockResolvedValue(true),
    removeAllForLake: vi.fn().mockResolvedValue(0),
  },
  organizationRepository: { findIdsWithAdminRights: h.findIdsWithAdminRights },
  projectRepository: {},
  agentRepository: {},
  sessionRepository: { update: h.sessionUpdate },
  fabFileRepository: {},
  fallbackLakeSettingsRepository: {},
  adminSettingsRepository: {},
  userRepository: {},
  activityRepository: {},
  User: { findByIdAndUpdate: h.findByIdAndUpdate },
}));
vi.mock('@bike4mind/server-utils/utils/analyticsLog', () => ({ logEvent: h.logEvent }));
vi.mock('@bike4mind/server-utils/dataLakes/toAccessContext', () => ({ toAccessContext: vi.fn() }));
vi.mock('@bike4mind/services', () => ({
  sessionService: { createSession: h.createSession },
  dataLakeService: { resolveCanManageLake: h.resolveCanManageLake, assertLakeAccess: vi.fn() },
  projectService: { get: vi.fn() },
}));

import handler from '../index';

const makeRes = () => {
  const json = vi.fn();
  return { res: { json, status: vi.fn(() => ({ json })) } as never, json };
};
const post = (body: Record<string, unknown>) => ({ method: 'POST', user: { id: 'u1' }, ability: {}, body }) as never;

// Real ObjectId hex, not a readable stand-in: the route rejects a malformed id before it can reach
// Mongoose, so a 'lake1'-shaped fixture would never get as far as the manage check under test.
const LAKE_ID = '651f1e0a9c3b4d5e6f7a8b90';
const MISSING_ID = '651f1e0a9c3b4d5e6f7a8b91';
const run = (req: unknown, res: unknown) => (handler as (req: unknown, res: unknown) => Promise<void>)(req, res);

describe('POST /api/sessions/create - preauthorizedLakeIds', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.createSession.mockResolvedValue({ id: 's1', name: 'New Notebook', knowledgeIds: [], agentIds: [] });
    h.findByIdAndUpdate.mockResolvedValue(undefined);
    h.findIdsWithAdminRights.mockResolvedValue([]);
    h.findById.mockResolvedValue({
      id: LAKE_ID,
      status: 'active',
      createdByUserId: 'other',
      organizationId: 'org1',
    });
    h.sessionUpdate.mockResolvedValue({ preauthorizedLakeIds: [LAKE_ID] });
  });

  it('writes preauthorizedLakeIds onto the session when the caller manages the lake', async () => {
    h.resolveCanManageLake.mockResolvedValue(true);
    const { res } = makeRes();

    await run(post({ name: 'N', preauthorizedLakeIds: [LAKE_ID] }), res);

    expect(h.resolveCanManageLake).toHaveBeenCalledWith(
      expect.objectContaining({ id: LAKE_ID }),
      expect.objectContaining({ userId: 'u1', isAdmin: false }),
      expect.anything()
    );
    expect(h.sessionUpdate).toHaveBeenCalledWith({ id: 's1', preauthorizedLakeIds: [LAKE_ID] });
  });

  it('rejects a lake that resolves but is not active', async () => {
    h.findById.mockResolvedValue({ id: LAKE_ID, status: 'draft', createdByUserId: 'other', organizationId: 'org1' });
    h.resolveCanManageLake.mockResolvedValue(true);
    const { res } = makeRes();

    await expect(run(post({ name: 'N', preauthorizedLakeIds: [LAKE_ID] }), res)).rejects.toThrow(
      `Data lake ${LAKE_ID} not found`
    );
    // The manage check runs after the status test and is mocked to PASS here, so the refusal can
    // only have come from the status guard - not from a manage failure wearing the same message.
    expect(h.resolveCanManageLake).not.toHaveBeenCalled();
  });

  it('rejects the request when the caller does not manage the lake, rather than dropping the id', async () => {
    h.resolveCanManageLake.mockResolvedValue(false);
    const { res } = makeRes();

    await expect(run(post({ name: 'N', preauthorizedLakeIds: [LAKE_ID] }), res)).rejects.toThrow(
      `You do not manage data lake ${LAKE_ID}`
    );
    expect(h.createSession).not.toHaveBeenCalled();
    expect(h.sessionUpdate).not.toHaveBeenCalled();
  });

  it('rejects a lake id that does not resolve to an active lake', async () => {
    h.findById.mockResolvedValue(null);
    const { res } = makeRes();

    await expect(run(post({ name: 'N', preauthorizedLakeIds: [MISSING_ID] }), res)).rejects.toThrow(
      `Data lake ${MISSING_ID} not found`
    );
    // The malformed-id guard throws the byte-identical message, so the message alone does not prove
    // this reached the miss branch: without this the test would still pass if MISSING_ID ever
    // stopped being valid hex, short-circuiting before the read it exists to exercise.
    expect(h.findById).toHaveBeenCalledWith(MISSING_ID);
    expect(h.createSession).not.toHaveBeenCalled();
  });

  // A malformed id would otherwise reach Mongoose as a CastError and surface as a 500. Same answer
  // as the miss above, and refused before it costs a read.
  it('rejects a malformed lake id as not-found rather than letting it cast', async () => {
    const { res } = makeRes();

    await expect(run(post({ name: 'N', preauthorizedLakeIds: ['not-an-object-id'] }), res)).rejects.toThrow(
      'Data lake not-an-object-id not found'
    );
    expect(h.findById).not.toHaveBeenCalled();
    expect(h.resolveCanManageLake).not.toHaveBeenCalled();
    expect(h.createSession).not.toHaveBeenCalled();
  });

  it('never lets preauthorizedLakeIds ride through createSession own input', async () => {
    h.resolveCanManageLake.mockResolvedValue(true);
    const { res } = makeRes();

    await run(post({ name: 'N', preauthorizedLakeIds: [LAKE_ID] }), res);

    const createParams = h.createSession.mock.calls[0][1] as Record<string, unknown>;
    expect('preauthorizedLakeIds' in createParams).toBe(false);
  });

  // The authorization loop is sequential and costs two indexed reads per id, so the list length is
  // an amplification lever on an authenticated endpoint. Rejected BEFORE the first read.
  it('rejects an over-long list without spending a single read on it', async () => {
    h.resolveCanManageLake.mockResolvedValue(true);
    const { res } = makeRes();
    // Distinct VALID ids on purpose: malformed ones would also be refused by the isValidObjectId
    // guard, so the "not a single read" assertion below would still pass with the cap deleted.
    const ids = Array.from({ length: 11 }, (_, i) => `651f1e0a9c3b4d5e6f7a8b${(0xa0 + i).toString(16)}`);

    await expect(run(post({ name: 'N', preauthorizedLakeIds: ids }), res)).rejects.toThrow(
      'At most 10 pre-authorized data lakes per session'
    );
    expect(h.findById).not.toHaveBeenCalled();
    expect(h.resolveCanManageLake).not.toHaveBeenCalled();
    expect(h.createSession).not.toHaveBeenCalled();
  });

  // The cap counts DISTINCT ids: it runs after the dedupe, so a padded list of one real lake is a
  // one-lake request and must not be refused.
  it('counts distinct ids, so a duplicate-padded list is admitted', async () => {
    h.resolveCanManageLake.mockResolvedValue(true);
    const { res } = makeRes();

    await run(post({ name: 'N', preauthorizedLakeIds: Array.from({ length: 40 }, () => LAKE_ID) }), res);

    expect(h.sessionUpdate).toHaveBeenCalledWith({ id: 's1', preauthorizedLakeIds: [LAKE_ID] });
  });

  it('does no manage-check at all when no preauthorizedLakeIds is requested', async () => {
    const { res } = makeRes();

    await run(post({ name: 'Plain' }), res);

    expect(h.resolveCanManageLake).not.toHaveBeenCalled();
    expect(h.sessionUpdate).not.toHaveBeenCalled();
  });
});

describe('POST /api/sessions/create - preauthorizedLakeIds API key containment', () => {
  const postAsApiKey = (body: Record<string, unknown>, apiKeyInfo: { preauthorizedLakeIds?: string[] }) =>
    ({
      method: 'POST',
      user: { id: 'u1' },
      ability: {},
      body,
      // The route gate admits only keys holding notebooks:write or ai:generate.
      apiKeyInfo: { scopes: [ApiKeyScope.WRITE_NOTEBOOKS], ...apiKeyInfo },
    }) as never;

  beforeEach(() => {
    vi.clearAllMocks();
    h.createSession.mockResolvedValue({ id: 's1', name: 'New Notebook', knowledgeIds: [], agentIds: [] });
    h.findByIdAndUpdate.mockResolvedValue(undefined);
    h.findIdsWithAdminRights.mockResolvedValue([]);
    h.findById.mockResolvedValue({ id: LAKE_ID, status: 'active', createdByUserId: 'other', organizationId: 'org1' });
    h.sessionUpdate.mockResolvedValue({ preauthorizedLakeIds: [LAKE_ID] });
    h.resolveCanManageLake.mockResolvedValue(true);
  });

  it('rejects a lake the API key is not bound to, even though the underlying user manages it', async () => {
    const { res } = makeRes();

    await expect(
      run(postAsApiKey({ name: 'N', preauthorizedLakeIds: [LAKE_ID] }, { preauthorizedLakeIds: [MISSING_ID] }), res)
    ).rejects.toThrow(`This API key is not bound to data lake ${LAKE_ID}`);
    expect(h.resolveCanManageLake).not.toHaveBeenCalled();
    expect(h.createSession).not.toHaveBeenCalled();
  });

  it('rejects a lake entirely when the key carries no preauthorizedLakeIds binding at all', async () => {
    const { res } = makeRes();

    await expect(run(postAsApiKey({ name: 'N', preauthorizedLakeIds: [LAKE_ID] }, {}), res)).rejects.toThrow(
      `This API key is not bound to data lake ${LAKE_ID}`
    );
  });

  it('admits a lake the API key is bound to, still subject to the manage check', async () => {
    const { res } = makeRes();

    await run(postAsApiKey({ name: 'N', preauthorizedLakeIds: [LAKE_ID] }, { preauthorizedLakeIds: [LAKE_ID] }), res);

    expect(h.resolveCanManageLake).toHaveBeenCalled();
    expect(h.sessionUpdate).toHaveBeenCalledWith({ id: 's1', preauthorizedLakeIds: [LAKE_ID] });
  });
});
