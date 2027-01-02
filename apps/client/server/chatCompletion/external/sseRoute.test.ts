import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AddressInfo } from 'net';
import { createRequire } from 'node:module';
import { request as httpRequest, type Server } from 'http';
import express from 'express';
import { OutputBudgetExhaustedError } from '@bike4mind/llm-adapters';
import type { z } from 'zod';
import { checkApiKeyRateLimitOrThrow, checkRateLimit } from '@bike4mind/server-utils/cli/auth';
import { logCompletionAnalytics } from '@server/utils/logCompletionAnalytics';
import { resolveThinkingVisibility } from '@bike4mind/server-utils/utils/thinkingVisibility';
import { toApiKeyAuthError } from '@bike4mind/server-utils/auth/apiKeyAuthFailure';

import { ServerLlmBackend } from '../../../../../packages/cli/src/llm/ServerLlmBackend';
import { FallbackLlmBackend } from '../../../../../packages/cli/src/llm/FallbackLlmBackend';
import type { ApiClient } from '../../../../../packages/cli/src/auth/ApiClient';
const cliLogs = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  formatBytes: () => 'bytes',
}));
vi.mock('../../../../../packages/cli/src/utils/Logger', () => ({ logger: cliLogs }));

// Real @bike4mind/common (pure SSE helpers + the published stream-event schema, which
// these tests parse frames against). Only the seams below are mocked.
const mockApiUsage = vi.hoisted(() => ({
  beginCompletionUsage: vi.fn(async () => 'log-id'),
  logUsage: vi.fn(async () => undefined),
}));
vi.mock('@bike4mind/server-utils/managers/apiKeyUsageManager', () => ({ ApiKeyUsageManager: mockApiUsage }));
const mockLoggerError = vi.hoisted(() => vi.fn());
const mockLoggerWarn = vi.hoisted(() => vi.fn());
const mockCheckFreeTierDailySpendCap = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/server-utils/billing/freeTierDailyCapGate', () => ({
  checkFreeTierDailySpendCap: mockCheckFreeTierDailySpendCap,
}));
const mockCheckFeatureDailyLimit = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/server-utils/billing/freeTierFeatureDailyLimit', () => ({
  checkFreeTierFeatureDailyLimit: mockCheckFeatureDailyLimit,
}));
const mockAdmitCheapLaneTurn = vi.hoisted(() => vi.fn());
const mockOfferCheapLaneSwitch = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/server-utils/billing/cheapLane', () => ({
  admitCheapLaneTurn: mockAdmitCheapLaneTurn,
  offerCheapLaneSwitch: mockOfferCheapLaneSwitch,
  cheapLaneProcessOption: (admission: unknown) => admission,
}));
// Real entitlements pull in mongoose models at import time, which the @bike4mind/database mock lacks.
const isApiKeyAccessAllowedMock = vi.hoisted(() => vi.fn(async (_user: unknown, _billing?: unknown) => true));
vi.mock('@bike4mind/server-utils/utils/apiKeyAccessGate', async () => {
  const { ForbiddenError } = await import('@bike4mind/server-utils/utils/errors');
  const message = 'API keys require an active paid subscription';
  return {
    API_KEY_ACCESS_DENIED_MESSAGE: message,
    isApiKeyAccessAllowed: isApiKeyAccessAllowedMock,
    assertApiKeyAccessAllowed: async (user: unknown, billing?: unknown) => {
      if (!(await isApiKeyAccessAllowedMock(user, billing))) throw new ForbiddenError(message);
    },
  };
});
vi.mock('@bike4mind/server-utils/entitlements/index', () => ({ getUserEntitlements: vi.fn().mockResolvedValue([]) }));
vi.mock('@bike4mind/server-utils/utils/thinkingVisibility', () => ({ resolveThinkingVisibility: vi.fn() }));
vi.mock('@bike4mind/observability', () => ({
  Logger: class {
    info = vi.fn();
    warn = mockLoggerWarn;
    error = mockLoggerError;
    debug = vi.fn();
    updateMetadata = vi.fn();
  },
  describeErrorCause: () => undefined,
}));

const mockExecuteCompletion = vi.hoisted(() => vi.fn());
// Stand-in for the real class (the whole services module is mocked): same `.code`
// carrier the services-side resolver reads.
const MockInsufficientCreditsError = vi.hoisted(
  () =>
    class MockInsufficientCreditsError extends Error {
      constructor(
        message: string,
        readonly code?: string
      ) {
        super(message);
      }
    }
);
vi.mock('@bike4mind/services/cliCompletions', () => ({
  executeCompletion: mockExecuteCompletion,
}));

vi.mock('@bike4mind/services/llm', async () => {
  // Mirror the real resolveQuestErrorCode against the stand-in class, delegating
  // tagged 422s to the REAL getQuestErrorCode so classification stays end-to-end.
  const { getQuestErrorCode } = await vi.importActual<typeof import('@bike4mind/common')>('@bike4mind/common');
  return {
    InsufficientCreditsError: MockInsufficientCreditsError,
    resolveQuestErrorCode: (error: unknown) =>
      error instanceof MockInsufficientCreditsError ? error.code : getQuestErrorCode(error),
  };
});

const mockFindCompletionRun = vi.hoisted(() => vi.fn());
const mockRaiseRunBudget = vi.hoisted(() => vi.fn());
const mockCreateCompletionRun = vi.hoisted(() => vi.fn());
const mockFindActiveFreeze = vi.hoisted(() => vi.fn());
const mockRecordPlatformEndUser = vi.hoisted(() => vi.fn());
const mockConnectDB = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const dbConnection = vi.hoisted(() => ({ readyState: 1 }));
vi.mock('@bike4mind/database', () => ({
  connectDB: mockConnectDB,
  mongoose: { connection: dbConnection },
  adminSettingsRepository: {},
  apiKeyRepository: {},
  creditTransactionRepository: {},
  userRepository: { findById: vi.fn().mockResolvedValue(null) },
  usageEventRepository: { record: vi.fn() },
  organizationRepository: {},
  cacheRepository: {},
  completionRunRepository: {
    findById: mockFindCompletionRun,
    raiseBudget: mockRaiseRunBudget,
    create: mockCreateCompletionRun,
  },
  spendFreezeRepository: { findActiveForSubject: mockFindActiveFreeze },
  User: {},
  userApiKeyRepository: { findById: vi.fn().mockResolvedValue({ id: 'key-1', name: 'cli' }) },
  platformEndUserRepository: { recordSeen: mockRecordPlatformEndUser },
}));
// Modules that import these from the subpath have to see the same mocks as the root importers.
vi.mock('@bike4mind/database/models/auth/UserModel', async () => {
  const root = await import('@bike4mind/database');
  return {
    userRepository: root.userRepository,
  };
});
vi.mock('@bike4mind/database/models/billing/CompletionRunModel', async () => {
  const root = await import('@bike4mind/database');
  return {
    completionRunRepository: root.completionRunRepository,
  };
});
vi.mock('@bike4mind/database/models/infra/ops/CacheModel', async () => {
  const root = await import('@bike4mind/database');
  return {
    cacheRepository: root.cacheRepository,
  };
});

const mockResolveActiveOrg = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/server-utils/utils/resolveActiveOrg', () => ({ resolveActiveOrg: mockResolveActiveOrg }));

const mockResolveContractAuth = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/server-utils/utils/apiKeyTrust', () => ({
  resolveUntrustedKeyLimits: async (_owner: unknown, key: { rateLimit: unknown }) => ({
    rateLimit: key.rateLimit,
    ownerUntrusted: false,
  }),
}));
vi.mock('@bike4mind/server-utils/cli/resolveContractAuth', () => ({ resolveContractAuth: mockResolveContractAuth }));

const quotaRelease = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const mockAdmitApiKeyCompletion = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/server-utils/utils/untrustedCompletionQuota', () => ({
  admitApiKeyCompletion: mockAdmitApiKeyCompletion,
  NO_COMPLETION_QUOTA: { release: () => Promise.resolve() },
}));

vi.mock('@bike4mind/server-utils/cli/auth', () => ({
  checkRateLimit: vi.fn().mockResolvedValue(undefined),
  checkApiKeyRateLimitOrThrow: vi.fn().mockResolvedValue(undefined),
}));

// Seams under the REAL limiters in auth.ts, used only by the round-trip tests below.
const mockCacheGet = vi.hoisted(() => vi.fn());
const mockCacheTtl = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/services', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/services')>()),
  cacheService: { get: mockCacheGet, set: vi.fn(), ttl: mockCacheTtl },
}));
const mockCheckApiKeyRateLimit = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/server-utils/utils/apiKeyRateLimitCheck', async importOriginal => ({
  rateLimitRefusalInfo: (await importOriginal<typeof import('@bike4mind/server-utils/utils/apiKeyRateLimitCheck')>())
    .rateLimitRefusalInfo,
  extractApiKeyFromHeaders: vi.fn(),
  checkApiKeyRateLimit: mockCheckApiKeyRateLimit,
}));

vi.mock('@server/utils/logCompletionAnalytics', () => ({
  logCompletionAnalytics: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@bike4mind/server-utils/utils/config', () => ({
  Config: { MONGODB_URI: 'mongodb://x/%STAGE%', STAGE: 'test' },
}));

const mockRecordCompletionUsed = vi.hoisted(() => vi.fn(async (_input: unknown, _logger: unknown) => undefined));
vi.mock('@bike4mind/server-utils/analytics/featureOperations', () => ({
  recordCompletionUsed: mockRecordCompletionUsed,
}));
const mockEmitProcessingFailed = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock('../processingFailedMetric', () => ({ emitProcessingFailed: mockEmitProcessingFailed }));

import { userApiKeyRepository, userRepository } from '@bike4mind/database';
import { registerExternalRoutes } from './sseRoute';
import { toPlatformEndUserProviderId } from '@bike4mind/llm-adapters';
import {
  ApiErrorSchema,
  ApiKeyScope,
  BadRequestError,
  CompletionStreamEventSchema,
  CompletionsUnprocessableErrorSchema,
  createCompletionContract,
  DAILY_FREE_LIMIT_REACHED_ERROR_CODE,
  ForbiddenError,
  HTTPError,
  CompletionUsageRecordingError,
  InsufficientCreditsErrorSchema,
  RUN_BUDGET_EXHAUSTED_ERROR_CODE,
  ScopeForbiddenErrorSchema,
  TooManyRequestsError,
  UnauthorizedError,
  UnprocessableEntityError,
  spendCapExceededError,
} from '@bike4mind/common';

type ExecuteParams = {
  onReady?: () => void | Promise<void>;
  onChunk: (t: string[], i?: unknown) => Promise<void>;
};

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  const app = express();
  registerExternalRoutes(app, () => {});
  await new Promise<void>(resolve => {
    server = app.listen(0, () => {
      baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      resolve();
    });
  });
});

afterAll(() => server?.close());

beforeEach(() => {
  mockFindActiveFreeze.mockResolvedValue(null);
  mockAdmitCheapLaneTurn.mockResolvedValue({ turn: undefined, inLane: false, capped: false });
  mockOfferCheapLaneSwitch.mockResolvedValue(undefined);
  mockAdmitApiKeyCompletion.mockResolvedValue({ release: quotaRelease });
  mockResolveContractAuth.mockResolvedValue({
    method: 'apiKey',
    userId: 'user-1',
    apiKeyInfo: { keyId: 'key-1', userId: 'user-1' },
  });
  mockExecuteCompletion.mockImplementation(async (params: ExecuteParams) => {
    await params.onReady?.();
    await params.onChunk(['', 'hello'], { outputTokens: 5 });
  });
});

afterEach(() => {
  vi.clearAllMocks();
  dbConnection.readyState = 1;
});

