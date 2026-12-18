import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import {
  chatContract as deprecatedChatContract,
  executeToolContract,
  ForbiddenError,
  HTTPError,
  MAX_REQUEST_ID_LENGTH,
  NotFoundError,
  UnauthorizedError,
  UpgradeRequiredError,
} from '@bike4mind/common';

// The adapter connects to the DB and authenticates before validating; mock those
// so this stays a pure unit test of the adapter's parse/auth/validate/shape logic.
vi.mock('@bike4mind/database', () => ({
  connectDB: vi.fn().mockResolvedValue(undefined),
  mongoose: { connection: { readyState: 1 } },
}));
vi.mock('@bike4mind/server-utils/utils/config', () => ({
  Config: { MONGODB_URI: 'mongodb://x/%STAGE%', STAGE: 'test' },
}));
vi.mock('@bike4mind/observability', () => ({
  Logger: class {
    updateMetadata() {}
    info() {}
    warn() {}
    error() {}
  },
}));
const mockCheckClientVersion = vi.fn();
// The gate's own logic is covered in server-utils; here only its place in the order matters.
vi.mock('@bike4mind/server-utils/middlewares/clientVersionGate', () => ({
  checkClientVersion: (...args: unknown[]) => mockCheckClientVersion(...args),
}));
const mockResolveAuth = vi.fn();
vi.mock('@bike4mind/server-utils/cli/resolveContractAuth', () => ({
  resolveContractAuth: (...args: unknown[]) => mockResolveAuth(...args),
}));

import { defineLambdaRoute } from './defineLambdaRoute';
import { connectDB, mongoose } from '@bike4mind/database';
import { toApiKeyAuthError } from '@bike4mind/server-utils/auth/apiKeyAuthFailure';

// defineLambdaRoute refuses deprecated contracts; this suite exercises the adapter, not the deprecation.
const chatContract = { ...deprecatedChatContract, deprecated: undefined } as typeof deprecatedChatContract;

const makeEvent = (body: unknown): APIGatewayProxyEventV2 =>
  ({ headers: { authorization: 'Bearer x' }, body: JSON.stringify(body) }) as unknown as APIGatewayProxyEventV2;
const asResult = (r: Awaited<ReturnType<ReturnType<typeof defineLambdaRoute>>>) =>
  r as APIGatewayProxyStructuredResultV2;

/**
 * Proves the SAME contract that drives the Next.js handler and the OpenAPI spec
 * also drives a Lambda Function URL handler - parse/auth/validate/shape all come
 * from the contract, not a hand-rolled per-transport copy.
 */
