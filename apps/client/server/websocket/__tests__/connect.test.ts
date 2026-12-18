import { describe, it, expect, vi, beforeEach, Mock } from 'vitest';

/**
 * Regression test for the web `$connect` credential swap: the web client now
 * presents a single-use `?ticket=<t>` instead of the session JWT in the URL.
 * These pin the ticket path (atomic consume + tokenVersion kill-switch), the
 * removal of the legacy `?token=` query path, and the reject-when-neither case.
 *
 * withWebSocketContext is stubbed to the identity wrapper so `func` is invoked
 * as the raw handler; only the DB / verify seams are mocked.
 */

const h = vi.hoisted(() => ({
  consume: vi.fn(),
  findById: vi.fn(),
  connectionCreate: vi.fn(),
  isTokenVersionCurrent: vi.fn(),
  verifyToken: vi.fn(),
  verifyApiKey: vi.fn(),
  assertAccountStateUsable: vi.fn(),
  assertRealtimeSessionActive: vi.fn(),
  isMfaEnrollmentOwed: vi.fn(),
}));

const GATEWAY_CAP_EXPIRY = new Date('2030-01-01T02:00:00Z');
vi.mock('@server/websocket/realtimeSession', () => ({
  gatewayCapExpiry: () => GATEWAY_CAP_EXPIRY,
  assertRealtimeSessionActive: h.assertRealtimeSessionActive,
}));

vi.mock('@bike4mind/server-utils/websocket/utils', () => ({
  withWebSocketContext: (handler: (event: unknown, context: unknown, logger: unknown) => Promise<unknown>) => handler,
}));

vi.mock('@bike4mind/database', () => ({
  Connection: { create: h.connectionCreate },
  User: { findById: h.findById },
  wsConnectTicketRepository: { consume: h.consume },
}));

vi.mock('@bike4mind/services', () => ({
  isTokenVersionCurrent: h.isTokenVersionCurrent,
  // Legacy rollout tokens carry no `typ`, which the real guard accepts.
  isTokenTypeAcceptable: () => true,
}));
vi.mock('@bike4mind/observability', () => ({ Logger: class {} }));
vi.mock('@bike4mind/common', async importOriginal => ({
  LiveHandoffRegistrationSchema: (await importOriginal<typeof import('@bike4mind/common')>())
    .LiveHandoffRegistrationSchema,
  ApiKeyScope: { AI_GENERATE: 'ai_generate', AI_CHAT: 'ai_chat', CC_BRIDGE: 'cc_bridge' },
}));
// The IP-block refusal path is covered in ../connect.test.ts; this suite stubs @bike4mind/common,
// which the real gate needs.
vi.mock('@server/middlewares/checkBlockedIP', () => ({ ipBlockRefusal: async () => null }));
vi.mock('@server/auth/tokenGenerator', () => ({ authTokenGenerator: { verifyToken: h.verifyToken } }));
vi.mock('@bike4mind/server-utils/cli/auth', () => ({ verifyApiKey: h.verifyApiKey }));
vi.mock('@bike4mind/server-utils/auth/assertAccountStateUsable', () => ({
  assertAccountStateUsable: h.assertAccountStateUsable,
}));
vi.mock('@bike4mind/server-utils/auth/mfaEnforcement', () => ({
  isMfaEnrollmentOwed: h.isMfaEnrollmentOwed,
  MFA_ENROLLMENT_REQUIRED_MESSAGE: 'MFA enrollment required.',
}));
vi.mock('@bike4mind/server-utils/utils/errors', () => ({
  UnauthorizedError: class UnauthorizedError extends Error {},
}));

import { func } from '../connect';

type Handler = (event: unknown, context: unknown, logger: unknown) => Promise<{ statusCode: number }>;
const call = (event: unknown) => (func as unknown as Handler)(event, {}, { warn: vi.fn(), info: vi.fn() });

const eventWith = (queryStringParameters: Record<string, string>, headers: Record<string, string> = {}) => ({
  queryStringParameters,
  headers,
  requestContext: { connectionId: 'conn-1' },
});