const COMPLETIONS_URL = () => `${baseUrl}/api/ai/v1/completions`;
const COMPLETION = { model: 'test-model', messages: [{ role: 'user', content: 'hi' }] };
const UPSTREAM_CALLER_ERRORS = [400, 404, 413, 422].flatMap(status => [
  { name: `SDK ${status}`, status, properties: { status } },
  { name: `Axios ${status}`, status, properties: { isAxiosError: true, response: { status } } },
  { name: `AWS ${status}`, status, properties: { $metadata: { httpStatusCode: status } } },
]);
const UPSTREAM_OPERATOR_ERRORS = [
  [404, 'models/gemini-2.5-flash is no longer available to new users'],
  [404, 'The model `gpt-x` does not exist or you do not have access to it.'],
  [404, 'Claude Fable 5 is not available. Please use Opus 4.8'],
  [400, 'Your credit balance is too low to access the Anthropic API.'],
  [400, 'You have reached your specified API usage limits. You will regain access on 2026-11-01 at 00:00 UTC.'],
  [404, 'The model claude-3-5-haiku-20241022 does not exist'],
  [400, 'The provided model identifier is invalid'],
  [404, 'Model not available'],
  [400, 'API key not valid. Please pass a valid API key.'],
  [400, 'The API key is invalid'],
  [400, 'Invalid API key'],
  [400, 'The API key has expired'],
  [400, 'The API key is missing'],
] as const;
const UPSTREAM_CALLER_MESSAGES = [
  "Tool parameter 'model' does not exist",
  'The model rejected the request: tool lookup does not exist',
  'Tool schema property api_key is required',
  'Tool schema property api_key must be a string',
  'Model does not support assistant prefill',
  'Token limit exceeded',
] as const;

function post(body: unknown = COMPLETION) {
  return fetch(COMPLETIONS_URL(), {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': 'b4m_live_test' },
    body: JSON.stringify(body),
  });
}

/** Same POST, but with the caller's headers under test instead of the api-key default. */
function postAs(headers: Record<string, string>, body: unknown = COMPLETION) {
  return fetch(COMPLETIONS_URL(), {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

/** A body sent verbatim, for the failures express.json raises before the handler runs. */
function postRaw(body: string, contentType = 'application/json') {
  return fetch(COMPLETIONS_URL(), {
    method: 'POST',
    headers: { 'content-type': contentType, 'x-api-key': 'b4m_live_test' },
    body,
  });
}

/** A pre-stream failure: JSON with a real status, never a stream, request id in header and body. */
async function expectJsonError(res: Response, status: number): Promise<Record<string, unknown>> {
  expect(res.status).toBe(status);
  expect(res.headers.get('content-type')).toContain('application/json');
  const body = (await res.json()) as Record<string, unknown>;
  expect(typeof body.error).toBe('string');
  expect(body.request_id).toBeTruthy();
  expect(body.request_id).toBe(res.headers.get('x-request-id'));
  expectMatchesContract(status, body);
  return body;
}

/** Statuses registerContract injects, so they are absent from `responses`; all use the shared envelope. */
const INJECTED_STATUSES = new Set([401, 403, 405]);

/** Parse a body with the schema the contract publishes for its status; an undocumented status fails. */
function expectMatchesContract(status: number, body: unknown) {
  if (INJECTED_STATUSES.has(status)) {
    expect(ApiErrorSchema.safeParse(body).success).toBe(true);
    return;
  }
  const documented = (createCompletionContract.responses as Record<number, { schema: z.ZodType } | undefined>)[status];
  expect(documented, `status ${status} not documented in contract`).toBeDefined();
  expect(documented!.schema.safeParse(body).success).toBe(true);
}

/**
 * The JWT branch, which is what carries a client's own rate-limit tier. The suite's default auth
 * is an api key, so without this stub the branch never runs and the wiring below is unasserted.
 */
describe('JWT rate limiting', () => {
  beforeEach(() => mockResolveContractAuth.mockResolvedValue({ method: 'jwt', userId: 'u1', user: {} }));

  it('hands the calling client to the rate limiter, so its own cap applies', async () => {
    expect((await postAs({ 'user-agent': 'b4m-desktop/0.1.0' })).status).toBe(200);
    expect(vi.mocked(checkRateLimit)).toHaveBeenCalledWith('u1', 'desktop', { client: 'b4m-desktop/0.1.0' });
  });

  it("attributes a b4m-desktop client as source 'desktop' on the completion and its analytics", async () => {
    expect((await postAs({ 'user-agent': 'b4m-desktop/0.1.0' })).status).toBe(200);
    expect(mockExecuteCompletion).toHaveBeenCalledWith(expect.objectContaining({ source: 'desktop', userId: 'u1' }));
    expect(vi.mocked(logCompletionAnalytics)).toHaveBeenCalledWith(expect.objectContaining({ source: 'desktop' }));
  });

  it("passes the client's session id through to the completion, for its ledger row", async () => {
    expect((await postAs({ 'user-agent': 'b4m-desktop/0.1.0' }, { ...COMPLETION, sessionId: 's-1' })).status).toBe(200);
    expect(mockExecuteCompletion).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's-1' }));
  });

  it('rejects an oversized session id instead of storing it', async () => {
    expect((await postAs({}, { ...COMPLETION, sessionId: 'x'.repeat(129) })).status).toBe(422);
    expect(mockExecuteCompletion).not.toHaveBeenCalled();
  });

  it('resolves thinking visibility for the caller', async () => {
    expect((await postAs({})).status).toBe(200);
    expect(mockExecuteCompletion).toHaveBeenCalledWith(
      expect.objectContaining({ getThinkingVisibility: resolveThinkingVisibility })
    );
  });

  /**
   * User-Agent wins, and x-b4m-client is only consulted when there is none - the same precedence
   * `resolveApiCompletionSource` uses, so the tier and the source attribution cannot disagree.
   *
   * Worth knowing: the fallback is nullish, so a transport that sets a User-Agent of its own
   * reaches the limiter under that name and never consults x-b4m-client. Node's fetch sends
   * `node`, which is what this asserts. A client wanting its own tier must set the User-Agent.
   */
  it('prefers the User-Agent over x-b4m-client, which the transport can therefore mask', async () => {
    expect((await postAs({ 'x-b4m-client': 'b4m-desktop/0.1.0' })).status).toBe(200);
    expect(vi.mocked(checkRateLimit)).toHaveBeenCalledWith('u1', 'api', { client: 'node' });
  });

  it('answers an exceeded JWT ceiling with 429 and Retry-After', async () => {
    vi.mocked(checkRateLimit).mockRejectedValueOnce(
      new TooManyRequestsError('Rate limit exceeded. Try again in 900 seconds.', { retryAfter: 900 })
    );
    const res = await post();
    const body = await expectJsonError(res, 429);
    expect(res.headers.get('retry-after')).toBe('900');
    expect(String(body.error)).toMatch(/^Rate limit exceeded/);
  });

  // The hosted service can load both builds of @bike4mind/common, so the limiter's error may come
  // from the CJS copy while this route imports the ESM one.
  it.each([
    ['this build', () => TooManyRequestsError],
    [
      'the CJS build',
      () =>
        (createRequire(import.meta.url)('@bike4mind/common') as { TooManyRequestsError: typeof TooManyRequestsError })
          .TooManyRequestsError,
    ],
  ])('skips the failure analytics row for a rate-limit 429 from %s', async (_label, errorClass) => {
    const RateLimitError = errorClass();
    vi.mocked(checkRateLimit).mockRejectedValueOnce(new RateLimitError('Rate limit exceeded.', { retryAfter: 900 }));
    vi.mocked(logCompletionAnalytics).mockClear();
    await expectJsonError(await post(), 429);
    expect(vi.mocked(logCompletionAnalytics)).not.toHaveBeenCalled();
  });

  it('answers a free-tier daily cap refusal with 429, Retry-After and its errorCode, not a 422', async () => {
    mockCheckFreeTierDailySpendCap.mockRejectedValueOnce(
      new TooManyRequestsError('Daily free usage limit reached.', {
        errorCode: DAILY_FREE_LIMIT_REACHED_ERROR_CODE,
        retryAfter: 3600,
      })
    );
    const res = await post();
    const body = await expectJsonError(res, 429);
    expect(res.headers.get('retry-after')).toBe('3600');
    expect(body.errorCode).toBe(DAILY_FREE_LIMIT_REACHED_ERROR_CODE);
    expect(mockExecuteCompletion).not.toHaveBeenCalled();
  });
});

describe('model switch offer at a credit limit', () => {
  const OFFER = { from: COMPLETION.model, to: 'fixture-cheap', reason: 'daily_limit' };
  const session = (sessionClientId?: string) => ({
    method: 'jwt',
    userId: 'u1',
    user: { user: { id: 'u1' }, ...(sessionClientId ? { sessionClientId } : {}) },
  });

  beforeEach(() => {
    mockOfferCheapLaneSwitch.mockResolvedValue(OFFER);
    mockCheckFreeTierDailySpendCap.mockRejectedValueOnce(
      new TooManyRequestsError('Daily free usage limit reached.', { errorCode: DAILY_FREE_LIMIT_REACHED_ERROR_CODE })
    );
  });

  it('names the low-cost model to a Desktop session, which takes the lane as a signed-in session', async () => {
    mockResolveContractAuth.mockResolvedValue(session('b4m-desktop'));
    const body = await expectJsonError(await postAs({}), 429);
    expect(body.model_switch).toEqual(OFFER);
    expect(mockAdmitCheapLaneTurn).toHaveBeenCalledWith(
      expect.objectContaining({ request: { model: COMPLETION.model, webSession: true }, skipRateLimit: true })
    );
    expect(mockOfferCheapLaneSwitch).toHaveBeenCalledWith(
      expect.objectContaining({ from: COMPLETION.model, errorCode: DAILY_FREE_LIMIT_REACHED_ERROR_CODE })
    );
  });

  it('offers the same switch when the chat limit refuses, and gives that limit the turn', async () => {
    const turn = { model: COMPLETION.model, webSession: true, laneModels: ['fixture-cheap'] };
    mockCheckFreeTierDailySpendCap.mockReset();
    mockAdmitCheapLaneTurn.mockResolvedValue({ turn, inLane: false, capped: false });
    mockCheckFeatureDailyLimit.mockRejectedValueOnce(
      new TooManyRequestsError('Daily free-tier chat limit reached. It resets at 00:00 UTC.', {
        errorCode: DAILY_FREE_LIMIT_REACHED_ERROR_CODE,
      })
    );
    mockResolveContractAuth.mockResolvedValue(session('b4m-desktop'));
    const body = await expectJsonError(await postAs({}), 429);
    expect(body.model_switch).toEqual(OFFER);
    expect(mockCheckFeatureDailyLimit).toHaveBeenLastCalledWith(
      expect.objectContaining({ feature: 'chat', cheapLane: turn })
    );
    expect(mockExecuteCompletion).not.toHaveBeenCalled();
  });

  it.each([
    ['an API key', { method: 'apiKey', userId: 'user-1', apiKeyInfo: { keyId: 'key-1', userId: 'user-1' } }],
    ['the CLI', session('b4m-cli')],
    ['a session that only claims to be Desktop in its header', session()],
  ])('offers nothing to %s', async (_label, auth) => {
    mockResolveContractAuth.mockResolvedValue(auth);
    const body = await expectJsonError(await postAs({ 'user-agent': 'b4m-desktop/0.1.0' }), 429);
    expect(body).not.toHaveProperty('model_switch');
    expect(mockOfferCheapLaneSwitch).not.toHaveBeenCalled();
    expect(mockAdmitCheapLaneTurn).toHaveBeenCalledWith(
      expect.objectContaining({ request: { model: COMPLETION.model, webSession: false } })
    );
  });
});

describe('free-tier daily credit headers', () => {
  it('sends the allowance headers with the stream', async () => {
    mockCheckFreeTierDailySpendCap.mockResolvedValueOnce({
      limitCredits: 2500,
      remainingCredits: 640,
      resetAt: new Date('2026-11-25T00:00:00.000Z'),
    });
    const res = await post();
    await res.text();
    expect(res.headers.get('x-daily-credits-limit')).toBe('2500');
    expect(res.headers.get('x-daily-credits-remaining')).toBe('640');
    expect(res.headers.get('x-daily-credits-reset')).toBe(String(Date.parse('2026-11-25T00:00:00.000Z') / 1000));
  });

  it('sends the refusal headers on a daily cap 429', async () => {
    mockCheckFreeTierDailySpendCap.mockRejectedValueOnce(
      new TooManyRequestsError('Daily free usage limit reached.', {
        errorCode: DAILY_FREE_LIMIT_REACHED_ERROR_CODE,
        retryAfter: 3600,
        rateLimitHeaders: { 'X-Daily-Credits-Limit': 2500, 'X-Daily-Credits-Remaining': 0 },
      })
    );
    const res = await post();
    const body = await expectJsonError(res, 429);
    expect(res.headers.get('x-daily-credits-remaining')).toBe('0');
    expect(body).not.toHaveProperty('rateLimitHeaders');
  });

  it('sends no allowance headers when the cap does not apply', async () => {
    const res = await post();
    await res.text();
    expect(res.headers.get('x-daily-credits-remaining')).toBeNull();
  });
});