describe('defineLambdaRoute + chatContract', () => {
  const route = defineLambdaRoute(chatContract, async ({ validated, auth }) => ({
    statusCode: 200,
    // `validated` is typed as the contract's request body; `auth` is the resolved caller.
    body: { id: 'quest_1', status: 'queued', echoed: validated.message, user: auth?.userId },
  }));

  beforeEach(() => {
    mockResolveAuth.mockReset().mockResolvedValue({ method: 'jwt', userId: 'u1', user: {} });
    mockCheckClientVersion.mockReset().mockResolvedValue(undefined);
  });

  it('authenticates, validates, and passes the typed body + caller through', async () => {
    const res = asResult(await route(makeEvent({ message: 'hello' })));
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body as string)).toMatchObject({ status: 'queued', echoed: 'hello', user: 'u1' });
  });

  it('answers 426 with the envelope for a client below its minimum, before validation', async () => {
    mockCheckClientVersion.mockResolvedValueOnce(new UpgradeRequiredError('b4m-sdk-ts', '2.0.0', '2.1.0'));
    const event = {
      headers: { authorization: 'Bearer x', 'x-client-name': 'b4m-sdk-ts', 'x-client-version': '2.0.0' },
      body: JSON.stringify({ notMessage: 1 }),
    } as unknown as APIGatewayProxyEventV2;
    const res = asResult(await route(event));
    expect(res.statusCode).toBe(426);
    expect(JSON.parse(res.body as string)).toMatchObject({
      errorCode: 'upgrade_required',
      client_name: 'b4m-sdk-ts',
      minimum_version: '2.1.0',
    });
  });

  it('skips the gate rather than 500ing when a public route cannot reach the DB for a declared client', async () => {
    const publicRoute = defineLambdaRoute({ ...chatContract, auth: 'public' }, async () => ({
      statusCode: 200,
      body: { ok: true },
    }));
    const connection = mongoose.connection as { readyState: number };
    connection.readyState = 0;
    vi.mocked(connectDB).mockRejectedValueOnce(new Error('db down'));
    try {
      const event = {
        headers: { 'x-client-name': 'b4m-sdk-ts', 'x-client-version': '2.0.0' },
        body: JSON.stringify({ message: 'hello' }),
      } as unknown as APIGatewayProxyEventV2;
      const res = asResult(await publicRoute(event));
      expect(res.statusCode).toBe(200);
      expect(mockCheckClientVersion).not.toHaveBeenCalled();
    } finally {
      connection.readyState = 1;
    }
  });

  it('rejects a body that fails contract validation with 422', async () => {
    const res = asResult(await route(makeEvent({ notMessage: 1 })));
    expect(res.statusCode).toBe(422);
  });

  it('rejects unparseable JSON with 400 (before auth)', async () => {
    const res = asResult(await route({ headers: {}, body: '{not json' } as unknown as APIGatewayProxyEventV2));
    expect(res.statusCode).toBe(400);
  });

  it('rejects a failed authentication with 401 (before validation)', async () => {
    mockResolveAuth.mockRejectedValueOnce(new Error('No authorization token provided'));
    // Body is invalid too, but auth runs first, so the status is 401 (not 422).
    const res = asResult(await route(makeEvent({ notMessage: 1 })));
    expect(res.statusCode).toBe(401);
  });

  it('keeps a thrown UnauthorizedError as 401', async () => {
    mockResolveAuth.mockRejectedValueOnce(new UnauthorizedError('User not found or banned'));
    const res = asResult(await route(makeEvent({ message: 'hi' })));
    expect(res.statusCode).toBe(401);
  });

  it('answers 503 with Retry-After and a fixed message when the database is unreachable', async () => {
    mockResolveAuth.mockRejectedValueOnce(
      toApiKeyAuthError(Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:27017'), { name: 'MongoNetworkError' }))
    );
    const res = asResult(await route(makeEvent({ message: 'hi' })));
    expect(res.statusCode).toBe(503);
    expect(res.headers?.['Retry-After']).toBe('5');
    const body = JSON.parse(res.body as string);
    expect(body.error).toBe('Authentication temporarily unavailable');
    expect(res.body).not.toMatch(/ECONNREFUSED|10\.0\.0\.1/);
  });

  it('answers 500 with a fixed message for an unexpected key-check failure', async () => {
    mockResolveAuth.mockRejectedValueOnce(toApiKeyAuthError(new Error('boom')));
    const res = asResult(await route(makeEvent({ message: 'hi' })));
    expect(res.statusCode).toBe(500);
    expect(JSON.parse(res.body as string).error).toBe('Authentication failed');
  });

  it('keeps an unknown key as 401', async () => {
    mockResolveAuth.mockRejectedValueOnce(new UnauthorizedError('Invalid or expired API key'));
    const res = asResult(await route(makeEvent({ message: 'hi' })));
    expect(res.statusCode).toBe(401);
  });

  it('405s a method the contract does not declare, before auth, with an Allow header', async () => {
    const event = { ...makeEvent({ message: 'hi' }), requestContext: { http: { method: 'GET' } } };
    const res = asResult(await route(event as unknown as APIGatewayProxyEventV2));
    expect(res.statusCode).toBe(405);
    expect(res.headers?.Allow).toBe('POST');
    expect(JSON.parse(res.body as string)).toMatchObject({ request_id: expect.any(String) });
    expect(mockResolveAuth).not.toHaveBeenCalled();
  });

  it("serves the contract's own method", async () => {
    const event = { ...makeEvent({ message: 'hi' }), requestContext: { http: { method: 'POST' } } };
    const res = asResult(await route(event as unknown as APIGatewayProxyEventV2));
    expect(res.statusCode).toBe(200);
  });
});

describe('defineLambdaRoute + deprecated contract', () => {
  it('refuses a deprecated contract, whose documented headers it cannot send', () => {
    const deprecated = { ...chatContract, deprecated: { since: '2026-10-15', sunset: '2027-01-15' } };
    expect(() => defineLambdaRoute(deprecated, async () => ({ statusCode: 200, body: {} }))).toThrow(
      /defineLambdaRoute\(sendChatMessage\): deprecated contracts/
    );
  });
});

