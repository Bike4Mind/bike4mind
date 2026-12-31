import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@bike4mind/database', () => ({
  Connection: { findOne: vi.fn() },
}));

vi.mock('@bike4mind/server-utils/cli/auth', () => ({
  verifyBridgeApiKey: vi.fn().mockRejectedValue(new Error('no api key')),
  verifyJwtToken: vi.fn().mockResolvedValue({ id: 'u1' }),
  checkRateLimit: vi.fn().mockResolvedValue(undefined),
  checkApiKeyRateLimitOrThrow: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@bike4mind/server-utils/websocket/utils', () => ({
  sendToConnection: vi.fn().mockResolvedValue(undefined),
}));

import { Connection } from '@bike4mind/database';
import type { Logger } from '@bike4mind/observability';
import {
  checkApiKeyRateLimitOrThrow,
  checkRateLimit,
  verifyBridgeApiKey,
  verifyJwtToken,
} from '@bike4mind/server-utils/cli/auth';
import { sendToConnection } from '@bike4mind/server-utils/websocket/utils';
import { resolveBridgeWsAuth } from './ccAgentAuth';
import { toApiKeyAuthError } from '@bike4mind/server-utils/auth/apiKeyAuthFailure';
import { TooManyRequestsError, UnauthorizedError } from '@bike4mind/server-utils/utils/errors';

const logger = { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } as unknown as Logger;

const resolve = (recordKeyUse = false) =>
  resolveBridgeWsAuth({
    accessToken: 'jwt-token',
    connectionId: 'conn-1',
    managementEndpoint: 'https://example.test/test',
    action: 'cc_agent_register',
    instanceId: 'inst-1',
    logger,
    handlerName: 'TEST',
    recordKeyUse,
  });

describe('resolveBridgeWsAuth key use', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(Connection.findOne).mockReturnValue({ lean: () => Promise.resolve({ userId: 'u1' }) } as never);
  });

  it.each([true, false])('passes recordUse %s through to the bridge key check', async recordKeyUse => {
    await resolve(recordKeyUse);

    expect(verifyBridgeApiKey).toHaveBeenCalledWith(expect.anything(), { recordUse: recordKeyUse });
  });
});

describe('resolveBridgeWsAuth JWT fallback', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(Connection.findOne).mockReturnValue({ lean: () => Promise.resolve({ userId: 'u1' }) } as never);
  });

  it('rate-limits the JWT path on the ws bucket, apart from the completions counter', async () => {
    await expect(resolve()).resolves.toEqual({ ok: true, userId: 'u1', apiKeyId: null });

    expect(verifyJwtToken).toHaveBeenCalledWith('jwt-token', { requireApiAccess: true });
    expect(checkRateLimit).toHaveBeenCalledWith('u1', undefined, { bucket: 'ws' });
  });

  it('answers 401 without a frame when the JWT rate-limit check fails with a plain error', async () => {
    vi.mocked(checkRateLimit).mockRejectedValueOnce(new Error('Rate limit exceeded'));

    await expect(resolve()).resolves.toEqual({ ok: false, statusCode: 401 });
    expect(sendToConnection).not.toHaveBeenCalled();
  });

  it.each([
    ['another user', { userId: 'u2' }],
    ['no known user', null],
  ])('answers 401 without a frame when the socket belongs to %s', async (_label, connection) => {
    vi.mocked(Connection.findOne).mockReturnValue({ lean: () => Promise.resolve(connection) } as never);

    await expect(resolve()).resolves.toEqual({ ok: false, statusCode: 401 });
    expect(sendToConnection).not.toHaveBeenCalled();
  });
});