describe('API key signal of the completion', () => {
  it.each([
    ['a key with its record', { id: 'key-1', name: 'cli' }, { keyId: 'key-1', keyName: 'cli' }],
    ['a key whose record is gone', null, undefined],
  ])('is set for %s', async (_label, record, apiKeyInfo) => {
    vi.mocked(userApiKeyRepository.findById).mockResolvedValueOnce(record as never);
    const res = await post();
    await res.text();
    expect(mockExecuteCompletion).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ viaApiKey: true, directApi: true, apiKeyInfo })
    );
  });

  it('marks a signed-in call as an API call without a key, whatever client it names', async () => {
    mockResolveContractAuth.mockResolvedValue({ method: 'jwt', userId: 'u1', user: {} });
    for (const headers of [{}, { 'user-agent': 'b4m-desktop/0.1.0' }, { 'user-agent': 'Mozilla/5.0' }]) {
      mockExecuteCompletion.mockClear();
      await (await postAs(headers)).text();
      expect(mockExecuteCompletion).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ viaApiKey: false, directApi: true })
      );
    }
  });
});

describe('API-key completion outcome evidence', () => {
  it('records a daily-cap refusal without starting provider work', async () => {
    mockCheckFreeTierDailySpendCap.mockRejectedValueOnce(
      new TooManyRequestsError('Daily free usage limit reached.', {
        errorCode: DAILY_FREE_LIMIT_REACHED_ERROR_CODE,
        retryAfter: 3600,
      })
    );
    const res = await post();
    await expectJsonError(res, 429);
    expect(mockExecuteCompletion).not.toHaveBeenCalled();
    expect(mockApiUsage.beginCompletionUsage).toHaveBeenCalledWith(
      expect.objectContaining({ completionObservation: expect.objectContaining({ outcome: 'unknown' }) })
    );
    expect(mockApiUsage.logUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 429,
        existingLogId: 'log-id',
        completionObservation: expect.objectContaining({ outcome: 'daily_cap_rejected' }),
      })
    );
  });
  it('records a failed in-band stream separately from its HTTP 200 response', async () => {
    mockExecuteCompletion.mockImplementationOnce(async (params: ExecuteParams) => {
      await params.onReady?.();
      throw new Error('Synthetic provider fault');
    });
    const res = await post();
    expect(res.status).toBe(200);
    await res.text();
    expect(mockApiUsage.logUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 200,
        completionObservation: expect.objectContaining({ outcome: 'failed' }),
      })
    );
  });

  it('records the failure code when a provider error fails the request', async () => {
    mockExecuteCompletion.mockRejectedValueOnce(Object.assign(new Error('provider failed'), { status: 503 }));
    const res = await post();
    expect(res.status).toBe(500);
    await res.text();
    expect(mockApiUsage.logUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        completionObservation: expect.objectContaining({ outcome: 'failed', failureCode: 'http_503' }),
      })
    );
  });
});

/** Every JSON `data:` frame in an SSE body, `[DONE]` excluded. */
function frames(body: string): Record<string, unknown>[] {
  return body
    .split('\n\n')
    .map(f => f.trim())
    .filter(f => f.startsWith('data: ') && f.slice(6) !== '[DONE]')
    .map(f => JSON.parse(f.slice(6)));
}

/**
 * The single terminal error frame, asserted to conform to the published contract
 * schema (CompletionStreamEventSchema) rather than merely to be JSON - that parse is
 * what makes an untyped classifier a test failure here and not just in the spec gate.
 */
function errorFrame(body: string) {
  const errors = frames(body).filter(f => f.type === 'error');
  expect(errors).toHaveLength(1);
  return CompletionStreamEventSchema.parse(errors[0]) as { type: 'error'; message: string; code?: string };
}

/** An executeCompletion that opens the stream, then fails. */
const failAfterReady = (error: unknown) => async (params: ExecuteParams) => {
  await params.onReady?.();
  throw error;
};

describe('POST /api/ai/v1/completions - stream', () => {
  it('never streams reasoning text to the caller', async () => {
    mockExecuteCompletion.mockImplementationOnce(async (params: ExecuteParams) => {
      await params.onReady?.();
      await params.onChunk(['<think>'], { channel: 'reasoning' });
      await params.onChunk(['private reasoning'], {
        channel: 'reasoning',
        toolsUsed: [{ name: 'search', arguments: '{}' }],
      });
      await params.onChunk(['</think>'], { channel: 'reasoning' });
      await params.onChunk(['', 'hello'], { outputTokens: 5 });
    });
    const body = await (await post()).text();
    // Join every frame, not just content: a reasoning frame in a tool loop goes out as tool_use.
    const text = frames(body)
      .map(f => f.text)
      .join('');
    expect(text).toBe('hello');
  });

  it('sends a provider block as its own provider_block frame, in order with content', async () => {
    const block = { type: 'server_tool_use', id: 'srvtoolu_1', name: 'tool_search_tool_regex', input: { query: 'x' } };
    mockExecuteCompletion.mockImplementationOnce(async (params: ExecuteParams) => {
      await params.onReady?.();
      await params.onChunk(['', 'searching'], {});
      await params.onChunk([], { providerBlock: { provider: 'anthropic', block } });
      await params.onChunk(['', 'found it'], { outputTokens: 5 });
    });
    const sent = frames(await (await post()).text()).filter(f => f.type !== 'meta');
    expect(sent.map(f => f.type)).toEqual(['content', 'provider_block', 'content']);
    expect(CompletionStreamEventSchema.parse(sent[1])).toEqual({
      type: 'provider_block',
      provider: 'anthropic',
      block,
    });
  });

  it('streams content and terminates with [DONE]', async () => {
    const res = await post();
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const text = await res.text();
    expect(text).toContain('hello');
    expect(text).toContain('[DONE]');
    expect(frames(text).some(f => f.type === 'error')).toBe(false);
  });

  it('starts the heartbeat only once onReady commits the stream', async () => {
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const heartbeats = () => setIntervalSpy.mock.calls.filter(([, ms]) => ms === HEARTBEAT_INTERVAL_MS).length;
    let beforeReady = -1;
    let afterReady = -1;
    mockExecuteCompletion.mockImplementationOnce(async (params: ExecuteParams) => {
      beforeReady = heartbeats();
      await params.onReady?.();
      afterReady = heartbeats();
    });

    await (await post()).text();
    setIntervalSpy.mockRestore();

    expect(beforeReady).toBe(0);
    expect(afterReady).toBe(1);
  });

  it('carries reasoningTokens on the usage frame as a contract-valid subset of outputTokens', async () => {
    mockExecuteCompletion.mockImplementationOnce(async (params: ExecuteParams) => {
      await params.onReady?.();
      await params.onChunk(['', 'hello'], { inputTokens: 10, outputTokens: 40, reasoningTokens: 32 });
    });
    const text = await (await post()).text();
    const usageFrames = frames(text).filter(f => f.usage);
    expect(usageFrames).toHaveLength(1);
    const parsed = CompletionStreamEventSchema.parse(usageFrames[0]) as { usage?: Record<string, unknown> };
    expect(parsed.usage).toMatchObject({ inputTokens: 10, outputTokens: 40, reasoningTokens: 32 });
  });

  it('omits reasoningTokens from the usage frame when the provider reported none', async () => {
    mockExecuteCompletion.mockImplementationOnce(async (params: ExecuteParams) => {
      await params.onReady?.();
      await params.onChunk(['', 'hello'], { inputTokens: 10, outputTokens: 5 });
    });
    const text = await (await post()).text();
    const usage = frames(text).find(f => f.usage)?.usage as Record<string, unknown>;
    expect(usage).toMatchObject({ outputTokens: 5 });
    expect(usage).not.toHaveProperty('reasoningTokens');
  });

  it('passes the per-request usage from the final frame to analytics, so each request is priced on its own tier', async () => {
    const turnUsage = [
      { inputTokens: 1000, outputTokens: 20, cacheReadInputTokens: 150_000 },
      { inputTokens: 2000, outputTokens: 30, cacheReadInputTokens: 151_000 },
    ];
    mockExecuteCompletion.mockImplementationOnce(async (params: ExecuteParams) => {
      await params.onReady?.();
      await params.onChunk(['', 'partial'], { inputTokens: 1000, outputTokens: 20, turnUsage: turnUsage.slice(0, 1) });
      await params.onChunk(['', 'done'], {
        inputTokens: 3000,
        outputTokens: 50,
        cacheReadInputTokens: 301_000,
        cacheCreationInputTokens: 500,
        turnUsage,
        creditsUsed: 7,
      });
      // A trailing frame without the breakdown must not clear the latched one.
      await params.onChunk([''], { stopReason: 'end_turn' });
    });

    await (await post()).text();

    expect(vi.mocked(logCompletionAnalytics)).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'success',
        finalInputTokens: 3000,
        finalCacheReadTokens: 301_000,
        finalCacheWriteTokens: 500,
        finalTurnUsage: turnUsage,
        finalCreditsUsed: 7,
      })
    );
  });

  // Tokens already streamed, so neither a status code nor a pre-flight check can carry the signal.
  it('terminates a partially streamed completion with insufficient_credits', async () => {
    mockExecuteCompletion.mockImplementationOnce(async (params: ExecuteParams) => {
      await params.onReady?.();
      await params.onChunk(['', 'partial answer'], { outputTokens: 3 });
      throw new MockInsufficientCreditsError('ran out mid-generation', 'insufficient_credits');
    });
    const res = await post();
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('partial answer');
    expect(errorFrame(text).code).toBe('insufficient_credits');
    // Terminal: the stream must not also claim a clean finish.
    expect(text).not.toContain('[DONE]');
    // Never prose in a content event: a caller reading only `text` would render the
    // billing failure as part of the assistant's reply.
    expect(frames(text).some(f => f.type === 'content' && String(f.text).includes('credits'))).toBe(false);
  });

  it('keeps spend_cap_exceeded distinct on the error frame', async () => {
    mockExecuteCompletion.mockImplementationOnce(failAfterReady(spendCapExceededError('key hit its cap')));
    const res = await post();
    expect(res.status).toBe(200);
    expect(errorFrame(await res.text()).code).toBe('spend_cap_exceeded');
  });

  const RAW_UPSTREAM =
    '{"error":{"code":404,"message":"models/gemini-2.5-flash is no longer available to new users","status":"NOT_FOUND"}}';
  const RAW_CALLER_UPSTREAM =
    '{"type":"error","error":{"type":"invalid_request_error","message":"messages: at least one message is required"}}';

  it.each([
    [401, 'provider_rejected', 'Model provider rejected our credentials'],
    [403, 'provider_rejected', 'Model provider denied access to this model'],
    [undefined, 'provider_error', 'Model provider returned an error'],
  ] as const)(
    'classifies an upstream %s after the stream opened as %s, with no raw body',
    async (status, code, message) => {
      const upstream = Object.assign(new Error(RAW_UPSTREAM), status === undefined ? {} : { status });
      mockExecuteCompletion.mockImplementationOnce(failAfterReady(upstream));

      const res = await post();
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(errorFrame(text)).toMatchObject({ code, message });
      expect(text).not.toContain('no longer available');
      expect(mockLoggerError).toHaveBeenCalledWith(
        '[CLI_LLM] Handler error',
        expect.objectContaining({
          requestId: expect.any(String),
          error: expect.objectContaining({ message: RAW_UPSTREAM }),
        })
      );
      expect(mockEmitProcessingFailed).toHaveBeenCalledWith('cli-sse', upstream);
    }
  );

  it.each(UPSTREAM_CALLER_ERRORS)(
    'classifies an upstream $name after the stream opened as a sanitized, non-retryable caller error',
    async ({ status, properties }) => {
      const upstream = Object.assign(new Error(RAW_CALLER_UPSTREAM), properties);
      mockExecuteCompletion.mockImplementationOnce(failAfterReady(upstream));

      const text = await (await post()).text();
      expect(errorFrame(text)).toMatchObject({
        code: 'invalid_request',
        message: 'The model provider rejected the request',
      });
      expect(text).not.toContain('at least one message');
      expect(mockLoggerWarn).toHaveBeenCalledWith(
        '[CLI_LLM] Handler error',
        expect.objectContaining({ upstreamStatus: status })
      );
      expect(mockLoggerError).not.toHaveBeenCalled();
      expect(mockEmitProcessingFailed).not.toHaveBeenCalled();
    }
  );

  it.each(UPSTREAM_CALLER_MESSAGES)('keeps caller input error %s non-retryable after streaming', async message => {
    mockExecuteCompletion.mockImplementationOnce(failAfterReady(Object.assign(new Error(message), { status: 400 })));

    const text = await (await post()).text();
    expect(errorFrame(text).code).toBe('invalid_request');
    expect(text).not.toContain(message);
    expect(mockLoggerError).not.toHaveBeenCalled();
    expect(mockEmitProcessingFailed).not.toHaveBeenCalled();
  });

  it.each(UPSTREAM_OPERATOR_ERRORS)(
    'keeps an operator-side upstream %s (%s) after the stream opened as provider_error at error',
    async (status, raw) => {
      const upstream = Object.assign(new Error(raw), { status });
      mockExecuteCompletion.mockImplementationOnce(failAfterReady(upstream));

      const text = await (await post()).text();
      expect(errorFrame(text)).toMatchObject({
        code: 'provider_error',
        message: `Model provider returned an error (upstream ${status})`,
      });
      expect(mockLoggerError).toHaveBeenCalledWith('[CLI_LLM] Handler error', expect.anything());
      expect(text).not.toContain(raw);
      expect(mockLoggerWarn).not.toHaveBeenCalledWith('[CLI_LLM] Handler error', expect.anything());
      expect(mockEmitProcessingFailed).toHaveBeenCalledWith('cli-sse', upstream);
    }
  );

  it('classifies a safety-classifier refusal after the stream opened as content_blocked', async () => {
    const refusal = new Error('Anthropic safety classifier refusal for claude-opus-4-7 - falling back');
    mockExecuteCompletion.mockImplementationOnce(failAfterReady(refusal));

    const res = await post();
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(errorFrame(text)).toMatchObject({ code: 'content_blocked', message: 'The model declined this request' });
    expect(text).not.toContain('falling back');
  });
});