describe('defineLambdaRoute + executeToolContract auth status', () => {
  const route = defineLambdaRoute(executeToolContract, async () => ({ statusCode: 200, body: {} }));

  beforeEach(() => {
    mockResolveAuth.mockReset();
  });

  it('returns 403 when auth throws a ForbiddenError (authenticated but forbidden)', async () => {
    mockResolveAuth.mockRejectedValueOnce(new ForbiddenError('Account suspended'));
    const res = asResult(await route(makeEvent({ toolName: 'web_search', input: {} })));
    expect(res.statusCode).toBe(403);
    expect(executeToolContract.responses[403]).toBeDefined();
    expect(JSON.parse(res.body as string)).toMatchObject({ error: 'Account suspended' });
  });

  const headerIdEvent = {
    headers: { authorization: 'Bearer x', 'x-request-id': 'req-from-header' },
    body: JSON.stringify({ toolName: 'web_search', input: {} }),
  } as unknown as APIGatewayProxyEventV2;

  it('ignores a Lambda context passed as the second arg and uses the x-request-id header', async () => {
    mockResolveAuth.mockRejectedValueOnce(new UnauthorizedError('nope'));
    const lambdaContext = { awsRequestId: 'aws-req-1', functionName: 'tools-fn' } as unknown as { requestId?: string };
    const res = asResult(await route(headerIdEvent, lambdaContext));
    expect(res.headers?.['X-Request-ID']).toBe('req-from-header');
    expect(JSON.parse(res.body as string)).toMatchObject({ request_id: 'req-from-header' });
  });

  it('sanitizes a request id passed in opts like a header-supplied one', async () => {
    mockResolveAuth.mockRejectedValueOnce(new UnauthorizedError('nope'));
    const res = asResult(await route(headerIdEvent, { requestId: 'opts\r\nid' + 'x'.repeat(200) }));
    const expected = ('optsid' + 'x'.repeat(200)).slice(0, MAX_REQUEST_ID_LENGTH);
    expect(res.headers?.['X-Request-ID']).toBe(expected);
    expect(JSON.parse(res.body as string)).toMatchObject({ request_id: expected });
  });

  it('falls back to the header when the opts request id sanitizes to nothing', async () => {
    mockResolveAuth.mockRejectedValueOnce(new UnauthorizedError('nope'));
    const res = asResult(await route(headerIdEvent, { requestId: '\r\n' }));
    expect(res.headers?.['X-Request-ID']).toBe('req-from-header');
    expect(JSON.parse(res.body as string)).toMatchObject({ request_id: 'req-from-header' });
  });
});

/**
 * The adapter owns the auth -> rate limit -> validation ordering so both transports
 * meter identically regardless of where a handler happens to call the limiter.
 */
describe('defineLambdaRoute rate-limit ordering', () => {
  const rateLimit = vi.fn();
  const route = defineLambdaRoute(chatContract, async () => ({ statusCode: 200, body: { ok: true } }), {
    rateLimit: (ctx: unknown) => rateLimit(ctx),
  });

  beforeEach(() => {
    mockResolveAuth.mockReset().mockResolvedValue({ method: 'jwt', userId: 'u1', user: {} });
    rateLimit.mockReset().mockResolvedValue(undefined);
  });

  it('meters a malformed body BEFORE validation (429 beats 422)', async () => {
    rateLimit.mockRejectedValueOnce(new Error('Rate limit exceeded'));
    // Body is invalid too, but the limiter runs first, so the status is 429 (not 422).
    const res = asResult(await route(makeEvent({ notMessage: 1 })));
    expect(res.statusCode).toBe(429);
    expect(rateLimit).toHaveBeenCalledOnce();
  });

  it('runs the limiter after auth, with the resolved caller', async () => {
    await route(makeEvent({ message: 'hi' }));
    expect(rateLimit).toHaveBeenCalledWith(
      expect.objectContaining({ auth: expect.objectContaining({ userId: 'u1' }) })
    );
  });

  it('does not meter when auth fails (401 short-circuits the limiter)', async () => {
    mockResolveAuth.mockRejectedValueOnce(new Error('nope'));
    const res = asResult(await route(makeEvent({ message: 'hi' })));
    expect(res.statusCode).toBe(401);
    expect(rateLimit).not.toHaveBeenCalled();
  });
});

describe('defineLambdaRoute handler errors', () => {
  beforeEach(() => {
    mockResolveAuth.mockReset().mockResolvedValue({ method: 'jwt', userId: 'u1', user: {} });
  });

  it("keeps a thrown HTTPError's status in the error envelope", async () => {
    const route = defineLambdaRoute(chatContract, async () => {
      throw new NotFoundError('nope');
    });
    const res = asResult(await route(makeEvent({ message: 'hi' })));
    expect(res.statusCode).toBe(404);
    expect(JSON.parse(res.body as string)).toEqual({ error: 'nope', request_id: expect.any(String) });
  });

  it('keeps the status of a 5xx HTTPError but hides its message', async () => {
    const route = defineLambdaRoute(chatContract, async () => {
      throw new HTTPError(503, 'internal upstream detail');
    });
    const res = asResult(await route(makeEvent({ message: 'hi' })));
    expect(res.statusCode).toBe(503);
    expect(JSON.parse(res.body as string)).toEqual({ error: 'Internal server error', request_id: expect.any(String) });
    expect(res.body).not.toContain('internal upstream detail');
  });

  it('still shapes a plain Error into a 500', async () => {
    const route = defineLambdaRoute(chatContract, async () => {
      throw new Error('boom');
    });
    const res = asResult(await route(makeEvent({ message: 'hi' })));
    expect(res.statusCode).toBe(500);
    expect(JSON.parse(res.body as string)).toEqual({ error: 'Internal server error', request_id: expect.any(String) });
    expect(res.body).not.toContain('boom');
  });
});