const databaseUnreachable = () =>
  toApiKeyAuthError(Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:27017'), { name: 'MongoNetworkError' }));

describe('resolveBridgeWsAuth API-key check outcome', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(Connection.findOne).mockReturnValue({ lean: () => Promise.resolve({ userId: 'u1' }) } as never);
  });

  it('throws the 503 when the database is unreachable, without trying the JWT', async () => {
    vi.mocked(verifyBridgeApiKey).mockRejectedValueOnce(databaseUnreachable());

    const error = await resolve().catch((caught: unknown) => caught);

    expect(error).toMatchObject({ statusCode: 503, message: 'Authentication temporarily unavailable' });
    expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toContain('ECONNREFUSED');
    expect(verifyJwtToken).not.toHaveBeenCalled();
  });

  it('propagates an unavailable live JWT access check as 503', async () => {
    vi.mocked(verifyJwtToken).mockRejectedValueOnce(databaseUnreachable());
    await expect(resolve()).rejects.toMatchObject({ statusCode: 503 });
  });

  it('answers 401 for an unknown key that the JWT check also rejects', async () => {
    vi.mocked(verifyBridgeApiKey).mockRejectedValueOnce(new UnauthorizedError('Invalid or expired API key'));
    vi.mocked(verifyJwtToken).mockRejectedValueOnce(new Error('bad token'));

    await expect(resolve()).resolves.toEqual({ ok: false, statusCode: 401 });
    expect(verifyJwtToken).toHaveBeenCalled();
    expect(sendToConnection).not.toHaveBeenCalled();
  });

  it('sends a rate-limited key its own refusal and answers 429, without trying the JWT', async () => {
    vi.mocked(verifyBridgeApiKey).mockResolvedValueOnce({ keyId: 'key-1', userId: 'u1' } as never);
    vi.mocked(checkApiKeyRateLimitOrThrow).mockRejectedValueOnce(
      new TooManyRequestsError('Daily limit reached', {
        errorCode: 'api_key_daily_limit_exceeded',
        upgradeUrl: 'https://app.example.test/billing/plans',
        retryAfter: 60,
        rateLimitHeaders: {},
      })
    );

    await expect(resolve()).resolves.toEqual({ ok: false, statusCode: 429 });

    expect(sendToConnection).toHaveBeenCalledExactlyOnceWith('conn-1', 'https://example.test/test', {
      action: 'cc_agent_error',
      instanceId: 'inst-1',
      refusedAction: 'cc_agent_register',
      message: 'Daily limit reached',
      errorCode: 'api_key_daily_limit_exceeded',
      upgradeUrl: 'https://app.example.test/billing/plans',
      retryAfter: 60,
    });
    expect(checkApiKeyRateLimitOrThrow).toHaveBeenCalledWith(expect.anything(), {
      userId: 'u1',
      endpoint: 'ws/cc_agent_register',
      method: 'WS',
    });
    expect(verifyJwtToken).not.toHaveBeenCalled();
  });

  it('sends a rate-limited JWT its own refusal and answers 429', async () => {
    vi.mocked(checkRateLimit).mockRejectedValueOnce(
      new TooManyRequestsError('Rate limit exceeded', { retryAfter: 60 })
    );

    await expect(resolve()).resolves.toEqual({ ok: false, statusCode: 429 });

    expect(sendToConnection).toHaveBeenCalledExactlyOnceWith(
      'conn-1',
      'https://example.test/test',
      expect.objectContaining({
        action: 'cc_agent_error',
        refusedAction: 'cc_agent_register',
        message: 'Rate limit exceeded',
        retryAfter: 60,
      })
    );
  });

  it('still answers 429 when the refusal cannot be delivered', async () => {
    vi.mocked(verifyBridgeApiKey).mockResolvedValueOnce({ keyId: 'key-1', userId: 'u1' } as never);
    vi.mocked(checkApiKeyRateLimitOrThrow).mockRejectedValueOnce(new TooManyRequestsError('Limit reached'));
    vi.mocked(sendToConnection).mockRejectedValueOnce(new Error('gone'));

    await expect(resolve()).resolves.toEqual({ ok: false, statusCode: 429 });
  });
});