describe('POST /api/ai/v1/completions - pre-stream failures are JSON with a real status', () => {
  it('answers a credential failure without an HTTP status with 401', async () => {
    mockResolveContractAuth.mockRejectedValue(new Error('No authorization token provided'));
    const body = await expectJsonError(await post(), 401);
    expect(body.error).toBe('Authentication failed. Provide a valid API key or JWT token.');
    expect(mockExecuteCompletion).not.toHaveBeenCalled();
    expect(mockLoggerWarn).toHaveBeenCalledWith(
      '[CLI_LLM] Authentication failed',
      expect.objectContaining({ error: expect.objectContaining({ message: 'No authorization token provided' }) })
    );
    expect(mockLoggerError).not.toHaveBeenCalled();
  });

  it('keeps an UnauthorizedError of its own as 401 with its message', async () => {
    mockResolveContractAuth.mockRejectedValue(new UnauthorizedError('User not found or banned'));
    const body = await expectJsonError(await post(), 401);
    expect(body.error).toBe('User not found or banned');
  });

  it('answers an unreachable database during API-key auth with 503, Retry-After and no driver text', async () => {
    mockResolveContractAuth.mockRejectedValue(
      toApiKeyAuthError(Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:27017'), { name: 'MongoNetworkError' }))
    );
    const response = await post();
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('5');
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.error).toBe('Authentication temporarily unavailable');
    expect(JSON.stringify(body)).not.toMatch(/ECONNREFUSED|10\.0\.0\.1/);
    expect(mockExecuteCompletion).not.toHaveBeenCalled();
  });

  it('answers an unknown API key with 401', async () => {
    mockResolveContractAuth.mockRejectedValue(new UnauthorizedError('Invalid or expired API key'));
    const body = await expectJsonError(await post(), 401);
    expect(body.error).toBe('Invalid or expired API key');
  });

  it('answers a scope miss with 403 and required_scopes', async () => {
    mockResolveContractAuth.mockRejectedValue(
      new ForbiddenError('API key does not have permission for this endpoint (requires ai:chat or ai:generate)', {
        required_scopes: ['ai:chat', 'ai:generate'],
      })
    );
    const body = await expectJsonError(await post(), 403);
    expect(body.required_scopes).toEqual(['ai:chat', 'ai:generate']);
    expect(ScopeForbiddenErrorSchema.safeParse(body).success).toBe(true);
  });

  it('answers an empty conversation with 400 before authenticating or logging an error', async () => {
    const body = await expectJsonError(await post({ model: 'test-model', messages: [] }), 400);
    expect(String(body.error)).toContain('messages');
    expect(mockResolveContractAuth).not.toHaveBeenCalled();
    expect(mockExecuteCompletion).not.toHaveBeenCalled();
    expect(mockLoggerError).not.toHaveBeenCalled();
  });

  it('answers other schema failures with 422 naming the failing path, before authenticating', async () => {
    const body = await expectJsonError(await post({ messages: [{ role: 'user', content: 'hi' }] }), 422);
    expect(String(body.error)).toContain('model');
    expect(mockResolveContractAuth).not.toHaveBeenCalled();
  });

  it('answers a non-JSON content type with 422 from the schema, not a body-parser error', async () => {
    await expectJsonError(await postRaw('model=x', 'text/plain'), 422);
  });

  it('answers an api-key rate limit with 429, Retry-After and the X-RateLimit headers, without leaking them into the body', async () => {
    vi.mocked(checkApiKeyRateLimitOrThrow).mockRejectedValueOnce(
      new TooManyRequestsError('Rate limit exceeded: 10 requests per minute. Try again in 12 seconds.', {
        retryAfter: 12,
        rateLimitHeaders: { 'X-RateLimit-Limit-Minute': 10, 'X-RateLimit-Remaining-Minute': 0 },
      })
    );
    const res = await post();
    const body = await expectJsonError(res, 429);
    expect(res.headers.get('retry-after')).toBe('12');
    expect(res.headers.get('x-ratelimit-limit-minute')).toBe('10');
    expect(body.error).toBe('Rate limit exceeded: 10 requests per minute. Try again in 12 seconds.');
    expect(mockLoggerError).not.toHaveBeenCalled();
    expect(vi.mocked(logCompletionAnalytics)).not.toHaveBeenCalled();
    const documented = Object.keys(ApiErrorSchema.shape);
    for (const key of Object.keys(body)) expect(documented).toContain(key);
  });

  it('does not report a non-rate-limit failure in the rate-limit step as a 429', async () => {
    vi.mocked(checkApiKeyRateLimitOrThrow).mockRejectedValueOnce(new Error('cache unavailable'));
    const body = await expectJsonError(await post(), 500);
    expect(body.error).toBe('Internal error');
  });

  it('answers an unknown model with 400', async () => {
    mockExecuteCompletion.mockRejectedValueOnce(
      new BadRequestError("Unknown model 'gpt-9000'. List the models you can call with GET /api/v1/models.", {
        errorCode: 'unknown_model',
      })
    );
    const body = await expectJsonError(await post(), 400);
    expect(body.error).toBe("Unknown model 'gpt-9000'. List the models you can call with GET /api/v1/models.");
    expect(body.errorCode).toBe('unknown_model');
  });

  it('answers an adapter empty-message refusal with 400 and no error-level log', async () => {
    mockExecuteCompletion.mockRejectedValueOnce(
      new BadRequestError('request must contain at least one non-empty user or assistant message')
    );

    const body = await expectJsonError(await post(), 400);
    expect(body.error).toBe('request must contain at least one non-empty user or assistant message');
    expect(mockLoggerError).not.toHaveBeenCalled();
  });

  it.each(UPSTREAM_CALLER_ERRORS)(
    'answers an upstream $name with sanitized 400 invalid_request JSON and warns',
    async ({ status, properties }) => {
      const raw = 'upstream rejected secret-model-name with private request details';
      mockExecuteCompletion.mockRejectedValueOnce(Object.assign(new Error(raw), properties));

      const body = await expectJsonError(await post(), 400);
      expect(body).toMatchObject({
        error: 'The model provider rejected the request',
        errorCode: 'invalid_request',
      });
      expect(JSON.stringify(body)).not.toContain('secret-model-name');
      expect(mockLoggerWarn).toHaveBeenCalledWith(
        '[CLI_LLM] Handler error',
        expect.objectContaining({ upstreamStatus: status, error: expect.objectContaining({ message: raw }) })
      );
      expect(mockLoggerError).not.toHaveBeenCalled();
      expect(mockEmitProcessingFailed).not.toHaveBeenCalled();
    }
  );

  it.each(UPSTREAM_CALLER_MESSAGES)('keeps caller input error %s as a sanitized 400', async message => {
    mockExecuteCompletion.mockRejectedValueOnce(Object.assign(new Error(message), { status: 400 }));

    const body = await expectJsonError(await post(), 400);
    expect(body.errorCode).toBe('invalid_request');
    expect(JSON.stringify(body)).not.toContain(message);
    expect(mockLoggerError).not.toHaveBeenCalled();
    expect(mockEmitProcessingFailed).not.toHaveBeenCalled();
  });

  it.each(UPSTREAM_OPERATOR_ERRORS)(
    'keeps an operator-side upstream %s (%s) as a 500 and logs it at error',
    async (status, raw) => {
      mockExecuteCompletion.mockRejectedValueOnce(Object.assign(new Error(raw), { status }));

      const body = await expectJsonError(await post(), 500);
      expect(body.error).toBe('Internal error');
      expect(JSON.stringify(body)).not.toContain(raw);
      expect(mockLoggerWarn).not.toHaveBeenCalledWith('[CLI_LLM] Handler error', expect.anything());
      expect(mockLoggerError).toHaveBeenCalledWith(
        '[CLI_LLM] Handler error',
        expect.objectContaining({ upstreamStatus: status })
      );
      expect(mockEmitProcessingFailed).toHaveBeenCalledWith('cli-sse', expect.objectContaining({ status }));
    }
  );

  it.each([429, 500, 503])('keeps an upstream %s as a 500 and logs it at error', async status => {
    mockExecuteCompletion.mockRejectedValueOnce(Object.assign(new Error('provider failed'), { status }));

    const body = await expectJsonError(await post(), 500);
    expect(body.error).toBe('Internal error');
    expect(mockLoggerError).toHaveBeenCalledWith(
      '[CLI_LLM] Handler error',
      expect.objectContaining({ upstreamStatus: status })
    );
    expect(mockLoggerWarn).not.toHaveBeenCalledWith('[CLI_LLM] Handler error', expect.anything());
    expect(mockEmitProcessingFailed).toHaveBeenCalledWith('cli-sse', expect.objectContaining({ status }));
  });

  it('answers a refused tool search request with 400 and its errorCode', async () => {
    mockExecuteCompletion.mockRejectedValueOnce(
      new BadRequestError('no tool search here', { errorCode: 'tool_search_unsupported' })
    );
    const body = await expectJsonError(await post(), 400);
    expect(body.errorCode).toBe('tool_search_unsupported');
  });

  it('answers a refused credit hold with 422 insufficient_credits', async () => {
    mockExecuteCompletion.mockRejectedValueOnce(
      new MockInsufficientCreditsError('out of credits', 'insufficient_credits')
    );
    const body = await expectJsonError(await post(), 422);
    expect(body.errorCode).toBe('insufficient_credits');
    expect(InsufficientCreditsErrorSchema.safeParse(body).success).toBe(true);
  });

  it('answers a run whose credit budget is used up with 422 run_budget_exhausted', async () => {
    mockExecuteCompletion.mockRejectedValueOnce(
      new UnprocessableEntityError("This run's credit budget is used up.", {
        errorCode: RUN_BUDGET_EXHAUSTED_ERROR_CODE,
      })
    );
    const body = await expectJsonError(await post(), 422);
    expect(body.errorCode).toBe(RUN_BUDGET_EXHAUSTED_ERROR_CODE);
    expect(CompletionsUnprocessableErrorSchema.safeParse(body).success).toBe(true);
  });

  it('keeps spend_cap_exceeded distinct on a pre-stream 422', async () => {
    mockExecuteCompletion.mockRejectedValueOnce(spendCapExceededError('key hit its cap'));
    const body = await expectJsonError(await post(), 422);
    expect(body.errorCode).toBe('spend_cap_exceeded');
    expect(InsufficientCreditsErrorSchema.safeParse(body).success).toBe(true);
  });

  it('answers a frozen caller with 403 spend_frozen, its scope, and no reason, before the cap or the provider', async () => {
    mockFindActiveFreeze.mockResolvedValue({
      scopeType: 'apiKey',
      frozenAt: new Date('2026-11-16T00:00:00.000Z'),
      reason: 'internal note',
    });
    const body = await expectJsonError(await post(), 403);
    expect(body).toMatchObject({
      errorCode: 'spend_frozen',
      frozenScope: 'api_key',
      frozenAt: '2026-11-16T00:00:00.000Z',
    });
    expect(JSON.stringify(body)).not.toContain('internal note');
    expect(mockCheckFreeTierDailySpendCap).not.toHaveBeenCalled();
    expect(mockExecuteCompletion).not.toHaveBeenCalled();
  });

  it('checks the user, billing org and key, and tells executeCompletion the freeze was already checked', async () => {
    mockResolveContractAuth.mockResolvedValue({
      method: 'apiKey',
      userId: 'user-1',
      apiKeyInfo: { keyId: 'key-1', userId: 'user-1', billingOwnerType: 'User' },
    });
    await (await post()).text();
    expect(mockFindActiveFreeze).toHaveBeenCalledWith({ userId: 'user-1', organizationId: null, apiKeyId: 'key-1' });
    expect(mockExecuteCompletion).toHaveBeenCalledWith(
      expect.objectContaining({ spendFreezeChecked: true, apiKeyBillingOwnerType: 'User' })
    );
  });

  it('keeps the acting user in the subject of an org-billed key', async () => {
    mockResolveContractAuth.mockResolvedValue({
      method: 'apiKey',
      userId: 'user-1',
      apiKeyInfo: { keyId: 'key-1', userId: 'user-1', billingOwnerType: 'Organization', organizationId: 'org-1' },
    });
    await (await post()).text();
    expect(mockFindActiveFreeze).toHaveBeenCalledWith({ userId: 'user-1', organizationId: 'org-1', apiKeyId: 'key-1' });
  });

  it('answers a catalogued model without a backend with 503 provider_not_configured', async () => {
    mockExecuteCompletion.mockRejectedValueOnce(
      new HTTPError(503, 'Failed to create LLM backend for model: claude-x', { errorCode: 'provider_not_configured' })
    );
    const body = await expectJsonError(await post(), 503);
    expect(body.errorCode).toBe('provider_not_configured');
  });

  it('answers a database connect failure with a retryable 503 before anything else runs', async () => {
    dbConnection.readyState = 0;
    mockConnectDB.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    const body = await expectJsonError(await post(), 503);
    expect(body.errorCode).toBeUndefined();
    expect(mockResolveContractAuth).not.toHaveBeenCalled();
  });

  it('answers a non-HTTP failure before onReady with 500 Internal error and logs the full error', async () => {
    mockExecuteCompletion.mockRejectedValueOnce(new Error('model backend blew up'));
    const body = await expectJsonError(await post(), 500);
    expect(body.error).toBe('Internal error');
    expect(mockLoggerError).toHaveBeenCalledWith(
      '[CLI_LLM] Handler error',
      expect.objectContaining({
        requestId: body.request_id,
        error: expect.objectContaining({ message: 'model backend blew up' }),
      })
    );
    expect(mockEmitProcessingFailed).toHaveBeenCalledWith(
      'cli-sse',
      expect.objectContaining({ message: 'model backend blew up' })
    );
  });
});

