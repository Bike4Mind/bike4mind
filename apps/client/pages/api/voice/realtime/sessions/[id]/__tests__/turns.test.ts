import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';
import { createMethodGuard } from '@bike4mind/server-utils/utils/allowedMethods';

type RouteHandler = (req: unknown, res: unknown) => unknown;

const h = vi.hoisted(() => ({
  postHandler: null as null | RouteHandler,
  allowedMethods: undefined as undefined | readonly string[],
  auth: undefined as unknown,
  findByIdAndUserId: vi.fn(),
  upsertRealtimeVoiceTurn: vi.fn(),
  getSettingsMap: vi.fn(),
}));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: (options: { allowedMethods?: readonly string[]; auth?: unknown }) => {
    h.allowedMethods = options.allowedMethods;
    h.auth = options.auth;
    const chain = {
      post: (fn: RouteHandler) => {
        h.postHandler = fn;
        return chain;
      },
    };
    return chain;
  },
}));
vi.mock('@bike4mind/database/models/infra/ops/AdminSettingsModel', () => ({ adminSettingsRepository: {} }));
vi.mock('@bike4mind/database/models/auth/SessionModel', () => ({
  sessionRepository: { findByIdAndUserId: h.findByIdAndUserId },
}));
vi.mock('@bike4mind/database/models/content/QuestModel', () => ({
  questRepository: { upsertRealtimeVoiceTurn: h.upsertRealtimeVoiceTurn },
}));
vi.mock('@bike4mind/utils/settings', () => ({
  getSettingsMap: h.getSettingsMap,
  getSettingsValue: (name: string, settings: Record<string, unknown>) => settings[name],
}));

await import('../turns');

const SESSION_ID = '0123456789abcdef01234567';

const post = async (id: string, body: unknown) => {
  const { req, res } = createMocks({ method: 'POST', query: { id }, body: body as Record<string, unknown> });
  Object.assign(req, { user: { id: 'user-1' } });
  try {
    await h.postHandler!(req, res);
  } catch (error) {
    return { status: (error as { statusCode?: number }).statusCode, res };
  }
  return { status: res._getStatusCode(), res };
};

const questDoc = {
  toJSON: () => ({
    id: 'q1',
    sessionId: SESSION_ID,
    type: 'message',
    prompt: 'Hi',
    replies: ['Hello'],
    status: 'done',
    timestamp: new Date('2026-12-01T00:00:00Z'),
    promptMeta: { session: { id: SESSION_ID, userId: 'user-1', inputMode: 'voice' } },
  }),
};

describe('POST /api/voice/realtime/sessions/{id}/turns', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    h.getSettingsMap.mockResolvedValue({ voiceRealtimeEnabled: true });
    h.findByIdAndUserId.mockResolvedValue({ id: SESSION_ID });
    h.upsertRealtimeVoiceTurn.mockResolvedValue(questDoc);
  });

  it('accepts a signed-in browser only, never an API key', () => {
    expect(h.auth).toBe('jwtOnly');
  });

  it('answers non-POST methods with 405 ahead of the handler', () => {
    expect(h.allowedMethods).toEqual(['POST']);
    expect(createMethodGuard(h.allowedMethods!)('GET').allowed).toBe(false);
  });

  it('404s an invalid session id', async () => {
    expect((await post('nope', { turnId: 't1', prompt: 'Hi', reply: '' })).status).toBe(404);
    expect(h.upsertRealtimeVoiceTurn).not.toHaveBeenCalled();
  });

  it('404s a session the caller does not own', async () => {
    h.findByIdAndUserId.mockResolvedValue(null);
    expect((await post(SESSION_ID, { turnId: 't1', prompt: 'Hi', reply: '' })).status).toBe(404);
    expect(h.findByIdAndUserId).toHaveBeenCalledWith(SESSION_ID, 'user-1');
    expect(h.upsertRealtimeVoiceTurn).not.toHaveBeenCalled();
  });

  it('403s when realtime voice is off', async () => {
    h.getSettingsMap.mockResolvedValue({ voiceRealtimeEnabled: false });
    expect((await post(SESSION_ID, { turnId: 't1', prompt: 'Hi', reply: '' })).status).toBe(403);
    expect(h.upsertRealtimeVoiceTurn).not.toHaveBeenCalled();
  });

  it.each([
    ['a missing body', undefined],
    ['both texts blank after trim', { turnId: 't1', prompt: '  ', reply: '\n' }],
    ['an oversize prompt', { turnId: 't1', prompt: 'a'.repeat(20001), reply: '' }],
    ['an oversize reply', { turnId: 't1', prompt: '', reply: 'a'.repeat(20001) }],
    ['a bad turn id', { turnId: 'has space', prompt: 'Hi', reply: '' }],
    ['an overlong turn id', { turnId: 'a'.repeat(65), prompt: 'Hi', reply: '' }],
    ['a non-string prompt', { turnId: 't1', prompt: 5, reply: '' }],
  ])('400s %s', async (_name, body) => {
    expect((await post(SESSION_ID, body)).status).toBe(400);
    expect(h.upsertRealtimeVoiceTurn).not.toHaveBeenCalled();
  });

  it('saves the trimmed turn and returns the quest', async () => {
    const { status, res } = await post(SESSION_ID, { turnId: 't1', prompt: '  Hi ', reply: ' Hello\n' });

    expect(status).toBe(200);
    expect(h.upsertRealtimeVoiceTurn).toHaveBeenCalledWith(SESSION_ID, 't1', 'user-1', {
      prompt: 'Hi',
      reply: 'Hello',
    });
    const { quest } = JSON.parse(res._getData());
    expect(quest).toMatchObject({
      id: 'q1',
      sessionId: SESSION_ID,
      prompt: 'Hi',
      replies: ['Hello'],
      status: 'done',
      promptMeta: { session: { inputMode: 'voice' } },
    });
    expect(quest.timestamp).toBe('2026-12-01T00:00:00.000Z');
  });
});
