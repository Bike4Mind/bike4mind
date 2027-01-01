import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * The route stamps the session's origin from how the request authenticated, passed to createSession
 * as an option. A body-supplied `origin` must never become the stamp.
 */
const h = vi.hoisted(() => ({
  createSession: vi.fn(),
  findByIdAndUpdate: vi.fn(),
  logEvent: vi.fn(),
  createActivity: vi.fn(),
  withSpaceReach: vi.fn(),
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
vi.mock('@bike4mind/database/models/content/ActivityModel', () => ({
  activityRepository: { createActivity: h.createActivity },
}));
vi.mock('@bike4mind/server-utils/auth/spaceReach', () => ({ withSpaceReach: h.withSpaceReach }));
vi.mock('@bike4mind/server-utils/utils/analyticsLog', () => ({ logEvent: h.logEvent }));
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

import { attachSpaceReach, spaceReachOf } from '@bike4mind/common';
import { get as projectGet } from '@bike4mind/services/projectService';
import handler from '../index';

const makeRes = () => {
  const json = vi.fn();
  return { json, status: vi.fn(() => ({ json })) } as never;
};
const post = (body: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  ({ method: 'POST', user: { id: 'u1' }, ability: {}, headers: {}, body, ...extra }) as never;
const run = (req: unknown) => (handler as (req: unknown, res: unknown) => Promise<void>)(req, makeRes());
const optionsOf = () => h.createSession.mock.calls[0][3] as { origin?: unknown } | undefined;

describe('POST /api/v1/sessions - origin stamping', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.createSession.mockResolvedValue({ id: 's1', name: 'New Notebook', knowledgeIds: [], agentIds: [] });
    h.findByIdAndUpdate.mockResolvedValue(undefined);
  });

  it('stamps api with the key id for an API-key request', async () => {
    await run(post({ name: 'N' }, { apiKeyInfo: { keyId: 'key-1', scopes: [] } }));
    expect(optionsOf()?.origin).toEqual({ channel: 'api', apiKeyId: 'key-1' });
  });

  it('stamps web for a JWT request', async () => {
    await run(post({ name: 'N' }));
    expect(optionsOf()?.origin).toEqual({ channel: 'web' });
  });

  it('stamps cli for a JWT request from the CLI', async () => {
    await run(post({ name: 'N' }, { headers: { 'x-b4m-client': 'b4m-cli/2.0.0' } }));
    expect(optionsOf()?.origin).toEqual({ channel: 'cli' });
  });

  it('never takes the origin from the body', async () => {
    await run(post({ name: 'N', origin: { channel: 'slack' } }, { apiKeyInfo: { keyId: 'key-1', scopes: [] } }));
    expect(optionsOf()?.origin).toEqual({ channel: 'api', apiKeyId: 'key-1' });
  });
});

describe('POST /api/v1/sessions - temporary session side effects', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.findByIdAndUpdate.mockResolvedValue(undefined);
  });

  it('logs no project add and no session name for a temporary session asked into a project', async () => {
    h.createSession.mockResolvedValue({
      id: 's1',
      name: 'my first prompt',
      retentionMode: 'temporary',
      knowledgeIds: [],
      agentIds: [],
    });
    await run(post({ name: 'my first prompt', projectId: 'a'.repeat(24), retentionMode: 'temporary' }));
    expect(projectGet).not.toHaveBeenCalled();
    expect(h.logEvent).toHaveBeenCalledTimes(1);
    expect(h.logEvent.mock.calls[0][0].metadata.sessionName).toBe('');
  });

  it('still logs the project add and the session name for a standard session in a project', async () => {
    const projectId = 'a'.repeat(24);
    h.createSession.mockResolvedValue({ id: 's1', name: 'Plan', knowledgeIds: [], agentIds: [] });
    vi.mocked(projectGet).mockResolvedValueOnce({ name: 'P' } as never);
    await run(post({ name: 'Plan', projectId }));
    expect(projectGet).toHaveBeenCalledWith('u1', { id: projectId }, expect.anything());
    expect(h.logEvent).toHaveBeenCalledTimes(2);
    expect(h.logEvent.mock.calls[0][0].metadata.sessionName).toBe('Plan');
    expect(h.createActivity).toHaveBeenCalledWith(
      expect.anything(),
      { type: 'Project', id: projectId },
      expect.anything()
    );
  });
});

describe('POST /api/v1/sessions - Space reach for agent picks', () => {
  const agentId = 'b'.repeat(24);
  const reach = { spaceIds: ['sp1'], organizationIds: [] };

  beforeEach(() => {
    vi.clearAllMocks();
    h.createSession.mockResolvedValue({ id: 's1', name: 'N', knowledgeIds: [], agentIds: [] });
    h.findByIdAndUpdate.mockResolvedValue(undefined);
    h.withSpaceReach.mockImplementation(async (user: object) => attachSpaceReach(user, reach));
  });

  it('passes a spaceReach resolved from a bare user id when agentIds are posted', async () => {
    const user = { id: 'u1' };
    await run(post({ name: 'N', agentIds: [agentId] }, { user }));
    expect(h.withSpaceReach).toHaveBeenCalledWith({ id: 'u1' });
    expect(h.withSpaceReach.mock.calls[0][0]).not.toBe(user);
    expect(spaceReachOf(user)).toBeUndefined();
    const options = optionsOf() as { spaceReach?: unknown };
    expect(options.spaceReach).toEqual(reach);
  });

  it('passes no spaceReach and resolves none when no agentIds are posted', async () => {
    await run(post({ name: 'N' }));
    expect(h.withSpaceReach).not.toHaveBeenCalled();
    expect(optionsOf()).not.toHaveProperty('spaceReach');
  });
});
