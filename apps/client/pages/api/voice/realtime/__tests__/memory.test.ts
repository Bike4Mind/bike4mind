// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';

type RouteHandler = (req: unknown, res: unknown) => unknown;

const h = vi.hoisted(() => ({
  postHandler: null as null | RouteHandler,
  options: undefined as undefined | { auth?: unknown; allowedMethods?: readonly string[] },
  rateLimit: undefined as undefined | { limit: number; windowMs: number; bucket: string },
  settings: {} as Record<string, unknown>,
  facts: vi.fn(),
  assertAi: vi.fn(),
  findSession: vi.fn(),
}));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: (options: { auth?: unknown; allowedMethods?: readonly string[] }) => {
    h.options = options;
    const chain = {
      use: () => chain,
      post: (fn: RouteHandler) => {
        h.postHandler = fn;
        return chain;
      },
    };
    return chain;
  },
}));
vi.mock('@bike4mind/server-utils/middlewares/rateLimit', () => ({
  rateLimit: (options: { limit: number; windowMs: number; bucket: string }) => {
    h.rateLimit = options;
    return () => {};
  },
}));
vi.mock('@bike4mind/database/models/infra/ops/AdminSettingsModel', () => ({ adminSettingsRepository: {} }));
vi.mock('@bike4mind/database/models/auth/SessionModel', () => ({
  sessionRepository: { findByIdAndUserId: h.findSession },
}));
vi.mock('@bike4mind/utils/settings', () => ({
  getSettingsMap: vi.fn().mockResolvedValue({}),
  getSettingsValue: (name: string) => h.settings[name],
}));
vi.mock('@bike4mind/server-utils/auth/assertAiAccessAllowed', () => ({ assertAiAccessAllowed: h.assertAi }));
vi.mock('@server/voice/realtimeCallerMemory', () => ({ callerMemoryFacts: h.facts }));

await import('../memory');

const SESSION_ID = '0123456789abcdef01234567';
const onOlderMemory = { preferences: { experimentalFeatures: { enableMementos: true } } };
const onNewerMemory = { preferences: { experimentalFeatures: { enableMementosV2: true } } };
const memoryNeverTurnedOn = { preferences: { experimentalFeatures: {} } };

const post = async (body: unknown, user: Record<string, unknown> = onOlderMemory) => {
  const { req, res } = createMocks({ method: 'POST', body: body as Record<string, unknown> });
  Object.assign(req, { user: { id: 'user-1', ...user } });
  try {
    await h.postHandler!(req, res);
  } catch (error) {
    return { status: (error as { statusCode?: number }).statusCode, body: undefined };
  }
  return { status: res._getStatusCode(), body: res._getJSONData() as { facts: string[] } };
};