describe('POST /api/ai/v1/completions - body-parser and method failures', () => {
  it('answers malformed JSON with 400', async () => {
    await expectJsonError(await postRaw('{"model":'), 400);
    expect(mockExecuteCompletion).not.toHaveBeenCalled();
  });

  it('answers a body over 25mb with 413', async () => {
    // body-parser rejects on the declared length but only answers once the request has been
    // consumed, so the bytes must be sent; one shared 64 KiB chunk keeps memory flat.
    const { port } = new URL(baseUrl);
    const total = 26 * 1024 * 1024;
    const chunk = Buffer.alloc(64 * 1024, 'x');
    const result = await new Promise<{ status?: number; contentType?: string; text: string }>((resolve, reject) => {
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port: Number(port),
          path: '/api/ai/v1/completions',
          method: 'POST',
          headers: { 'content-type': 'application/json', 'content-length': total, 'x-api-key': 'b4m_live_test' },
        },
        res => {
          let text = '';
          res.on('data', c => (text += c));
          res.on('end', () => {
            req.destroy();
            resolve({ status: res.statusCode, contentType: String(res.headers['content-type']), text });
          });
        }
      );
      req.setTimeout(10000, () => req.destroy(new Error('413 test timed out')));
      req.on('error', reject);
      let sent = 0;
      const pump = () => {
        while (sent < total) {
          sent += chunk.length;
          if (!req.write(chunk)) return void req.once('drain', pump);
        }
        req.end();
      };
      pump();
    });
    expect(result.status).toBe(413);
    expect(result.contentType).toContain('application/json');
    const parsed = JSON.parse(result.text);
    expect(parsed.error).toEqual(expect.any(String));
    expectMatchesContract(413, parsed);
  });

  it('answers an unsupported charset with 400, not 415', async () => {
    await expectJsonError(await postRaw(JSON.stringify(COMPLETION), 'application/json; charset=bogus-charset'), 400);
  });

  it('answers GET with 405 JSON carrying Allow and X-Request-Id', async () => {
    const res = await fetch(COMPLETIONS_URL());
    await expectJsonError(res, 405);
    expect(res.headers.get('allow')).toContain('POST');
  });
});

describe('POST /api/ai/v1/completions - rate limits from the real limiters', () => {
  const loadActualAuth = () =>
    vi.importActual<typeof import('@bike4mind/server-utils/cli/auth')>('@bike4mind/server-utils/cli/auth');

  it('turns a JWT limiter throw into a 429 with Retry-After', async () => {
    const actual = await loadActualAuth();
    mockResolveContractAuth.mockResolvedValue({ method: 'jwt', userId: 'u1', user: {} });
    vi.mocked(checkRateLimit).mockImplementationOnce(actual.checkRateLimit);
    mockCacheGet.mockResolvedValue(1_000_000);
    mockCacheTtl.mockResolvedValue(900_000);

    const res = await post();
    const body = await expectJsonError(res, 429);
    expect(res.headers.get('retry-after')).toBe('900');
    expect(body.error).toBe('Rate limit exceeded. Try again in 900 seconds.');
    expect(mockExecuteCompletion).not.toHaveBeenCalled();
  });

  it('turns an API-key limiter throw into a 429 with Retry-After and the rate-limit headers', async () => {
    const actual = await loadActualAuth();
    vi.mocked(checkApiKeyRateLimitOrThrow).mockImplementationOnce(actual.checkApiKeyRateLimitOrThrow);
    mockCheckApiKeyRateLimit.mockResolvedValue({
      allowed: false,
      error: 'Rate limit exceeded: 10 requests per minute. Try again in 12 seconds.',
      retryAfter: 12,
      limitType: 'minute',
      limit: 10,
      headers: { 'X-RateLimit-Limit-Minute': 10, 'X-RateLimit-Remaining-Minute': 0 },
    });

    const res = await post();
    const body = await expectJsonError(res, 429);
    expect(res.headers.get('retry-after')).toBe('12');
    expect(res.headers.get('x-ratelimit-limit-minute')).toBe('10');
    expect(res.headers.get('x-ratelimit-remaining-minute')).toBe('0');
    expect(body.errorCode).toBe('api_key_rate_limit_exceeded');
    expect(body.limit).toBe(10);
    expect(body.windowSeconds).toBe(60);
    expect(body).not.toHaveProperty('retryAfter');
    expect(body).not.toHaveProperty('rateLimitHeaders');
  });

  it('returns the unpaid daily limit message and upgradeUrl in the error envelope', async () => {
    const actual = await loadActualAuth();
    vi.mocked(checkApiKeyRateLimitOrThrow).mockImplementationOnce(actual.checkApiKeyRateLimitOrThrow);
    const error = "Daily limit reached: accounts that haven't paid can make 7 API requests per day with each key.";
    mockCheckApiKeyRateLimit.mockResolvedValue({
      allowed: false,
      error,
      retryAfter: 3600,
      limitType: 'day',
      limit: 7,
      upgradeUrl: 'https://app.example.com/billing/plans',
      headers: { 'X-RateLimit-Limit-Day': 7, 'X-RateLimit-Remaining-Day': 0 },
    });

    const res = await post();
    const body = await expectJsonError(res, 429);
    expect(res.headers.get('retry-after')).toBe('3600');
    expect(body).toMatchObject({
      error,
      errorCode: 'api_key_daily_limit_exceeded',
      limit: 7,
      windowSeconds: 86_400,
      upgradeUrl: 'https://app.example.com/billing/plans',
    });
  });
});

describe('POST /api/ai/v1/completions - body-parser error handler', () => {
  /** A fresh app whose express.json is replaced by `middleware`, so the route's own error handler runs. */
  async function withJsonMiddleware(
    middleware: express.RequestHandler,
    sink?: (err: unknown) => void
  ): Promise<{ url: string; close: () => void }> {
    const jsonSpy = vi.spyOn(express, 'json').mockReturnValueOnce(middleware);
    const app = express();
    registerExternalRoutes(app, () => {});
    jsonSpy.mockRestore();
    if (sink) {
      app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
        sink(err);
        res.end();
      });
    }
    const srv = await new Promise<Server>(resolve => {
      const s = app.listen(0, () => resolve(s));
    });
    return { url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`, close: () => srv.close() };
  }

  const send = (url: string) =>
    fetch(`${url}/api/ai/v1/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(COMPLETION),
    });

  it('answers a non-4xx parser failure with a generic 500 and logs the real error', async () => {
    const parserError = Object.assign(new Error('stream exploded: internal detail'), { status: 500 });
    const app = await withJsonMiddleware((_req, _res, next) => next(parserError));
    try {
      const res = await send(app.url);
      const body = await expectJsonError(res, 500);
      expect(body.error).toBe('Internal error');
      expect(JSON.stringify(body)).not.toContain('internal detail');
      expect(mockLoggerError).toHaveBeenCalledWith(
        '[CLI_LLM] Body parser error',
        expect.objectContaining({
          requestId: body.request_id,
          error: expect.objectContaining({ message: 'stream exploded: internal detail' }),
        })
      );
      expect(mockExecuteCompletion).not.toHaveBeenCalled();
    } finally {
      app.close();
    }
  });

  it('hands the error to the next handler once headers have gone out', async () => {
    const parserError = Object.assign(new Error('late failure'), { status: 500 });
    const seen: unknown[] = [];
    const app = await withJsonMiddleware(
      (_req, res, next) => {
        res.flushHeaders();
        next(parserError);
      },
      err => seen.push(err)
    );
    try {
      await (await send(app.url)).text();
      expect(seen).toEqual([parserError]);
      expect(mockLoggerError).not.toHaveBeenCalled();
    } finally {
      app.close();
    }
  });
});

