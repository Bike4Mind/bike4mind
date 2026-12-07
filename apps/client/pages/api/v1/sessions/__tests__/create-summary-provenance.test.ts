import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * summaryTrigger is copy metadata: the summarization handler stamps it, and fork/snip/clone carry
 * it from a source. createSessionParametersSchema has to declare it for those copy paths, and this
 * route passes a raw, unparsed body straight into createSession - so without the strip in the
 * handler a caller could persist trusted-looking provenance on a notebook nothing ever summarized.
 */
const h = vi.hoisted(() => ({
  createSession: vi.fn(),
  assertLakeAccess: vi.fn(),
  toAccessContext: vi.fn(),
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
vi.mock('@bike4mind/database/models/ai/DataLakeModel', () => ({ dataLakeRepository: {} }));
vi.mock('@bike4mind/database/models/ai/DataLakeAccessGrantModel', () => ({ dataLakeAccessGrantRepository: {} }));
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  organizationRepository: { findIdsWithAdminRights: vi.fn().mockResolvedValue([]) },
}));
vi.mock('@bike4mind/database/models/content/ProjectModel', () => ({ projectRepository: {} }));
vi.mock('@bike4mind/database/models/ai/AgentModel', () => ({ agentRepository: {} }));
vi.mock('@bike4mind/database/models/auth/SessionModel', () => ({ sessionRepository: {} }));
vi.mock('@bike4mind/database/models/content/FabFileModel', () => ({ fabFileRepository: {} }));
vi.mock('@bike4mind/database/models/infra/ops/FallbackLakeSettingModel', () => ({
  fallbackLakeSettingsRepository: {},
}));
vi.mock('@bike4mind/database/models/infra/ops/AdminSettingsModel', () => ({ adminSettingsRepository: {} }));
vi.mock('@bike4mind/database/models/auth/UserModel', () => ({
  userRepository: {},
  User: { findByIdAndUpdate: h.findByIdAndUpdate },
}));
vi.mock('@bike4mind/database/models/content/ActivityModel', () => ({ activityRepository: {} }));
vi.mock('@bike4mind/server-utils/utils/analyticsLog', () => ({ logEvent: h.logEvent }));
vi.mock('@bike4mind/server-utils/dataLakes/toAccessContext', () => ({ toAccessContext: h.toAccessContext }));
vi.mock('@bike4mind/services/sessionService/create', () => ({ createSession: h.createSession }));
vi.mock('@bike4mind/services/sessionService/resolveLakeSessionDefaults', () => ({
  resolveLakeSessionDefaults: (lake: { datalakeTag: string }) => ({ retrievalTags: [lake.datalakeTag] }),
}));
vi.mock('@bike4mind/services/dataLakeService/assertLakeAccess', () => ({ assertLakeAccess: h.assertLakeAccess }));
vi.mock('@bike4mind/services/dataLakeService/authorizeLakeManage', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  resolveCanManageLake: vi.fn(),
}));
vi.mock('@bike4mind/services/projectService', () => ({ get: vi.fn() }));

import { resolveRetentionOrganization } from '@bike4mind/server-utils/organizations/retentionOwnership';
import handler from '../index';

const makeRes = () => {
  const json = vi.fn();
  return { res: { json, status: vi.fn(() => ({ json })) } as never, json };
};
const post = (body: Record<string, unknown>) => ({ method: 'POST', user: { id: 'u1' }, ability: {}, body }) as never;
const run = (req: unknown, res: unknown) => (handler as (req: unknown, res: unknown) => Promise<void>)(req, res);
const paramsOf = () => h.createSession.mock.calls[0][1] as Record<string, unknown>;

describe('POST /api/sessions/create - summaryTrigger is never client input', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.createSession.mockResolvedValue({ id: 's1', name: 'New Notebook', knowledgeIds: [], agentIds: [] });
    h.findByIdAndUpdate.mockResolvedValue(undefined);
    h.toAccessContext.mockResolvedValue({ userId: 'u1', isAdmin: false, userTags: [] });
  });

  // The dangerous case is a WELL-FORMED value: an in-enum trigger is what the service schema would
  // happily persist, so the strip - not the enum - is what stops it.
  it('strips a valid in-enum trigger from an ordinary create', async () => {
    const { res } = makeRes();

    await run(post({ name: 'Unsummarized', summaryTrigger: 'project' }), res);

    expect('summaryTrigger' in paramsOf()).toBe(false);
  });

  it('strips throttling, which names a summarization that was declined', async () => {
    const { res } = makeRes();

    await run(post({ name: 'Unsummarized', summaryTrigger: 'throttling' }), res);

    expect('summaryTrigger' in paramsOf()).toBe(false);
  });

  // The lake branch rebuilds the params as { ...lakeDefaults, ...body }, so a strip that ran only on
  // the ordinary branch would leak the field straight back in through that second spread.
  it('strips it on the lake-defaults branch, where the body is spread a second time', async () => {
    h.assertLakeAccess.mockResolvedValue({ datalakeTag: 'datalake:acme' });
    const { res } = makeRes();

    await run(post({ name: 'N', dataLakeId: 'acme', summaryTrigger: 'manual' }), res);

    expect('summaryTrigger' in paramsOf()).toBe(false);
    expect(paramsOf().retrievalTags).toEqual(['datalake:acme']);
  });

  it('forwards the actual notebook-retention resolver to the creation service', async () => {
    const { res } = makeRes();
    await run(post({ name: 'Bound notebook' }), res);
    expect(h.createSession.mock.calls[0][2].resolveRetentionOrganization).toBe(resolveRetentionOrganization);
  });

  it('leaves an ordinary create untouched when no trigger is sent', async () => {
    const { res } = makeRes();

    await run(post({ name: 'N' }), res);

    expect('summaryTrigger' in paramsOf()).toBe(false);
    expect(paramsOf().name).toBe('N');
  });
});
