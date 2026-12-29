import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';
import { NotFoundError } from '@bike4mind/server-utils/utils/errors';

type RouteHandler = (req: unknown, res: unknown) => unknown;

const h = vi.hoisted(() => ({
  postHandler: null as null | RouteHandler,
  findByIdAndUserId: vi.fn(),
  recordVoiceActivity: vi.fn(),
  verifyVoiceSessionToken: vi.fn(),
  logInfo: vi.fn(),
  recordRequestFeatureUsed: vi.fn(),
}));

vi.mock('@bike4mind/server-utils/analytics/featureUsed', () => ({
  recordRequestFeatureUsed: h.recordRequestFeatureUsed,
}));

vi.mock('@server/middlewares/baseApi', () => {
  const chain = {
    post: (fn: RouteHandler) => {
      h.postHandler = fn;
      return chain;
    },
  };
  return { baseApi: () => chain };
});
vi.mock('@bike4mind/database', () => ({
  sessionRepository: { findByIdAndUserId: h.findByIdAndUserId, recordVoiceActivity: h.recordVoiceActivity },
}));

vi.mock('@server/voice/voiceSessionToken', () => ({ verifyVoiceSessionToken: h.verifyVoiceSessionToken }));

await import('../activity');

const SESSION_ID = '0123456789abcdef01234567';

const HOLD_STARTED = '2026-10-12T12:00:00.000Z';
const claims = (over: Record<string, unknown> = {}) => ({
  userId: 'user-1',
  organizationId: '',
  sessionId: SESSION_ID,
  reasoningModelId: 'm',
  voiceHoldStartedAt: HOLD_STARTED,
  ...over,
});

const post = async (id: string, body: Record<string, unknown> = {}) => {
  const { req, res } = createMocks({ method: 'POST', query: { id }, body });
  Object.assign(req, { user: { id: 'user-1' }, logger: { info: h.logInfo } });
  await h.postHandler!(req, res);
  return res;
};

describe('POST /api/voice/v2/sessions/{id}/activity', () => {
  beforeEach(() => vi.resetAllMocks());

  it("records activity on the caller's own session", async () => {
    h.findByIdAndUserId.mockResolvedValue({ id: SESSION_ID });

    const res = await post(SESSION_ID);

    expect(res._getStatusCode()).toBe(204);
    expect(h.findByIdAndUserId).toHaveBeenCalledWith(SESSION_ID, 'user-1');
    expect(h.recordVoiceActivity).toHaveBeenCalledWith(SESSION_ID, expect.any(Date), null);
  });

  it('counts voice use for the request when the beat reaches an open call', async () => {
    h.findByIdAndUserId.mockResolvedValue({ id: SESSION_ID });
    h.recordVoiceActivity.mockResolvedValue(true);

    await post(SESSION_ID);

    expect(h.recordRequestFeatureUsed).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ user: { id: 'user-1' } }),
      'voice'
    );
  });

  it('does not count voice use when the session has no open call', async () => {
    h.findByIdAndUserId.mockResolvedValue({ id: SESSION_ID });
    h.recordVoiceActivity.mockResolvedValue(false);

    await post(SESSION_ID);

    expect(h.recordRequestFeatureUsed).not.toHaveBeenCalled();
  });

  it("marks only the hold the call's session token names", async () => {
    h.findByIdAndUserId.mockResolvedValue({ id: SESSION_ID });
    h.verifyVoiceSessionToken.mockReturnValue(claims());

    const res = await post(SESSION_ID, { sessionToken: 'tok' });

    expect(res._getStatusCode()).toBe(204);
    expect(h.verifyVoiceSessionToken).toHaveBeenCalledWith('tok');
    expect(h.recordVoiceActivity).toHaveBeenCalledWith(SESSION_ID, expect.any(Date), new Date(HOLD_STARTED));
  });

  it.each([
    [
      'does not verify',
      () =>
        h.verifyVoiceSessionToken.mockImplementation(() => {
          throw new Error('bad');
        }),
    ],
    ['names another session', () => h.verifyVoiceSessionToken.mockReturnValue(claims({ sessionId: 'other' }))],
    ['names another user', () => h.verifyVoiceSessionToken.mockReturnValue(claims({ userId: 'user-2' }))],
  ])('records nothing when the token %s', async (_label, prime) => {
    h.findByIdAndUserId.mockResolvedValue({ id: SESSION_ID });
    prime();

    const res = await post(SESSION_ID, { sessionToken: 'tok' });

    expect(res._getStatusCode()).toBe(204);
    expect(h.recordVoiceActivity).not.toHaveBeenCalled();
    expect(h.recordRequestFeatureUsed).not.toHaveBeenCalled();
  });

  it('logs the connect step timings a first beat carries', async () => {
    h.findByIdAndUserId.mockResolvedValue({ id: SESSION_ID });

    const res = await post(SESSION_ID, {
      connectTimings: { session: 640, mic1Done: 910, connected: 3120, stalls: 2, stallMs: 650, worstStallAt: 700 },
    });

    expect(res._getStatusCode()).toBe(204);
    expect(h.recordVoiceActivity).toHaveBeenCalledTimes(1);
    expect(h.logInfo).toHaveBeenCalledWith('[voice/activity] connect timings', {
      sessionId: SESSION_ID,
      session: 640,
      mic1Done: 910,
      connected: 3120,
      stalls: 2,
      stallMs: 650,
      worstStallAt: 700,
    });
  });

  it.each([
    ['name an unknown step', { session: 640, extra: 1 }],
    ['are not whole numbers of ms', { session: '640' }],
    ['are negative', { session: -1 }],
    ['are longer than any connect', { session: 10 * 60 * 1000 }],
    ['are not an object', 'fast'],
  ])('logs no timings that %s, and still records the beat', async (_label, connectTimings) => {
    h.findByIdAndUserId.mockResolvedValue({ id: SESSION_ID });

    const res = await post(SESSION_ID, { connectTimings });

    expect(res._getStatusCode()).toBe(204);
    expect(h.recordVoiceActivity).toHaveBeenCalledTimes(1);
    expect(h.logInfo).not.toHaveBeenCalled();
  });

  it('logs nothing for a beat without timings', async () => {
    h.findByIdAndUserId.mockResolvedValue({ id: SESSION_ID });

    await post(SESSION_ID);

    expect(h.logInfo).not.toHaveBeenCalled();
  });

  it("refuses a session the caller doesn't own, without recording anything", async () => {
    h.findByIdAndUserId.mockResolvedValue(null);

    await expect(post(SESSION_ID)).rejects.toThrow(NotFoundError);
    expect(h.recordVoiceActivity).not.toHaveBeenCalled();
  });

  it('refuses a malformed id without querying', async () => {
    await expect(post('not-an-id')).rejects.toThrow(NotFoundError);
    expect(h.findByIdAndUserId).not.toHaveBeenCalled();
  });
});