describe('POST /api/voice/realtime/memory', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.settings = { voiceRealtimeEnabled: true, EnableMementos: true };
    h.facts.mockResolvedValue(['Lives in Lisbon']);
  });

  it('is a browser-only POST route with its own hourly budget', () => {
    expect(h.options).toMatchObject({ auth: 'jwtOnly', allowedMethods: ['POST'] });
    expect(h.rateLimit).toEqual({ limit: 240, windowMs: 60 * 60 * 1000, bucket: 'voice-realtime-memory' });
  });

  it('returns the top facts when the body has no query', async () => {
    const { status, body } = await post({});

    expect(status).toBe(200);
    expect(body).toEqual({ facts: ['Lives in Lisbon'] });
    expect(h.facts).toHaveBeenCalledWith('user-1', { query: undefined, ledger: false });
  });

  it('passes a trimmed query through', async () => {
    await post({ query: '  my dog ' });

    expect(h.facts).toHaveBeenCalledWith('user-1', { query: 'my dog', ledger: false });
  });

  it('treats a blank query as no query', async () => {
    await post({ query: '   ' });

    expect(h.facts).toHaveBeenCalledWith('user-1', { query: undefined, ledger: false });
  });

  it('rejects a query over 500 characters with 400', async () => {
    const { status } = await post({ query: 'x'.repeat(501) });

    expect(status).toBe(400);
    expect(h.facts).not.toHaveBeenCalled();
  });

  it('rejects a query that is not text with 400', async () => {
    const { status } = await post({ query: { $ne: '' } });

    expect(status).toBe(400);
    expect(h.facts).not.toHaveBeenCalled();
  });

  it('refuses with 403 when realtime voice is off', async () => {
    h.settings.voiceRealtimeEnabled = false;

    const { status } = await post({});

    expect(status).toBe(403);
    expect(h.facts).not.toHaveBeenCalled();
  });

  it('refuses a caller whose AI access is off before reading anything', async () => {
    h.assertAi.mockImplementationOnce(() => {
      throw Object.assign(new Error('AI features are disabled'), { statusCode: 403 });
    });

    const { status } = await post({});

    expect(status).toBe(403);
    expect(h.facts).not.toHaveBeenCalled();
  });

  it('returns no facts, without reading memory, when memory is off for the caller', async () => {
    h.settings.EnableMementos = false;

    const { status, body } = await post({ query: 'my dog' });

    expect(status).toBe(200);
    expect(body).toEqual({ facts: [] });
    expect(h.facts).not.toHaveBeenCalled();
  });

  it('serves a caller on the newer memory even when the admin setting is off', async () => {
    h.settings.EnableMementos = false;

    const { body } = await post({}, onNewerMemory);

    expect(body).toEqual({ facts: ['Lives in Lisbon'] });
  });

  it('serves a caller on the older memory when the admin setting and their own switch are both on', async () => {
    const { body } = await post({}, onOlderMemory);

    expect(body).toEqual({ facts: ['Lives in Lisbon'] });
    expect(h.facts).toHaveBeenCalledTimes(1);
  });

  it('reads the mementos alone for a caller on the older memory only, as chat does', async () => {
    await post({}, onOlderMemory);

    expect(h.facts).toHaveBeenCalledWith('user-1', { query: undefined, ledger: false });
  });

  it('reads the newer memory too for a caller on it', async () => {
    h.settings.EnableMementos = false;

    await post({ query: 'my dog' }, onNewerMemory);

    expect(h.facts).toHaveBeenCalledWith('user-1', { query: 'my dog', ledger: true });
  });

  it('reads the newer memory too for a caller with both switches on', async () => {
    await post({}, { preferences: { experimentalFeatures: { enableMementos: true, enableMementosV2: true } } });

    expect(h.facts).toHaveBeenCalledWith('user-1', { query: undefined, ledger: true });
  });

  it('returns no facts for a caller who has not turned their own memory on, whatever the admin setting', async () => {
    const { status, body } = await post({}, memoryNeverTurnedOn);

    expect(status).toBe(200);
    expect(body).toEqual({ facts: [] });
    expect(h.facts).not.toHaveBeenCalled();
  });

  describe('in a notebook', () => {
    it('reads memory in an ordinary notebook of the caller', async () => {
      h.findSession.mockResolvedValue({ id: SESSION_ID });

      const { body } = await post({ sessionId: SESSION_ID, query: 'my dog' });

      expect(h.findSession).toHaveBeenCalledWith(SESSION_ID, 'user-1');
      expect(body).toEqual({ facts: ['Lives in Lisbon'] });
      expect(h.facts).toHaveBeenCalledWith('user-1', { query: 'my dog', ledger: false });
    });

    it('returns no facts, without reading memory, in a temporary notebook', async () => {
      h.findSession.mockResolvedValue({ id: SESSION_ID, retentionMode: 'temporary' });

      const { status, body } = await post({ sessionId: SESSION_ID });

      expect(status).toBe(200);
      expect(body).toEqual({ facts: [] });
      expect(h.facts).not.toHaveBeenCalled();
    });

    it("answers 404 for a notebook that is not the caller's", async () => {
      h.findSession.mockResolvedValue(null);

      const { status } = await post({ sessionId: SESSION_ID });

      expect(status).toBe(404);
      expect(h.facts).not.toHaveBeenCalled();
    });

    it('answers 404 for a notebook id that is not an id', async () => {
      const { status } = await post({ sessionId: 'nope' });

      expect(status).toBe(404);
      expect(h.findSession).not.toHaveBeenCalled();
      expect(h.facts).not.toHaveBeenCalled();
    });

    it('looks up no notebook when none is named', async () => {
      await post({});

      expect(h.findSession).not.toHaveBeenCalled();
    });
  });
});