describe('POST /api/ai/v1/completions - failures after the stream opened', () => {
  const RAW = 'upstream said: secret-model-name is unavailable';

  it.each([
    ['axios 429', { response: { status: 429 } }, 'Model provider returned an error (upstream 429)'],
    ['axios 500', { response: { status: 500 } }, 'Model provider returned an error (upstream 500)'],
    ['aws sdk 429', { $metadata: { httpStatusCode: 429 } }, 'Model provider returned an error (upstream 429)'],
    [
      'bedrock 400 without $metadata',
      { name: 'ValidationException', $fault: 'client' },
      'The model provider rejected the request',
    ],
  ])('sanitizes an %s into an error frame without the raw message', async (name, shape, message) => {
    const upstream = Object.assign(new Error(RAW), shape, { isAxiosError: 'response' in shape });
    mockExecuteCompletion.mockImplementationOnce(failAfterReady(upstream));

    const res = await post();
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(errorFrame(text)).toMatchObject({
      code: name === 'bedrock 400 without $metadata' ? 'invalid_request' : 'provider_error',
      message,
    });
    expect(text).not.toContain('secret-model-name');
  });

  it('classifies an exhausted caller max_tokens in-band and logs it at warn', async () => {
    mockExecuteCompletion.mockImplementationOnce(
      failAfterReady(new OutputBudgetExhaustedError('DeepSeek', 'secret-model-name'))
    );

    const text = await (await post({ ...COMPLETION, max_tokens: 256 })).text();
    expect(errorFrame(text)).toMatchObject({ code: 'output_budget_exhausted' });
    expect(text).not.toContain('secret-model-name');
    expect(mockLoggerWarn).toHaveBeenCalledWith('[CLI_LLM] Handler error', expect.anything());
  });

  it.each([
    ['unset', undefined],
    ['non-positive', 0],
  ])('keeps a %s max_tokens budget that ran out as provider_error, still at warn', async (_label, maxTokens) => {
    mockLoggerError.mockClear();
    mockExecuteCompletion.mockImplementationOnce(failAfterReady(new OutputBudgetExhaustedError('DeepSeek', 'm')));

    const text = await (
      await post(maxTokens === undefined ? COMPLETION : { ...COMPLETION, max_tokens: maxTokens })
    ).text();
    expect(errorFrame(text)).toMatchObject({ code: 'provider_error' });
    expect(mockLoggerWarn).toHaveBeenCalledWith('[CLI_LLM] Handler error', expect.anything());
    expect(mockLoggerError).not.toHaveBeenCalledWith('[CLI_LLM] Handler error', expect.anything());
  });

  it('classifies a Bedrock AccessDeniedException as provider_rejected and logs its status', async () => {
    const legacy = 'Access denied. This Model is marked by provider as Legacy';
    const upstream = Object.assign(new Error(legacy), { name: 'AccessDeniedException', $fault: 'client' });
    mockExecuteCompletion.mockImplementationOnce(failAfterReady(upstream));

    const text = await (await post()).text();
    expect(errorFrame(text)).toMatchObject({
      code: 'provider_rejected',
      message: 'Model provider denied access to this model',
    });
    expect(text).not.toContain('Legacy');
    expect(mockLoggerError).toHaveBeenCalledWith(
      '[CLI_LLM] Handler error',
      expect.objectContaining({
        upstreamStatus: 403,
        error: expect.objectContaining({ name: 'AccessDeniedException', message: legacy }),
      })
    );
  });
});

const HEARTBEAT_INTERVAL_MS = 10_000;

/** Runs one request and expects the heartbeat interval it started to be cleared; `setup` arms mocks first. */
async function runAndExpectHeartbeatCleared(setup?: () => void): Promise<string> {
  const setSpy = vi.spyOn(globalThis, 'setInterval');
  const clearSpy = vi.spyOn(globalThis, 'clearInterval');
  try {
    setup?.();
    const text = await (await post()).text();
    const heartbeatIndex = setSpy.mock.calls.findIndex(([, ms]) => ms === HEARTBEAT_INTERVAL_MS);
    expect(heartbeatIndex).toBeGreaterThanOrEqual(0);
    const timer = setSpy.mock.results[heartbeatIndex].value;
    await vi.waitFor(() => expect(clearSpy).toHaveBeenCalledWith(timer));
    return text;
  } finally {
    setSpy.mockRestore();
    clearSpy.mockRestore();
  }
}

describe('POST /api/ai/v1/completions - heartbeat teardown', () => {
  it('clears the interval after a successful stream', async () => {
    const text = await runAndExpectHeartbeatCleared();
    expect(text.endsWith('\n\n')).toBe(true);
  });

  it('clears the interval after an in-band error', async () => {
    const text = await runAndExpectHeartbeatCleared(() => {
      mockExecuteCompletion.mockImplementationOnce(failAfterReady(new Error('provider failed')));
    });
    expect(text.endsWith('\n\n')).toBe(true);
  });
});

describe('POST /api/ai/v1/completions - failure analytics', () => {
  it('clears the heartbeat before a hanging analytics write after an in-band error', async () => {
    await runAndExpectHeartbeatCleared(() => {
      mockExecuteCompletion.mockImplementationOnce(failAfterReady(new Error('provider failed')));
      vi.mocked(logCompletionAnalytics).mockReturnValueOnce(new Promise(() => {}));
    });
  });

  it('answers before a hanging analytics write settles', async () => {
    mockExecuteCompletion.mockRejectedValueOnce(new Error('boom'));
    vi.mocked(logCompletionAnalytics).mockReturnValueOnce(new Promise(() => {}));
    await expectJsonError(await post(), 500);
  });

  it('logs a failed analytics write with the request id instead of swallowing it', async () => {
    mockExecuteCompletion.mockRejectedValueOnce(new Error('boom'));
    vi.mocked(logCompletionAnalytics).mockRejectedValueOnce(new Error('analytics down'));
    const body = await expectJsonError(await post(), 500);
    await vi.waitFor(() =>
      expect(mockLoggerWarn).toHaveBeenCalledWith(
        '[CLI_LLM] Failure analytics write failed',
        expect.objectContaining({
          requestId: body.request_id,
          error: expect.objectContaining({ message: 'analytics down' }),
        })
      )
    );
  });

  it('logs an undefined upstreamStatus when a non-Error is thrown', async () => {
    mockExecuteCompletion.mockImplementationOnce(failAfterReady('boom' as unknown as Error));

    const text = await (await post()).text();
    expect(errorFrame(text)).toMatchObject({ code: 'provider_error', message: 'Model provider returned an error' });
    expect(mockLoggerError).toHaveBeenCalledWith(
      '[CLI_LLM] Handler error',
      expect.objectContaining({ upstreamStatus: undefined })
    );
  });
});

describe('POST /api/ai/v1/completions - admin role on the reloaded owner', () => {
  type ScopeActor = (<U extends { isAdmin?: boolean }>(actor: U) => U) | undefined;
  const scopeActorOfCall = (): ScopeActor => mockExecuteCompletion.mock.calls[0][0].scopeActor;
  const asKey = (scopes: string[]) =>
    mockResolveContractAuth.mockResolvedValue({
      method: 'apiKey',
      userId: 'user-1',
      apiKeyInfo: { keyId: 'key-1', userId: 'user-1', scopes },
    });

  it('withholds an admin owner role for a key without the admin scope', async () => {
    asKey([ApiKeyScope.AI_CHAT]);
    expect((await post()).status).toBe(200);
    expect(scopeActorOfCall()?.({ isAdmin: true }).isAdmin).toBe(false);
  });

  it('keeps the role for a key with the admin scope', async () => {
    asKey([ApiKeyScope.AI_CHAT, ApiKeyScope.ADMIN]);
    expect((await post()).status).toBe(200);
    expect(scopeActorOfCall()).toBeUndefined();
  });

  it('keeps the role for a JWT session', async () => {
    mockResolveContractAuth.mockResolvedValue({ method: 'jwt', userId: 'u1', user: {} });
    expect((await postAs({})).status).toBe(200);
    expect(scopeActorOfCall()).toBeUndefined();
  });
});

describe('POST /api/ai/v1/completions - untrusted owner quotas', () => {
  it("admits an API-key completion against the owner's quotas and holds a slot for it", async () => {
    mockResolveContractAuth.mockResolvedValue({
      method: 'apiKey',
      userId: 'user-1',
      apiKeyInfo: { keyId: 'key-1', userId: 'user-1', billingOwnerType: 'User', ownerUntrusted: true },
    });
    expect((await post()).status).toBe(200);
    expect(mockAdmitApiKeyCompletion).toHaveBeenCalledWith({
      owner: 'user-1',
      ownerUntrusted: true,
      billingOwnerType: 'User',
      holdSlot: true,
    });
  });

  it('does not apply them to a JWT session', async () => {
    mockResolveContractAuth.mockResolvedValue({ method: 'jwt', userId: 'u1', user: {} });
    expect((await postAs({})).status).toBe(200);
    expect(mockAdmitApiKeyCompletion).not.toHaveBeenCalled();
  });

  it('frees the slot after a completed stream', async () => {
    const res = await post();
    await res.text();
    await vi.waitFor(() => expect(quotaRelease).toHaveBeenCalled());
  });

  it('frees the slot when the completion fails', async () => {
    mockExecuteCompletion.mockRejectedValue(new Error('boom'));
    const res = await post();
    await res.text();
    await vi.waitFor(() => expect(quotaRelease).toHaveBeenCalled());
  });

  it('holds the slot after the client disconnects until the completion settles, then frees it', async () => {
    let finishCompletion: () => void = () => {};
    mockExecuteCompletion.mockImplementation(async (params: ExecuteParams) => {
      await params.onReady?.();
      await new Promise<void>(resolve => {
        finishCompletion = resolve;
      });
    });
    const controller = new AbortController();
    const res = await fetch(COMPLETIONS_URL(), {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'b4m_live_test' },
      body: JSON.stringify(COMPLETION),
      signal: controller.signal,
    });
    expect(res.status).toBe(200);
    controller.abort();
    // Long enough for the server to see the socket close.
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(quotaRelease).not.toHaveBeenCalled();

    finishCompletion();
    await vi.waitFor(() => expect(quotaRelease).toHaveBeenCalledTimes(1));
  });

  it('answers a refused quota with a 429, its errorCode and Retry-After, without starting the completion', async () => {
    mockAdmitApiKeyCompletion.mockRejectedValue(
      new TooManyRequestsError('Token rate limit exceeded', { errorCode: 'token_rate_limit_exceeded', retryAfter: 12 })
    );
    const res = await post();
    const body = await expectJsonError(res, 429);
    expect(body.errorCode).toBe('token_rate_limit_exceeded');
    expect(res.headers.get('retry-after')).toBe('12');
    expect(mockExecuteCompletion).not.toHaveBeenCalled();
  });
});

describe('daily cap billing target', () => {
  it.each([undefined, 'team-org'])('uses the completion billing target %s', async organizationId => {
    mockResolveContractAuth.mockResolvedValueOnce({
      method: 'apiKey',
      userId: 'user-1',
      apiKeyInfo: { keyId: 'key-1', userId: 'user-1', scopes: [ApiKeyScope.AI_CHAT], organizationId },
    });

    const response = await post();
    await response.text();

    expect(response.status).toBe(200);
    expect(mockCheckFreeTierDailySpendCap).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-1', billingOrganizationId: organizationId })
    );
    expect(mockExecuteCompletion).toHaveBeenCalledWith(
      expect.objectContaining({ billingOrganizationId: organizationId })
    );
  });
});

describe('POST /api/ai/v1/completions - billing organization choice', () => {
  const jwtUser = { id: 'user-1', isAdmin: false };
  const asJwt = () => {
    mockResolveContractAuth.mockResolvedValueOnce({ method: 'jwt', userId: 'user-1', user: {} });
    vi.mocked(userRepository.findById).mockResolvedValueOnce(jwtUser as never);
  };
  const orgBilledKey = () =>
    mockResolveContractAuth.mockResolvedValueOnce({
      method: 'apiKey',
      userId: 'user-1',
      apiKeyInfo: { keyId: 'key-1', userId: 'user-1', organizationId: 'org-1', billingOwnerType: 'Organization' },
    });
  const expectBilledTo = (organizationId: string | undefined) => {
    expect(mockExecuteCompletion).toHaveBeenCalledWith(
      expect.objectContaining({ billingOrganizationId: organizationId })
    );
    expect(mockCheckFreeTierDailySpendCap).toHaveBeenCalledWith(
      expect.objectContaining({ billingOrganizationId: organizationId })
    );
    expect(mockFindActiveFreeze).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: organizationId ?? null })
    );
  };

  it.each([
    ['omitted', {}],
    ['null', { organization_id: null }],
  ])('bills a signed-in caller personally when organization_id is %s', async (_label, extra) => {
    asJwt();
    await (await post({ ...COMPLETION, ...extra })).text();

    expectBilledTo(undefined);
    expect(mockResolveActiveOrg).not.toHaveBeenCalled();
  });

  it('bills the named organization when the signed-in caller may use it', async () => {
    asJwt();
    mockResolveActiveOrg.mockResolvedValueOnce('org-2');
    await (await post({ ...COMPLETION, organization_id: ' org-2 ' })).text();

    expect(mockResolveActiveOrg).toHaveBeenCalledWith({ user: jwtUser }, 'org-2');
    expectBilledTo('org-2');
  });

  it('refuses an organization the signed-in caller may not use before any completion', async () => {
    asJwt();
    mockResolveActiveOrg.mockRejectedValueOnce(
      new ForbiddenError('You are not a member of the selected organization.')
    );

    await expectJsonError(await post({ ...COMPLETION, organization_id: 'org-9' }), 403);

    expect(mockExecuteCompletion).not.toHaveBeenCalled();
    expect(mockCheckFreeTierDailySpendCap).not.toHaveBeenCalled();
    expect(mockFindActiveFreeze).not.toHaveBeenCalled();
  });

  it('refuses an organization-billed key that names another organization', async () => {
    orgBilledKey();

    const body = await expectJsonError(await post({ ...COMPLETION, organization_id: 'org-2' }), 403);

    expect(body.errorCode).toBe('billing_organization_mismatch');
    expect(mockExecuteCompletion).not.toHaveBeenCalled();
  });

  it('refuses an organization-billed key that asks for personal credits', async () => {
    orgBilledKey();

    await expectJsonError(await post({ ...COMPLETION, organization_id: null }), 403);

    expect(mockExecuteCompletion).not.toHaveBeenCalled();
  });

  it.each([
    ['omitted', {}],
    ["set to the key's organization", { organization_id: 'org-1' }],
  ])('bills the key organization when organization_id is %s', async (_label, extra) => {
    orgBilledKey();
    await (await post({ ...COMPLETION, ...extra })).text();

    expectBilledTo('org-1');
  });
});

