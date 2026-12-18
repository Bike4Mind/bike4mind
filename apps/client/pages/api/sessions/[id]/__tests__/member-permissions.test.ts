// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';

type RouteHandler = (req: unknown, res: unknown) => unknown;

const h = vi.hoisted(() => ({
  patchHandler: null as null | RouteHandler,
  baseApiOptions: undefined as unknown,
  setSessionMemberPermissions: vi.fn(),
  withTransaction: vi.fn(async (work: () => unknown) => work()),
}));

vi.mock('@server/middlewares/baseApi', () => {
  const chain = {
    patch: (fn: RouteHandler) => {
      h.patchHandler = fn;
      return chain;
    },
  };
  return {
    baseApi: (options: unknown) => {
      h.baseApiOptions = options;
      return chain;
    },
  };
});
vi.mock('@bike4mind/services', () => ({
  sharingService: { setSessionMemberPermissions: h.setSessionMemberPermissions },
}));
vi.mock('@bike4mind/database', () => ({
  sessionRepository: {},
  fabFileRepository: {},
  userRepository: {},
  organizationRepository: {},
  withTransaction: h.withTransaction,
}));

await import('../member-permissions');

const call = (body: unknown, query: Record<string, string> = { id: 'session-1' }) => {
  const { req, res } = createMocks({ method: 'PATCH', query, body: body as Record<string, unknown> });
  Object.assign(req, { user: { id: 'owner-1' } });
  return { run: () => h.patchHandler!(req, res), res };
};

describe('PATCH /api/sessions/[id]/member-permissions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.setSessionMemberPermissions.mockResolvedValue({ id: 'session-1', users: [], systemPromptText: 'secret' });
  });

  it('refuses API keys', () => {
    expect(h.baseApiOptions).toEqual({ auth: 'jwtOnly' });
  });

  it('changes the member inside a transaction and redacts the response', async () => {
    const { run, res } = call({ userId: 'member-1', permissions: ['read', 'update'], id: 'another-session' });

    await run();

    expect(h.withTransaction).toHaveBeenCalledTimes(1);
    expect(h.setSessionMemberPermissions).toHaveBeenCalledWith(
      'owner-1',
      { id: 'session-1', userId: 'member-1', permissions: ['read', 'update'] },
      expect.anything()
    );
    expect(res._getJSONData()).not.toHaveProperty('systemPromptText');
  });

  it.each([
    ['no member', { permissions: ['read'] }],
    ['no permissions', { userId: 'member-1', permissions: [] }],
    ['an unknown permission', { userId: 'member-1', permissions: ['read', 'own'] }],
  ])('rejects a body with %s', async (_name, body) => {
    await expect(call(body).run()).rejects.toThrow();
    expect(h.setSessionMemberPermissions).not.toHaveBeenCalled();
  });
});
