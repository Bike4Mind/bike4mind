import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ADMIN_ASSISTANT_SURFACE, ForbiddenError } from '@bike4mind/common';

/**
 * A registered product surface is entitlement-gated at create time, the same rule clone/fork/move
 * apply (canUseSurface). An unregistered surface string passes through untouched: private modules
 * create their sessions that way and this repo does not know their names.
 */
const h = vi.hoisted(() => ({
  createSession: vi.fn(),
  findByIdAndUpdate: vi.fn(),
  getRequestEntitlements: vi.fn(),
}));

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
vi.mock('@bike4mind/server-utils/entitlements/index', () => ({ getRequestEntitlements: h.getRequestEntitlements }));
vi.mock('@bike4mind/server-utils/utils/analyticsLog', () => ({ logEvent: vi.fn() }));
vi.mock('@bike4mind/server-utils/dataLakes/toAccessContext', () => ({ toAccessContext: vi.fn() }));
vi.mock('@bike4mind/services/sessionService/create', () => ({ createSession: h.createSession }));
vi.mock('@bike4mind/services/sessionService/resolveLakeSessionDefaults', () => ({
  resolveLakeSessionDefaults: vi.fn(),
}));
vi.mock('@bike4mind/services/dataLakeService/assertLakeAccess', () => ({ assertLakeAccess: vi.fn() }));
vi.mock('@bike4mind/services/dataLakeService/authorizeLakeManage', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  resolveCanManageLake: vi.fn(),
}));
vi.mock('@bike4mind/services/projectService', () => ({ get: vi.fn() }));

import handler from '../index';
import { FIXTURE_WORKSPACE_ID } from '@client/__tests__/fixtures/workspaceSurfaces';

vi.mock(
  '@bike4mind/server-utils/premium-generated/premiumWorkspaceSurfaces.generated',
  () => import('@client/__tests__/fixtures/workspaceSurfaces')
);

const makeRes = () => {
  const json = vi.fn();
  return { json, status: vi.fn(() => ({ json })) } as never;
};
const post = (body: Record<string, unknown>, user: Record<string, unknown> = { id: 'u1', tags: [] }) =>
  ({ method: 'POST', user, ability: {}, body }) as never;
const run = (req: unknown) => (handler as (req: unknown, res: unknown) => Promise<void>)(req, makeRes());

describe('POST /api/v1/sessions - surface entitlement', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.createSession.mockResolvedValue({ id: 's1', name: 'N', knowledgeIds: [], agentIds: [] });
    h.findByIdAndUpdate.mockResolvedValue(undefined);
    h.getRequestEntitlements.mockResolvedValue(['base']);
  });

  it('403s a workspace session for a caller without the entitlement', async () => {
    await expect(run(post({ name: 'N', surface: FIXTURE_WORKSPACE_ID }))).rejects.toBeInstanceOf(ForbiddenError);
    expect(h.createSession).not.toHaveBeenCalled();
  });

  it('creates a workspace session for an entitled caller', async () => {
    h.getRequestEntitlements.mockResolvedValue(['base', 'acme:pro']);

    await run(post({ name: 'N', surface: FIXTURE_WORKSPACE_ID }));

    expect(h.createSession.mock.calls[0][1]).toMatchObject({ surface: FIXTURE_WORKSPACE_ID });
  });

  it('lets an admin create a workspace session without the entitlement', async () => {
    await run(post({ name: 'N', surface: FIXTURE_WORKSPACE_ID }, { id: 'u1', isAdmin: true }));

    expect(h.createSession).toHaveBeenCalled();
  });

  it('passes an unregistered surface through without an entitlement read', async () => {
    await run(post({ name: 'N', surface: 'some-private-surface' }));

    expect(h.getRequestEntitlements).not.toHaveBeenCalled();
    expect(h.createSession.mock.calls[0][1]).toMatchObject({ surface: 'some-private-surface' });
  });

  it('403s an admin-assistant session for a non-admin caller', async () => {
    await expect(run(post({ name: 'N', surface: ADMIN_ASSISTANT_SURFACE }))).rejects.toBeInstanceOf(ForbiddenError);
    await expect(
      run(post({ name: 'N', surface: ADMIN_ASSISTANT_SURFACE }, { id: 'u1', isAdmin: 'true' }))
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect(h.createSession).not.toHaveBeenCalled();
  });

  it('creates an admin-assistant session for an admin caller', async () => {
    await run(post({ name: 'N', surface: ADMIN_ASSISTANT_SURFACE }, { id: 'u1', isAdmin: true }));

    expect(h.createSession.mock.calls[0][1]).toMatchObject({ surface: ADMIN_ASSISTANT_SURFACE });
  });

  it('does not read entitlements for an ordinary main-list create', async () => {
    await run(post({ name: 'N' }));

    expect(h.getRequestEntitlements).not.toHaveBeenCalled();
    expect(h.createSession).toHaveBeenCalled();
  });
});
