// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';

type Middleware = (req: unknown, res: unknown, next: () => void) => void;
type RouteHandler = (req: unknown, res: unknown) => unknown;

const h = vi.hoisted(() => ({
  middlewares: [] as Middleware[],
  getHandler: null as null | RouteHandler,
  settings: {} as Record<string, unknown>,
  assertAgent: vi.fn(),
  logError: vi.fn(),
}));

// Runs adminApi's own permission middleware ahead of the route, as baseApi would.
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const chain = {
      use: (fn: Middleware) => {
        h.middlewares.push(fn);
        return chain;
      },
      get: (fn: RouteHandler) => {
        h.getHandler = fn;
        return chain;
      },
    };
    return chain;
  },
}));
vi.mock('@bike4mind/database/models/infra/ops/AdminSettingsModel', () => ({ adminSettingsRepository: {} }));
vi.mock('@bike4mind/utils/settings', () => ({
  getSettingsMap: vi.fn().mockResolvedValue({}),
  getSettingsValue: (name: string) => h.settings[name],
}));
vi.mock('@server/voice/realtimeVoiceAgent', () => ({ assertRealtimeAgentReady: h.assertAgent }));

await import('../agent-voices');

const get = async (user: Record<string, unknown> = { id: 'admin-1', isAdmin: true }) => {
  const { req, res } = createMocks({ method: 'GET' });
  Object.assign(req, { user, logger: { info: vi.fn(), error: h.logError } });
  for (const middleware of h.middlewares) middleware(req, res, () => undefined);
  await h.getHandler!(req, res);
  return res;
};

describe('GET /api/admin/voice-realtime/agent-voices', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.settings = { voiceRealtimeAgentId: 'agent-secret-id', elevenLabsServerApiKey: 'el-secret-key' };
    h.assertAgent.mockResolvedValue({
      voiceOverride: true,
      liveVoiceLabels: ['Sarah', 'Nova'],
      supportedVoices: [{ label: 'Sarah', voiceId: 'sarah-id' }, { label: 'Nova' }],
    });
  });

  it("returns the agent's supported voices and whether it takes a chosen voice", async () => {
    const res = await get();

    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toEqual({
      voiceOverride: true,
      supported: [{ label: 'Sarah', voiceId: 'sarah-id' }, { label: 'Nova' }],
    });
    expect(h.assertAgent).toHaveBeenCalledWith('el-secret-key', 'agent-secret-id');
  });

  it('refuses an admin without settings:manage', async () => {
    await expect(get({ id: 'support-1', isAdmin: false, adminPermissions: ['support:read'] })).rejects.toThrow();
    expect(h.assertAgent).not.toHaveBeenCalled();
  });

  it.each(['voiceRealtimeAgentId', 'elevenLabsServerApiKey'])(
    'says the agent is not configured without %s',
    async key => {
      delete h.settings[key];
      const res = await get();

      expect(res._getStatusCode()).toBe(200);
      expect(res._getJSONData()).toEqual({ voiceOverride: false, supported: [], error: 'not_configured' });
      expect(h.assertAgent).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['refuses the agent', new Error('agent fetch failed with status 401')],
    ['cannot reach the provider', new TypeError('fetch failed')],
  ])('still answers 200 when the agent check %s, with no upstream detail', async (_, error) => {
    h.assertAgent.mockRejectedValue(error);
    const res = await get();

    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toEqual({ voiceOverride: false, supported: [], error: 'agent_unavailable' });
    expect(h.logError).toHaveBeenCalledWith('[admin/voice-realtime/agent-voices] agent check failed', {
      err: error.message,
    });
  });

  it('never puts the key or the agent id in the body or the log', async () => {
    h.assertAgent.mockRejectedValue(new Error('boom'));
    const res = await get();

    const seen = JSON.stringify([res._getJSONData(), h.logError.mock.calls]);
    expect(seen).not.toContain('el-secret-key');
    expect(seen).not.toContain('agent-secret-id');
  });
});
