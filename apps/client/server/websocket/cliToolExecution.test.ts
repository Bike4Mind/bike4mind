import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@bike4mind/server-utils/cli/auth', () => ({
  verifyApiKey: vi.fn().mockRejectedValue(new Error('no api key')),
  verifyJwtToken: vi.fn().mockResolvedValue({ id: 'u1', email: 'u1@example.test' }),
  checkRateLimit: vi.fn().mockResolvedValue(undefined),
  checkApiKeyRateLimitOrThrow: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@bike4mind/server-utils/cli/toolsHandler.shared', () => ({
  validateToolRequest: vi.fn().mockReturnValue({ valid: true, data: { toolName: 'noop', input: {} } }),
  executeToolWithLogging: vi.fn().mockResolvedValue({ success: true, content: 'ok' }),
}));

const webExecutors = vi.hoisted(() => ({ web_search: vi.fn(), web_fetch: vi.fn() }));
vi.mock('@bike4mind/server-utils/cli/webToolExecutors', () => ({ buildWebToolExecutors: vi.fn(() => webExecutors) }));

vi.mock('@bike4mind/server-utils/websocket/utils', () => ({
  withWebSocketContext: vi.fn(
    (handler: (event: unknown, context: unknown, logger: unknown) => Promise<unknown>) => handler
  ),
  sendToConnection: vi.fn().mockResolvedValue(undefined),
}));

import {
  checkApiKeyRateLimitOrThrow,
  checkRateLimit,
  verifyApiKey,
  verifyJwtToken,
} from '@bike4mind/server-utils/cli/auth';
import { executeToolWithLogging } from '@bike4mind/server-utils/cli/toolsHandler.shared';
import { sendToConnection } from '@bike4mind/server-utils/websocket/utils';
import { toApiKeyAuthError } from '@bike4mind/server-utils/auth/apiKeyAuthFailure';
import { ForbiddenError, TooManyRequestsError, UnauthorizedError } from '@bike4mind/server-utils/utils/errors';
import { buildWebToolExecutors } from '@bike4mind/server-utils/cli/webToolExecutors';
import { func } from './cliToolExecution';

const logger = { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn(), updateMetadata: vi.fn() };

const event = {
  requestContext: { connectionId: 'conn-1', domainName: 'example.test', stage: 'test' },
  body: JSON.stringify({
    action: 'cli_tool_request',
    accessToken: 'jwt-token',
    requestId: '7f0c3f0e-5b1a-4c58-9a57-2f1e8f6f3a11',
    toolName: 'noop',
    input: {},
  }),
};

const run = () => (func as unknown as (e: unknown, c: unknown, l: unknown) => Promise<unknown>)(event, {}, logger);

describe('cliToolExecution websocket handler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('rate-limits the JWT path on the ws bucket, apart from the completions counter', async () => {
    await run();

    expect(verifyJwtToken).toHaveBeenCalledWith('jwt-token', { requireApiAccess: true });
    expect(checkRateLimit).toHaveBeenCalledWith('u1', undefined, { bucket: 'ws' });
    expect(executeToolWithLogging).toHaveBeenCalled();
  });

  it('refuses the request when the JWT rate limit rejects', async () => {
    vi.mocked(checkRateLimit).mockRejectedValueOnce(new Error('Rate limit exceeded'));

    await run();

    expect(executeToolWithLogging).not.toHaveBeenCalled();
    expect(sendToConnection).toHaveBeenCalledWith(
      'conn-1',
      'https://example.test/test',
      expect.objectContaining({ action: 'cli_tool_response', success: false })
    );
  });
});