describe('POST /api/ai/v1/completions - run attribution', () => {
  const RUN_ID = '0b6f3c2e-7d4a-4f51-9a8e-2c1d5e6f7a80';
  const RUN = { runId: RUN_ID, role: 'worker', purpose: 'explore', taskId: 'task-1' };
  const storedRun = (overrides: Record<string, unknown> = {}) => ({
    runId: RUN_ID,
    userId: 'user-1',
    ownerType: 'User',
    ownerId: 'user-1',
    createdAt: new Date(),
    ...overrides,
  });

  it('passes a run the caller minted through to the completion', async () => {
    mockFindCompletionRun.mockResolvedValueOnce(storedRun());

    const res = await post({ ...COMPLETION, run: RUN });
    await res.text();

    expect(res.status).toBe(200);
    expect(mockFindCompletionRun).toHaveBeenCalledWith(RUN_ID);
    expect(mockExecuteCompletion).toHaveBeenCalledWith(expect.objectContaining({ run: RUN }));
  });

  // Only POST /api/v1/completion-runs/{runId}/budget raises a run budget; a completion only draws on it.
  it('never changes a run budget from a worker completion, whatever root session or budget it names', async () => {
    mockFindCompletionRun.mockResolvedValueOnce(storedRun({ rootSessionId: 'root-a', budgetCredits: 500 }));

    const res = await post({
      ...COMPLETION,
      sessionId: 'root-b',
      rootSessionId: 'root-b',
      budgetCredits: 1_000_000,
      run: { ...RUN, budgetCredits: 1_000_000, rootSessionId: 'root-b' },
    });
    await res.text();

    expect(res.status).toBe(200);
    expect(mockRaiseRunBudget).not.toHaveBeenCalled();
    expect(mockCreateCompletionRun).not.toHaveBeenCalled();
    const [completion] = mockExecuteCompletion.mock.calls.at(-1) as [Record<string, unknown>];
    expect(completion.run).toEqual(RUN);
    expect(completion).not.toHaveProperty('budgetCredits');
    expect(completion).not.toHaveProperty('rootSessionId');
  });

  it('rejects evaluation attribution without a verified run before provider execution', async () => {
    await expectJsonError(await post({ ...COMPLETION, evaluation: { version: 1, requestId: RUN_ID } }), 400);
    expect(mockExecuteCompletion).not.toHaveBeenCalled();
  });

  it('requires evaluation attribution on an evaluation run', async () => {
    mockFindCompletionRun.mockResolvedValueOnce(storedRun({ evaluation: { version: 1 } }));
    await expectJsonError(await post({ ...COMPLETION, run: RUN }), 400);
    expect(mockExecuteCompletion).not.toHaveBeenCalled();
  });

  it('rejects evaluation attribution on an ordinary run', async () => {
    mockFindCompletionRun.mockResolvedValueOnce(storedRun());
    await expectJsonError(await post({ ...COMPLETION, run: RUN, evaluation: { version: 1, requestId: RUN_ID } }), 400);
    expect(mockExecuteCompletion).not.toHaveBeenCalled();
  });

  it('refuses an unknown run with a 404 before the stream opens or the provider is called', async () => {
    mockFindCompletionRun.mockResolvedValueOnce(null);

    const body = await expectJsonError(await post({ ...COMPLETION, run: RUN }), 404);

    expect(body.errorCode).toBe('run_not_found');
    expect(mockExecuteCompletion).not.toHaveBeenCalled();
  });

  it("refuses another user's run exactly as it refuses an unknown one", async () => {
    mockFindCompletionRun.mockResolvedValueOnce(storedRun({ userId: 'user-2', ownerId: 'user-2' }));

    const body = await expectJsonError(await post({ ...COMPLETION, run: RUN }), 404);

    expect(body.errorCode).toBe('run_not_found');
    expect(mockExecuteCompletion).not.toHaveBeenCalled();
  });

  it('refuses a personal run on an org-billed key, since the run would bill a different owner', async () => {
    mockResolveContractAuth.mockResolvedValueOnce({
      method: 'apiKey',
      userId: 'user-1',
      apiKeyInfo: { keyId: 'key-1', userId: 'user-1', organizationId: 'org-1', billingOwnerType: 'Organization' },
    });
    mockFindCompletionRun.mockResolvedValueOnce(storedRun());

    const body = await expectJsonError(await post({ ...COMPLETION, run: RUN }), 404);

    expect(body.errorCode).toBe('run_not_found');
    expect(mockExecuteCompletion).not.toHaveBeenCalled();
  });

  it("refuses a teammate's run on the same org-billed key, since the minting user must match", async () => {
    mockResolveContractAuth.mockResolvedValueOnce({
      method: 'apiKey',
      userId: 'user-1',
      apiKeyInfo: { keyId: 'key-1', userId: 'user-1', organizationId: 'org-1', billingOwnerType: 'Organization' },
    });
    mockFindCompletionRun.mockResolvedValueOnce(
      storedRun({ userId: 'user-2', ownerType: 'Organization', ownerId: 'org-1' })
    );

    const body = await expectJsonError(await post({ ...COMPLETION, run: RUN }), 404);

    expect(body.errorCode).toBe('run_not_found');
    expect(mockExecuteCompletion).not.toHaveBeenCalled();
  });

  it("refuses the caller's run minted for another org when the key bills a different org", async () => {
    mockResolveContractAuth.mockResolvedValueOnce({
      method: 'apiKey',
      userId: 'user-1',
      apiKeyInfo: { keyId: 'key-1', userId: 'user-1', organizationId: 'org-B', billingOwnerType: 'Organization' },
    });
    mockFindCompletionRun.mockResolvedValueOnce(storedRun({ ownerType: 'Organization', ownerId: 'org-A' }));

    const body = await expectJsonError(await post({ ...COMPLETION, run: RUN }), 404);

    expect(body.errorCode).toBe('run_not_found');
    expect(mockExecuteCompletion).not.toHaveBeenCalled();
  });

  it('honours a run minted for an organization when the completion names that organization', async () => {
    mockResolveContractAuth.mockResolvedValueOnce({ method: 'jwt', userId: 'user-1', user: {} });
    vi.mocked(userRepository.findById).mockResolvedValueOnce({ id: 'user-1', isAdmin: false } as never);
    mockResolveActiveOrg.mockResolvedValueOnce('org-2');
    mockFindCompletionRun.mockResolvedValueOnce(storedRun({ ownerType: 'Organization', ownerId: 'org-2' }));

    const res = await post({ ...COMPLETION, run: RUN, organization_id: 'org-2' });
    await res.text();

    expect(res.status).toBe(200);
    expect(mockExecuteCompletion).toHaveBeenCalledWith(
      expect.objectContaining({ run: RUN, billingOrganizationId: 'org-2' })
    );
  });

  it('refuses a personal run on a completion that names an organization, since the payers differ', async () => {
    mockResolveContractAuth.mockResolvedValueOnce({ method: 'jwt', userId: 'user-1', user: {} });
    vi.mocked(userRepository.findById).mockResolvedValueOnce({ id: 'user-1', isAdmin: false } as never);
    mockResolveActiveOrg.mockResolvedValueOnce('org-2');
    mockFindCompletionRun.mockResolvedValueOnce(storedRun());

    const body = await expectJsonError(await post({ ...COMPLETION, run: RUN, organization_id: 'org-2' }), 404);

    expect(body.errorCode).toBe('run_not_found');
    expect(mockExecuteCompletion).not.toHaveBeenCalled();
  });

  it('accepts an uppercased id for an owned run and forwards the normalized id', async () => {
    mockFindCompletionRun.mockResolvedValueOnce(storedRun());

    const res = await post({ ...COMPLETION, run: { ...RUN, runId: RUN_ID.toUpperCase() } });
    await res.text();

    expect(res.status).toBe(200);
    expect(mockFindCompletionRun).toHaveBeenCalledWith(RUN_ID);
    expect(mockExecuteCompletion).toHaveBeenCalledWith(expect.objectContaining({ run: RUN }));
  });

  it('accepts an org run on the org-billed key that minted it', async () => {
    mockResolveContractAuth.mockResolvedValueOnce({
      method: 'apiKey',
      userId: 'user-1',
      apiKeyInfo: { keyId: 'key-1', userId: 'user-1', organizationId: 'org-1', billingOwnerType: 'Organization' },
    });
    mockFindCompletionRun.mockResolvedValueOnce(storedRun({ ownerType: 'Organization', ownerId: 'org-1' }));

    const res = await post({ ...COMPLETION, run: RUN });
    await res.text();

    expect(res.status).toBe(200);
  });

  it('looks nothing up for an unattributed request', async () => {
    await (await post()).text();

    expect(mockFindCompletionRun).not.toHaveBeenCalled();
    expect(mockExecuteCompletion).toHaveBeenCalledWith(expect.objectContaining({ run: undefined }));
  });

  type SettlingParams = ExecuteParams & { onSettled?: (outcome: unknown) => void; requestId?: string };
  const settleWith = (committed: boolean) => async (params: SettlingParams) => {
    await params.onReady?.();
    await params.onChunk(['', 'hello'], { outputTokens: 5, creditsUsed: 9, usdCost: 0.009 });
    params.onSettled?.({ requestId: params.requestId, committed, creditsCharged: committed ? 7 : 0, usdCost: 0.009 });
  };

  it('sends one settled event after the content and before [DONE], carrying the run and the caller request id', async () => {
    mockFindCompletionRun.mockResolvedValueOnce(storedRun());
    mockExecuteCompletion.mockImplementationOnce(settleWith(true));

    const res = await postAs(
      { 'x-api-key': 'b4m_live_test', 'x-request-id': 'caller-req-1' },
      { ...COMPLETION, run: RUN }
    );
    const text = await res.text();

    const sent = frames(text).filter(f => f.type !== 'meta');
    expect(sent.map(f => f.type)).toEqual(['content', 'settled']);
    expect(CompletionStreamEventSchema.parse(sent[1])).toEqual({
      type: 'settled',
      requestId: 'caller-req-1',
      creditsCharged: 7,
      usdCost: 0.009,
      runId: RUN_ID,
    });
    expect(text.indexOf('"settled"')).toBeLessThan(text.indexOf('[DONE]'));
  });

  it('sends a settled event without a runId on an unattributed request', async () => {
    mockExecuteCompletion.mockImplementationOnce(settleWith(true));

    const settled = frames(await (await post()).text()).find(f => f.type === 'settled');

    expect(settled).toBeDefined();
    expect(settled).not.toHaveProperty('runId');
  });

  it('sends no settled event when settlement did not commit', async () => {
    mockExecuteCompletion.mockImplementationOnce(settleWith(false));

    const text = await (await post()).text();

    expect(frames(text).some(f => f.type === 'settled')).toBe(false);
    expect(text).toContain('[DONE]');
  });
});