describe('web $connect ticket path', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (h.findById as Mock).mockResolvedValue({ id: 'u1', tokenVersion: 5, save: vi.fn() });
    (h.isTokenVersionCurrent as Mock).mockReturnValue(true);
  });

  it('consumes the ticket and opens the connection tagged source web', async () => {
    (h.consume as Mock).mockResolvedValue({ userId: 'u1', tokenVersion: 5, used: true });

    const res = await call(eventWith({ ticket: 't-abc' }));

    expect(res.statusCode).toBe(200);
    expect(h.consume).toHaveBeenCalledWith('t-abc');
    expect(h.verifyToken).not.toHaveBeenCalled();
    expect(h.connectionCreate).toHaveBeenCalledWith(
      expect.objectContaining({ connectionId: 'conn-1', userId: 'u1', source: 'web' })
    );
    // no scopes on a ticket connection
    expect(h.connectionCreate.mock.calls[0][0]).not.toHaveProperty('scopes');
  });

  it('leaves the enrollment gate to the ticket mint, which runs behind the REST gate', async () => {
    (h.consume as Mock).mockResolvedValue({ userId: 'u1', tokenVersion: 5, used: true });
    (h.isMfaEnrollmentOwed as Mock).mockResolvedValue(true);

    const res = await call(eventWith({ ticket: 't-abc' }));

    expect(res.statusCode).toBe(200);
    expect(h.isMfaEnrollmentOwed).not.toHaveBeenCalled();
  });

  it("records the ticket's sid, tokenVersion and auth expiry on the connection", async () => {
    const authExpiresAt = new Date('2030-01-01T00:30:00Z');
    (h.consume as Mock).mockResolvedValue({ userId: 'u1', tokenVersion: 5, sid: 'sid-1', authExpiresAt });

    await call(eventWith({ ticket: 't-abc' }));

    expect(h.assertRealtimeSessionActive).toHaveBeenCalledWith('sid-1', 'u1');
    expect(h.connectionCreate).toHaveBeenCalledWith(
      expect.objectContaining({ sid: 'sid-1', tokenVersion: 5, authExpiresAt })
    );
    expect(h.connectionCreate.mock.calls[0][0]).not.toHaveProperty('apiKeyId');
  });

  it('refuses a ticket whose session has been revoked', async () => {
    (h.consume as Mock).mockResolvedValue({ userId: 'u1', tokenVersion: 5, sid: 'sid-1' });
    (h.assertRealtimeSessionActive as Mock).mockRejectedValueOnce(new Error('Session expired'));

    await expect(call(eventWith({ ticket: 't-abc' }))).rejects.toThrow('Session expired');
    expect(h.connectionCreate).not.toHaveBeenCalled();
  });

  it('registers handoff metadata only for a session-bound ticket', async () => {
    h.consume.mockResolvedValue({ userId: 'u1', tokenVersion: 5, sid: 'sid-1' });
    await call(eventWith({ ticket: 't', handoffPlatform: 'desktop', handoffName: 'My Mac', handoffClientId: 'tab-1' }));
    expect(h.connectionCreate).toHaveBeenLastCalledWith(
      expect.objectContaining({
        handoffPlatform: 'desktop',
        handoffName: 'My Mac',
        handoffClientId: 'tab-1',
        sid: 'sid-1',
      })
    );
    h.consume.mockResolvedValue({ userId: 'u1', tokenVersion: 5 });
    await call(eventWith({ ticket: 't2', handoffPlatform: 'web', handoffName: 'Browser' }));
    expect(h.connectionCreate.mock.calls.at(-1)?.[0]).not.toHaveProperty('handoffPlatform');
  });

  it('still opens the connection without handoff metadata when the registration is invalid', async () => {
    h.consume.mockResolvedValue({ userId: 'u1', tokenVersion: 5, sid: 'sid-1' });
    const warn = vi.fn();
    const res = await (func as unknown as Handler)(
      eventWith({ ticket: 't', handoffPlatform: 'desktop', handoffName: 'x'.repeat(81), handoffClientId: 'tab-1' }),
      {},
      { warn, info: vi.fn() }
    );
    expect(res.statusCode).toBe(200);
    const created = h.connectionCreate.mock.calls.at(-1)?.[0];
    expect(created).toMatchObject({ connectionId: 'conn-1', sid: 'sid-1' });
    for (const key of ['handoffPlatform', 'handoffName', 'handoffClientId']) expect(created).not.toHaveProperty(key);
    expect(warn).toHaveBeenCalledWith('[WS_CONNECT] handoff registration ignored', { issuePaths: ['name'] });
  });

  it('falls back to the gateway cap for a ticket minted without an expiry', async () => {
    (h.consume as Mock).mockResolvedValue({ userId: 'u1', tokenVersion: 5 });

    await call(eventWith({ ticket: 't-abc' }));

    expect(h.connectionCreate).toHaveBeenCalledWith(expect.objectContaining({ authExpiresAt: GATEWAY_CAP_EXPIRY }));
  });

  it('rejects a replayed or expired ticket (consume returns null)', async () => {
    (h.consume as Mock).mockResolvedValue(null);
    await expect(call(eventWith({ ticket: 't-used' }))).rejects.toThrow(/ticket/i);
    expect(h.connectionCreate).not.toHaveBeenCalled();
  });

  it('still fires the tokenVersion kill-switch for a ticket connection', async () => {
    (h.consume as Mock).mockResolvedValue({ userId: 'u1', tokenVersion: 4, used: true });
    (h.isTokenVersionCurrent as Mock).mockReturnValue(false);
    await expect(call(eventWith({ ticket: 't-stale' }))).rejects.toThrow(/expired/i);
    expect(h.connectionCreate).not.toHaveBeenCalled();
  });

  it('rejects a $connect carrying neither ticket nor token', async () => {
    await expect(call(eventWith({}))).rejects.toThrow(/No authentication token/i);
    expect(h.consume).not.toHaveBeenCalled();
    expect(h.connectionCreate).not.toHaveBeenCalled();
  });

  it('rejects a legacy ?token= JWT: the query-token path is removed', async () => {
    await expect(call(eventWith({ token: 'legacy.jwt' }))).rejects.toThrow(/No authentication token/i);
    expect(h.verifyToken).not.toHaveBeenCalled();
    expect(h.connectionCreate).not.toHaveBeenCalled();
  });
});