const databaseUnreachable = () =>
  toApiKeyAuthError(Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:27017'), { name: 'MongoNetworkError' }));
const expectNoDriverLeak = (value: unknown) => {
  const serialized = JSON.stringify(value);
  expect(serialized).not.toContain('ECONNREFUSED');
  expect(serialized).not.toContain('10.0.0.1');
};

describe('cliToolExecution websocket handler - API-key check outcome', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('reports an unavailable error when the database is unreachable, without trying the JWT', async () => {
    vi.mocked(verifyApiKey).mockRejectedValueOnce(databaseUnreachable());

    await run();

    expect(sendToConnection).toHaveBeenCalledWith(
      'conn-1',
      'https://example.test/test',
      expect.objectContaining({
        action: 'cli_tool_response',
        success: false,
        error: 'Authentication temporarily unavailable',
      })
    );
    expectNoDriverLeak(vi.mocked(sendToConnection).mock.calls);
    expect(verifyJwtToken).not.toHaveBeenCalled();
  });

  it('relays a rate-limited key as its own refusal, without trying the JWT', async () => {
    vi.mocked(verifyApiKey).mockResolvedValueOnce({ keyId: 'key-1', userId: 'u1' } as never);
    vi.mocked(checkApiKeyRateLimitOrThrow).mockRejectedValueOnce(
      new TooManyRequestsError('Daily limit reached', {
        errorCode: 'api_key_daily_limit_exceeded',
        upgradeUrl: 'https://app.example.test/billing/plans',
        retryAfter: 60,
        rateLimitHeaders: {},
      })
    );

    await run();

    expect(sendToConnection).toHaveBeenCalledExactlyOnceWith('conn-1', 'https://example.test/test', {
      action: 'cli_tool_response',
      requestId: '7f0c3f0e-5b1a-4c58-9a57-2f1e8f6f3a11',
      success: false,
      error: 'Daily limit reached',
      errorCode: 'api_key_daily_limit_exceeded',
      upgradeUrl: 'https://app.example.test/billing/plans',
      retryAfter: 60,
    });
    expect(verifyJwtToken).not.toHaveBeenCalled();
    expect(executeToolWithLogging).not.toHaveBeenCalled();
  });

  it('relays a rate-limited JWT with its own message', async () => {
    vi.mocked(checkRateLimit).mockRejectedValueOnce(
      new TooManyRequestsError('Rate limit exceeded', { retryAfter: 60 })
    );

    await run();

    expect(sendToConnection).toHaveBeenCalledExactlyOnceWith('conn-1', 'https://example.test/test', {
      action: 'cli_tool_response',
      requestId: '7f0c3f0e-5b1a-4c58-9a57-2f1e8f6f3a11',
      success: false,
      error: 'Rate limit exceeded',
      retryAfter: 60,
    });
    expect(executeToolWithLogging).not.toHaveBeenCalled();
  });

  it('keeps the auth-failed error for an unknown key that the JWT check also rejects', async () => {
    vi.mocked(verifyApiKey).mockRejectedValueOnce(new UnauthorizedError('Invalid or expired API key'));
    vi.mocked(verifyJwtToken).mockRejectedValueOnce(new Error('bad token'));

    await run();

    expect(sendToConnection).toHaveBeenCalledWith(
      'conn-1',
      'https://example.test/test',
      expect.objectContaining({
        action: 'cli_tool_response',
        success: false,
        error: 'Authentication failed. Provide a valid API key or JWT token.',
      })
    );
    expect(verifyJwtToken).toHaveBeenCalled();
  });
});

it('relays an authenticated CLI access refusal without executing the tool', async () => {
  vi.clearAllMocks();
  vi.mocked(verifyJwtToken).mockRejectedValueOnce(
    new ForbiddenError('CLI and desktop access requires an active paid subscription')
  );
  await run();
  expect(executeToolWithLogging).not.toHaveBeenCalled();
  expect(sendToConnection).toHaveBeenCalledWith(
    'conn-1',
    'https://example.test/test',
    expect.objectContaining({
      success: false,
      error: 'CLI and desktop access requires an active paid subscription',
    })
  );
});

describe('cliToolExecution websocket handler - billed web tools', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('hands the billed web executors to the tool run, billing the user on the JWT path', async () => {
    await run();

    expect(buildWebToolExecutors).toHaveBeenCalledWith(logger, undefined);
    expect(vi.mocked(executeToolWithLogging).mock.calls[0][1]).toMatchObject({ executors: webExecutors });
  });

  it('bills an API-key caller through the key, so an org-billed key charges its organization', async () => {
    const keyInfo = { userId: 'u1', keyId: 'k1', billingOwnerType: 'organization', organizationId: 'org-1' };
    vi.mocked(verifyApiKey).mockResolvedValueOnce(keyInfo as never);

    await run();

    expect(buildWebToolExecutors).toHaveBeenCalledWith(logger, keyInfo);
    expect(verifyJwtToken).not.toHaveBeenCalled();
  });

  it('relays the insufficient_credits code so the CLI can tell the model the call did not run', async () => {
    vi.mocked(executeToolWithLogging).mockResolvedValueOnce({
      success: false,
      error: 'You do not have enough credits for web search.',
      errorCode: 'insufficient_credits',
    });

    await run();

    expect(sendToConnection).toHaveBeenCalledWith(
      'conn-1',
      'https://example.test/test',
      expect.objectContaining({
        action: 'cli_tool_response',
        success: false,
        errorCode: 'insufficient_credits',
        error: 'You do not have enough credits for web search.',
      })
    );
  });
});
