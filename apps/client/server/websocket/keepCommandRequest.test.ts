import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@bike4mind/server-utils/cli/auth', () => ({
  verifyApiKey: vi.fn().mockRejectedValue(new Error('no api key')),
  verifyJwtToken: vi.fn().mockResolvedValue({ id: 'u1' }),
  checkRateLimit: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@bike4mind/server-utils/websocket/utils', () => ({
  withWebSocketContext: vi.fn(
    (handler: (event: unknown, context: unknown, logger: unknown) => Promise<unknown>) => handler
  ),
  sendToConnection: vi.fn().mockResolvedValue(undefined),
  sendToClient: vi.fn().mockResolvedValue(undefined),
}));

import { checkRateLimit, verifyApiKey, verifyJwtToken } from '@bike4mind/server-utils/cli/auth';
import { sendToClient, sendToConnection } from '@bike4mind/server-utils/websocket/utils';
const mockRecordUserActivity = vi.hoisted(() => vi.fn());
vi.mock('@server/users/recordUserActivity', () => ({ recordUserActivity: mockRecordUserActivity }));

import { func } from './keepCommandRequest';
import { MessageDataToClient, TooManyRequestsError } from '@bike4mind/common';
import { ForbiddenError } from '@bike4mind/server-utils/utils/errors';
import { toApiKeyAuthError } from '@bike4mind/server-utils/auth/apiKeyAuthFailure';

const logger = { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn(), updateMetadata: vi.fn() };

const event = {
  requestContext: { connectionId: 'conn-1', domainName: 'example.test', stage: 'test' },
  body: JSON.stringify({
    action: 'keep_command_request',
    accessToken: 'jwt-token',
    commandType: 'read_file',
    params: {},
    requestId: 'req-1',
  }),
};

const run = () => (func as unknown as (e: unknown, c: unknown, l: unknown) => Promise<unknown>)(event, {}, logger);

describe('keepCommandRequest websocket handler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('rate-limits the JWT path on the ws bucket, apart from the completions counter', async () => {
    await run();

    expect(checkRateLimit).toHaveBeenCalledWith('u1', undefined, { bucket: 'ws' });
    expect(sendToClient).toHaveBeenCalled();
  });

  it('stamps the user active: a HUD command is an action', async () => {
    await run();

    expect(mockRecordUserActivity).toHaveBeenCalledWith('u1', logger);
  });

  it('reports an unavailable limiter without relaying the command or asking for a new login', async () => {
    const error = new Error('Mock cache read failed');
    vi.mocked(checkRateLimit).mockRejectedValueOnce(error);

    await expect(run()).resolves.toEqual({ statusCode: 200 });

    expect(sendToClient).not.toHaveBeenCalled();
    expect(mockRecordUserActivity).not.toHaveBeenCalled();
    expect(sendToConnection).toHaveBeenCalledExactlyOnceWith('conn-1', 'https://example.test/test', {
      action: 'keep_command_result',
      requestId: 'req-1',
      success: false,
      error: 'Keep command temporarily unavailable. Try again shortly.',
    });
    expect(logger.error).toHaveBeenCalledWith('[KEEP_CMD_REQ] Failed to check rate limit:', error);
  });

  it.each([
    ['only the session reset time', {}],
    ['optional refusal metadata', { errorCode: 'rate_limit_exceeded', upgradeUrl: 'https://example.test/plans' }],
  ])('tells a rate-limited session when to retry with %s', async (_label, metadata) => {
    const message = 'Rate limit exceeded. Try again in 42 seconds.';
    vi.mocked(checkRateLimit).mockRejectedValueOnce(new TooManyRequestsError(message, { ...metadata, retryAfter: 42 }));

    await expect(run()).resolves.toEqual({ statusCode: 200 });

    const frame = {
      action: 'keep_command_result',
      requestId: 'req-1',
      success: false,
      error: message,
      retryAfter: 42,
      ...metadata,
    };
    expect(sendToConnection).toHaveBeenCalledExactlyOnceWith('conn-1', 'https://example.test/test', frame);
    expect(MessageDataToClient.parse(frame)).toEqual(frame);
    expect(sendToClient).not.toHaveBeenCalled();
    expect(mockRecordUserActivity).not.toHaveBeenCalled();
  });

  it('propagates a failure to deliver the refusal to the WebSocket wrapper', async () => {
    vi.mocked(checkRateLimit).mockRejectedValueOnce(
      new TooManyRequestsError('Rate limit exceeded. Try again in 42 seconds.', { retryAfter: 42 })
    );
    const deliveryError = new Error('WebSocket delivery failed');
    vi.mocked(sendToConnection).mockRejectedValueOnce(deliveryError);

    await expect(run()).rejects.toBe(deliveryError);
    expect(sendToClient).not.toHaveBeenCalled();
  });
});

describe('keepCommandRequest websocket handler - session-only auth', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('never accepts an API key: the token is checked only as a session JWT', async () => {
    await run();

    expect(verifyApiKey).not.toHaveBeenCalled();
    expect(verifyJwtToken).toHaveBeenCalledWith('jwt-token');
  });

  it('does not relay the command when the token is not a valid session JWT', async () => {
    vi.mocked(verifyJwtToken).mockRejectedValueOnce(new Error('bad token'));

    await run();

    expect(sendToClient).not.toHaveBeenCalled();
    expect(checkRateLimit).not.toHaveBeenCalled();
    const frame = {
      action: 'keep_command_result',
      requestId: 'req-1',
      success: false,
      error: 'Authentication failed. Sign in again and retry.',
    };
    expect(sendToConnection).toHaveBeenCalledExactlyOnceWith('conn-1', 'https://example.test/test', frame);
    expect(MessageDataToClient.parse(frame)).toEqual(frame);
  });
});

describe('keepCommandRequest live session access failures', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    ['subscription refusal', new ForbiddenError('The CLI and desktop app require an active paid subscription')],
    [
      'session lookup outage',
      toApiKeyAuthError(Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:27017'), { name: 'MongoNetworkError' })),
    ],
  ])('relays the server-authored %s without sign-in guidance', async (_label, error) => {
    vi.mocked(verifyJwtToken).mockRejectedValueOnce(error);
    await run();
    expect(sendToConnection).toHaveBeenCalledWith('conn-1', 'https://example.test/test', {
      action: 'keep_command_result',
      requestId: 'req-1',
      success: false,
      error: error.message,
    });
    expect(sendToClient).not.toHaveBeenCalled();
    const payloads = JSON.stringify(vi.mocked(sendToConnection).mock.calls);
    expect(payloads).not.toContain('ECONNREFUSED');
    expect(payloads).not.toContain('Sign in again');
  });
});