describe('end_user_id', () => {
  const platformKey = { keyId: 'key-1', userId: 'user-1', scopes: [ApiKeyScope.AI_CHAT, ApiKeyScope.AI_END_USER_ID] };

  it("sends a platform key's end user to the provider as the namespaced id and records it", async () => {
    mockResolveContractAuth.mockResolvedValue({ method: 'apiKey', userId: 'user-1', apiKeyInfo: platformKey });
    mockRecordPlatformEndUser.mockResolvedValue(undefined);

    expect((await post({ ...COMPLETION, end_user_id: 'customer_42' })).status).toBe(200);

    const providerEndUserId = toPlatformEndUserProviderId('user-1', 'customer_42');
    expect(mockExecuteCompletion).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-1', providerEndUserId })
    );
    expect(mockRecordPlatformEndUser).toHaveBeenCalledWith({
      providerEndUserId,
      keyOwnerId: 'user-1',
      apiKeyId: 'key-1',
      endUserId: 'customer_42',
    });
  });

  it('still completes when recording the end user fails', async () => {
    mockResolveContractAuth.mockResolvedValue({ method: 'apiKey', userId: 'user-1', apiKeyInfo: platformKey });
    mockRecordPlatformEndUser.mockRejectedValue(new Error('db down'));

    expect((await post({ ...COMPLETION, end_user_id: 'customer_42' })).status).toBe(200);
    expect(mockExecuteCompletion).toHaveBeenCalled();
  });

  it('leaves the provider id to the owner when no end_user_id is sent', async () => {
    mockResolveContractAuth.mockResolvedValue({ method: 'apiKey', userId: 'user-1', apiKeyInfo: platformKey });

    expect((await post()).status).toBe(200);
    expect(mockExecuteCompletion).toHaveBeenCalledWith(expect.objectContaining({ providerEndUserId: undefined }));
    expect(mockRecordPlatformEndUser).not.toHaveBeenCalled();
  });

  it.each([
    [
      'a key without ai:end-user-id',
      { method: 'apiKey', userId: 'user-1', apiKeyInfo: { ...platformKey, scopes: [ApiKeyScope.AI_CHAT] } },
    ],
    ['a JWT session', { method: 'jwt', userId: 'user-1', user: {} }],
  ])('refuses end_user_id from %s with a 400 end_user_id_not_allowed', async (_name, auth) => {
    mockResolveContractAuth.mockResolvedValue(auth);

    const body = await expectJsonError(await post({ ...COMPLETION, end_user_id: 'customer_42' }), 400);
    expect(body.errorCode).toBe('end_user_id_not_allowed');
    expect(mockExecuteCompletion).not.toHaveBeenCalled();
    expect(mockRecordPlatformEndUser).not.toHaveBeenCalled();
  });

  it.each([
    ['empty', ''],
    ['over 64 characters', 'a'.repeat(65)],
    ['outside the charset', 'customer 42'],
    ['an email', 'jane@example.com'],
  ])('rejects an end_user_id that is %s with a 400 invalid_end_user_id', async (_name, endUserId) => {
    mockResolveContractAuth.mockResolvedValue({ method: 'apiKey', userId: 'user-1', apiKeyInfo: platformKey });

    const body = await expectJsonError(await post({ ...COMPLETION, end_user_id: endUserId }), 400);
    expect(body.errorCode).toBe('invalid_end_user_id');
    expect(mockExecuteCompletion).not.toHaveBeenCalled();
    expect(mockRecordPlatformEndUser).not.toHaveBeenCalled();
  });

  it('checks the format before the credential, so a malformed value on a session is invalid_end_user_id', async () => {
    mockResolveContractAuth.mockResolvedValue({ method: 'jwt', userId: 'user-1', user: {} });

    const body = await expectJsonError(await post({ ...COMPLETION, end_user_id: 'jane@example.com' }), 400);
    expect(body.errorCode).toBe('invalid_end_user_id');
    expect(mockExecuteCompletion).not.toHaveBeenCalled();
  });
});

describe('actual route to SDK and CLI accounting failure retry boundary', () => {
  const providerFailures = [
    new Error('private generic provider body'),
    Object.assign(new Error('private provider invalid input'), { status: 400 }),
    Object.assign(new Error('private provider temporarily unavailable'), { status: 503 }),
    Object.assign(new Error('private provider cancellation'), { name: 'AbortError' }),
    Object.assign(new Error('private safety classifier refusal'), { name: 'SafetyRefusalError' }),
  ];
  const bufferedFailure = (failure: Error) => async (params: ExecuteParams) => {
    await params.onReady?.();
    await params.onChunk(['buffered provider text'], { inputTokens: 0, outputTokens: 0 });
    await params.onChunk([], { toolStarted: { name: 'lookup', id: 'call-1' } });
    await params.onChunk([], { toolsUsed: [{ name: 'lookup', id: 'call-1', success: false }] });
    throw failure;
  };
  const cli = () => {
    const frames: Promise<string>[] = [];
    const transportFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      headers.set('x-api-key', 'b4m_live_test');
      const response = await fetch(input, { ...init, headers });
      frames.push(response.clone().text());
      return response;
    });
    const backend = new ServerLlmBackend({
      apiClient: { baseURL: baseUrl, fetch: transportFetch } as unknown as ApiClient,
      model: 'test-model',
      sseCompletionsUrl: COMPLETIONS_URL(),
    });
    return { backend, transportFetch, frames };
  };
  it.each(providerFailures)(
    'makes one request and no retry delay when accounting is unconfirmed: $name $message',
    async provider => {
      const failure = new CompletionUsageRecordingError(provider, new Error('private usage persistence detail'));
      mockExecuteCompletion.mockImplementation(bufferedFailure(failure));
      const { backend, transportFetch, frames } = cli();
      const callback = vi.fn(async () => {});
      const failed = await backend.complete('test-model', COMPLETION.messages, {}, callback).catch(error => error);
      expect(failed).toMatchObject({
        kind: 'refused',
        code: 'usage_recording_unconfirmed',
        requestId: expect.any(String),
      });
      expect(transportFetch).toHaveBeenCalledOnce();
      expect(mockExecuteCompletion).toHaveBeenCalledOnce();
      expect(callback).not.toHaveBeenCalled();
      expect(cliLogs.warn.mock.calls.filter(([message]) => String(message).includes('retrying in'))).toHaveLength(0);
      const text = (await Promise.all(frames))[0];
      expect(text).toContain('buffered provider text');
      expect(text).toContain('lookup');
      expect(text).toContain('usage_recording_unconfirmed');
      expect(text.match(/"type":"error"/g)).toHaveLength(1);
      expect(text).not.toContain('private');
      expect(text).not.toContain('[DONE]');
    }
  );
  it.each(providerFailures)('is terminal before readiness too: $name $message', async provider => {
    mockExecuteCompletion.mockRejectedValue(
      new CompletionUsageRecordingError(provider, new Error('private write detail'))
    );
    const { backend, transportFetch, frames } = cli();
    const failed = await backend.complete('test-model', COMPLETION.messages, {}, async () => {}).catch(error => error);
    expect(failed).toMatchObject({ kind: 'refused', status: 409, code: 'usage_recording_unconfirmed' });
    expect(transportFetch).toHaveBeenCalledOnce();
    expect(mockExecuteCompletion).toHaveBeenCalledOnce();
    expect(cliLogs.warn.mock.calls.filter(([message]) => String(message).includes('retrying in'))).toHaveLength(0);
    const text = (await Promise.all(frames))[0];
    expect(text).toContain('usage_recording_unconfirmed');
    expect(text).not.toContain('private');
    expect(text).not.toContain('[DONE]');
    expectMatchesContract(409, JSON.parse(text));
  });

  it.each([false, true])('stops configured fallback models on accounting failure: ready=%s', async ready => {
    const failure = new CompletionUsageRecordingError(new Error('provider failed'), new Error('write unconfirmed'));
    if (ready) mockExecuteCompletion.mockImplementation(bufferedFailure(failure));
    else mockExecuteCompletion.mockRejectedValue(failure);
    const { backend, transportFetch } = cli();
    const onFallback = vi.fn();
    const fallback = new FallbackLlmBackend(backend, ['fallback-model'], onFallback);
    const callback = vi.fn(async () => {});
    await expect(fallback.complete('test-model', COMPLETION.messages, {}, callback)).rejects.toMatchObject({
      kind: 'refused',
      code: 'usage_recording_unconfirmed',
    });
    expect(transportFetch).toHaveBeenCalledOnce();
    expect(mockExecuteCompletion).toHaveBeenCalledOnce();
    expect(onFallback).not.toHaveBeenCalled();
    expect(callback).not.toHaveBeenCalled();
  });

  it('keeps a genuine provider error retryable through the unchanged SDK and CLI policy', async () => {
    mockExecuteCompletion.mockImplementation(
      bufferedFailure(Object.assign(new Error('private upstream overload'), { status: 503 }))
    );
    const { backend, transportFetch } = cli();
    const callback = vi.fn(async () => {});
    const failed = await backend.complete('test-model', COMPLETION.messages, {}, callback).catch(error => error);
    expect(failed).toMatchObject({ kind: 'overloaded', code: 'provider_error' });
    expect(transportFetch).toHaveBeenCalledTimes(4);
    expect(mockExecuteCompletion).toHaveBeenCalledTimes(4);
    expect(callback).not.toHaveBeenCalled();
    expect(cliLogs.warn.mock.calls.filter(([message]) => String(message).includes('retrying in'))).toHaveLength(3);
  }, 25000);
});

describe('POST /api/ai/v1/completions - counted uses', () => {
  const runId = '3f0c1f5e-6c1b-4c58-9d55-0b8f6f1f2a10';
  const counted = () => mockRecordCompletionUsed.mock.calls.map(([input]) => input);
  const complete = async (client: string | undefined, body: Record<string, unknown> = {}) => {
    const res = await postAs(
      { 'x-api-key': 'b4m_live_test', ...(client ? { 'user-agent': client } : {}) },
      { ...COMPLETION, ...body }
    );
    expect(res.status).toBe(200);
    await res.text();
    await vi.waitFor(() => expect(logCompletionAnalytics).toHaveBeenCalled());
  };

  it.each([
    ['b4m-cli/99.0.0', 'cli'],
    ['b4m-desktop/99.0.0', 'desktop'],
    [undefined, 'api'],
  ])('counts a completed answer from %s once, as %s', async (header, client) => {
    await complete(header);
    expect(counted()).toEqual([{ userId: 'user-1', client }]);
  });

  it.each([
    ['b4m-cli/99.0.0', { role: 'worker' }, 0],
    ['b4m-cli/99.0.0', { role: 'root', purpose: 'title' }, 0],
    ['b4m-cli/99.0.0', { role: 'root', purpose: 'turn' }, 1],
    [undefined, { role: 'worker' }, 1],
  ])('for client %s and run %j counts %i', async (header, run, times) => {
    mockFindCompletionRun.mockResolvedValueOnce({
      runId,
      userId: 'user-1',
      ownerType: 'User',
      ownerId: 'user-1',
      createdAt: new Date(),
    });
    await complete(header, { run: { runId, ...run } });
    expect(counted()).toHaveLength(times);
  });

  it('does not count a failed completion', async () => {
    mockExecuteCompletion.mockImplementation(async (params: ExecuteParams) => {
      await params.onReady?.();
      throw new Error('provider down');
    });
    await complete(undefined);
    expect(counted()).toEqual([]);
  });

  it('does not count an answer the client stopped by disconnecting', async () => {
    let finish: () => void = () => {};
    const running = new Promise<void>(resolve => (finish = resolve));
    mockExecuteCompletion.mockImplementation(async (params: ExecuteParams) => {
      await params.onReady?.();
      await running;
    });
    const controller = new AbortController();
    await fetch(COMPLETIONS_URL(), {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'b4m_live_test' },
      body: JSON.stringify(COMPLETION),
      signal: controller.signal,
    });
    controller.abort();
    await new Promise(resolve => setTimeout(resolve, 100));
    finish();
    await vi.waitFor(() => expect(logCompletionAnalytics).toHaveBeenCalled());
    expect(counted()).toEqual([]);
  });
});
