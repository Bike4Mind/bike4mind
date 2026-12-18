// @vitest-environment node
/**
 * Tests for the contract -> Next.js route adapter.
 *
 * Like chat.integration.test.ts, this drives the REAL next-connect chain that
 * `baseApi` assembles rather than a passthrough mock, because everything under
 * test here is about WHICH middlewares get installed and IN WHAT ORDER. Only the
 * data/AWS edges are stubbed.
 *
 * `chat.contract.ts` is `apiKeyOrJwt` with non-empty scopes, so the adapter's other
 * branches (`jwtOnly`, `public`, empty `scopes`) have no reachable input anywhere in
 * the repo. These local fixture contracts exercise them.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import type { IncomingMessage, ServerResponse } from 'http';
import { createMocks } from 'node-mocks-http';
import { z } from 'zod';

const { mockValidate, mockFindById, mockApiKeyRateLimit, mockCheckClientVersion, mockAccessTier } = vi.hoisted(() => ({
  mockAccessTier: vi.fn(async (): Promise<'full' | 'nonSpending' | 'none'> => 'full'),
  mockValidate: vi.fn(),
  mockFindById: vi.fn(),
  mockApiKeyRateLimit: vi.fn(),
  mockCheckClientVersion: vi.fn(),
}));

// The gate's own logic is covered in server-utils; here only its place in the prelude matters.
vi.mock('@bike4mind/server-utils/middlewares/clientVersionGate', () => ({
  checkClientVersion: mockCheckClientVersion,
}));

vi.mock('@bike4mind/server-utils/utils/apiKeyRateLimitCheck', async orig => ({
  // extractApiKeyFromHeaders stays real - apiKeyAuth's header parsing is under test.
  ...(await orig<Record<string, unknown>>()),
  checkApiKeyRateLimit: (...a: unknown[]) => mockApiKeyRateLimit(...a),
}));

vi.mock('@bike4mind/server-utils/utils/apiKeyAccessGate', () => ({
  API_KEY_ACCESS_DENIED_MESSAGE: 'API keys require an active paid subscription',
  resolveApiKeyAccessTier: mockAccessTier,
}));
vi.mock('@bike4mind/server-utils/utils/analyticsLog', () => ({ logEvent: vi.fn().mockResolvedValue(undefined) }));
// Trust is not under test here; pass the key's own rate limit through.
vi.mock('@bike4mind/server-utils/utils/apiKeyTrust', () => ({
  resolveUntrustedKeyLimits: async (_owner: unknown, key: { rateLimit: unknown }) => ({
    rateLimit: key.rateLimit,
    ownerUntrusted: false,
  }),
}));

vi.mock('@bike4mind/services/userApiKeyService/validate', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  validateUserApiKey: (...a: unknown[]) => mockValidate(...a),
}));

vi.mock('@bike4mind/database', async orig => {
  const actual = await orig<Record<string, unknown>>();
  const RealUser = actual.User as Record<string, unknown>;
  return {
    ...actual,
    connectDB: vi.fn().mockResolvedValue(undefined),
    User: Object.assign(Object.create(RealUser), { findById: (...a: unknown[]) => mockFindById(...a) }),
  };
});
vi.mock('@bike4mind/database/connect', () => ({
  connectDB: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@bike4mind/database/models/auth/UserModel', async orig => {
  const actual = await orig<Record<string, unknown>>();
  const RealUser = actual.User as Record<string, unknown>;
  return {
    ...actual,
    User: Object.assign(Object.create(RealUser), { findById: (...a: unknown[]) => mockFindById(...a) }),
  };
});

// The real JWT verifier needs SST secrets, so it is stubbed - with two properties
// that the assertions below depend on and a naive stub would silently destroy:
//
//  1. It REJECTS when there is no JWT. A stub that always authenticates makes every
//     jwtOnly assertion vacuous.
//  2. It is an `nc()` SUB-ROUTER, matching the real export (server/auth/auth.ts:61).
//     next-connect skips its no-match 404 whenever a matched handler lacks the
//     internal method symbol, and a mounted sub-router is exactly such a handler.
//     Stubbing `auth` as a plain function would restore the 404 for free and make
//     the method-routing test pass no matter what the adapter does.
const JWT_USER = { id: 'jwt-user', _id: 'jwt-user', isBanned: false, disputePending: false };
vi.mock('@server/auth/auth', async orig => {
  const actual = await orig<Record<string, unknown>>();
  const nc = (await import('next-connect')).default;
  const authRouter = nc<IncomingMessage & { user?: unknown }, ServerResponse>().use((req, _res, next) => {
    if (req.user) return next(); // already authenticated upstream (api key)
    const header = req.headers.authorization;
    if (header?.startsWith('Bearer ') && !header.includes('b4m_')) {
      req.user = JWT_USER;
      return next();
    }
    next(new UnauthorizedError('Unauthorized'));
  });
  return { ...actual, auth: authRouter };
});

import {
  ApiKeyScope,
  ScopeForbiddenErrorSchema,
  UpgradeRequiredError,
  defineEndpoint,
  sessionCloneContract,
} from '@bike4mind/common';
import { UnauthorizedError } from '@bike4mind/server-utils/utils/errors';
import { baseApi, methodNotAllowedHandler } from './baseApi';
import { nextRouteForContract } from './defineNextRoute';

type RouteArgs = Parameters<ReturnType<typeof nextRouteForContract>>;
type RateLimitHandler = NonNullable<NonNullable<Parameters<typeof nextRouteForContract>[1]>['rateLimit']>;

const BodySchema = z.object({ message: z.string(), count: z.number().positive().default(1) });
const OkSchema = z.object({ ok: z.boolean() });

const makeContract = (over: Partial<Parameters<typeof defineEndpoint>[0]> = {}) =>
  defineEndpoint({
    method: 'post',
    path: '/api/fixture',
    operationId: 'fixtureOp',
    summary: 'Fixture',
    auth: 'apiKeyOrJwt',
    scopes: [ApiKeyScope.AI_CHAT],
    request: BodySchema,
    responses: { 200: { description: 'ok', schema: OkSchema } },
    ...over,
  });

function fire({
  method = 'POST',
  apiKey = null as string | null,
  jwt = false,
  body = { message: 'hi' } as unknown,
  query = {} as Record<string, string>,
  headers = {} as Record<string, string>,
}) {
  const payload = JSON.stringify(body);
  const { req, res } = createMocks(
    {
      method: method as 'POST',
      url: '/api/fixture',
      query,
      headers: {
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(payload)),
        ...(apiKey ? { 'x-api-key': apiKey } : {}),
        ...(jwt ? { authorization: 'Bearer header.payload.sig' } : {}),
        ...headers,
      },
      body,
    },
    { eventEmitter: EventEmitter }
  );
  // node-mocks-http mocks aren't structurally the Express types the handler is typed against.
  return { req: req as unknown as RouteArgs[0] & typeof req, res: res as unknown as RouteArgs[1] & typeof res };
}

const validKey = (scopes: ApiKeyScope[]) =>
  mockValidate.mockResolvedValue({
    isValid: true,
    keyId: 'k1',
    userId: 'user-1',
    scopes,
    rateLimit: { requestsPerMinute: 60, requestsPerDay: 1000 },
  });

describe('nextRouteForContract', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFindById.mockResolvedValue({ id: 'user-1', _id: 'user-1', isBanned: false, disputePending: false });
    mockApiKeyRateLimit.mockResolvedValue({ allowed: true, headers: {} });
    mockCheckClientVersion.mockResolvedValue(undefined);
  });

  describe('auth: jwtOnly', () => {
    // The api-key chain must not be INSTALLED, not merely compensated for after the
    // fact: rejecting a key downstream of apiKeyAuth would still validate, meter,
    // audit and bill it first.
    it('401s an api-key caller without ever validating the key', async () => {
      validKey([ApiKeyScope.AI_CHAT]);
      const handlerFn = vi.fn();
      const route = nextRouteForContract(makeContract({ auth: 'jwtOnly' })).post(handlerFn);

      const { req, res } = fire({ apiKey: 'b4m_live_key' });
      await route(req, res);

      expect(res._getStatusCode()).toBe(401);
      expect(handlerFn).not.toHaveBeenCalled();
      // Load-bearing: proves apiKeyAuth was never installed. Collapsing jwtOnly back
      // to `baseApi({ auth: true })` plus a post-hoc guard fails right here.
      expect(mockValidate).not.toHaveBeenCalled();
      expect(mockApiKeyRateLimit).not.toHaveBeenCalled();
    });

    it('admits a JWT caller', async () => {
      const route = nextRouteForContract(makeContract({ auth: 'jwtOnly' })).post((_req, res) =>
        res.status(200).json({ ok: true })
      );
      const { req, res } = fire({ jwt: true });
      await route(req, res);
      expect(res._getStatusCode()).toBe(200);
    });
  });

  describe('scopes', () => {
    it('admits any valid key when the contract declares an empty scopes array', async () => {
      // `scopes: []` means "no scope requirement". Passing it straight through to
      // apiKeyAuth would make `requiredScopes.some(...)` always false and 403 every key.
      validKey([ApiKeyScope.READ_FILES]);
      const route = nextRouteForContract(makeContract({ scopes: [] })).post((_req, res) =>
        res.status(200).json({ ok: true })
      );
      const { req, res } = fire({ apiKey: 'b4m_live_key' });
      await route(req, res);
      expect(res._getStatusCode()).toBe(200);
    });

    it('carries spendsCredits to the key gate, refusing a key narrowed to non-spending scopes', async () => {
      validKey([ApiKeyScope.READ_FILES]);
      mockAccessTier.mockResolvedValueOnce('nonSpending');
      const handlerFn = vi.fn();
      const route = nextRouteForContract(makeContract({ scopes: [ApiKeyScope.READ_FILES], spendsCredits: true })).post(
        handlerFn
      );
      const { req, res } = fire({ apiKey: 'b4m_live_key' });
      await route(req, res);
      expect(res._getStatusCode()).toBe(403);
      expect(res._getJSONData()).toMatchObject({ upgrade_url: expect.stringMatching(/\/subscribe$/) });
      expect(handlerFn).not.toHaveBeenCalled();
    });

    it('403s an under-scoped key when the contract declares scopes', async () => {
      validKey([ApiKeyScope.READ_FILES]);
      const handlerFn = vi.fn();
      const route = nextRouteForContract(makeContract()).post(handlerFn);
      const { req, res } = fire({ apiKey: 'b4m_live_key' });
      await route(req, res);
      expect(res._getStatusCode()).toBe(403);
      expect(handlerFn).not.toHaveBeenCalled();
      // Names the scope the route needs, never the one the key holds.
      const body = res._getJSONData();
      expect(body.required_scopes).toEqual([ApiKeyScope.AI_CHAT]);
      expect(JSON.stringify(body)).not.toContain(ApiKeyScope.READ_FILES);
      // The published schema must describe the real wire body: strict, so a field renamed in
      // apiKeyAuth fails here instead of silently drifting from the spec.
      const parsed = ScopeForbiddenErrorSchema.strict().parse(body);
      // The schema types scopes as plain strings (ApiKeyScope is not import-safe there), so pin
      // that what goes on the wire is the real scope vocabulary.
      expect(Object.values(ApiKeyScope)).toEqual(expect.arrayContaining(parsed.required_scopes ?? []));
    });
  });

  describe('middleware ordering', () => {
    it('uses a contract legacy validation status instead of the default 422', async () => {
      validKey([ApiKeyScope.AI_CHAT]);
      const handlerFn = vi.fn();
      const route = nextRouteForContract(makeContract({ validationErrorStatus: 400 })).post(handlerFn);

      const { req, res } = fire({ apiKey: 'b4m_live_key', body: { message: 42 } });
      await route(req, res);

      expect(res._getStatusCode()).toBe(400);
      expect(handlerFn).not.toHaveBeenCalled();
    });

    describe('sessionCloneContract', () => {
      // Next hands a bodiless POST (no content-type, so text/plain) to the route as '', not undefined.
      it.each(['', {}])('treats an absent body (%j) as inherit, not a 400', async body => {
        validKey([ApiKeyScope.WRITE_NOTEBOOKS]);
        let seenBody: unknown;
        const route = nextRouteForContract(sessionCloneContract).post((req, res) => {
          seenBody = req.validated;
          res.status(200).json({ ok: true });
        });
        const { req, res } = fire({ apiKey: 'b4m_live_key', query: { id: 'sess-1' }, body });
        await route(req, res);
        expect(res._getStatusCode()).toBe(200);
        expect(seenBody).toEqual({});
      });

      it.each(['not json', [], { targetSurface: 5 }])('400s a malformed body (%j)', async body => {
        validKey([ApiKeyScope.WRITE_NOTEBOOKS]);
        const handlerFn = vi.fn();
        const route = nextRouteForContract(sessionCloneContract).post(handlerFn);
        const { req, res } = fire({ apiKey: 'b4m_live_key', query: { id: 'sess-1' }, body });
        await route(req, res);
        expect(res._getStatusCode()).toBe(400);
        expect(handlerFn).not.toHaveBeenCalled();
      });

      it('400s a missing session id before the handler runs', async () => {
        validKey([ApiKeyScope.WRITE_NOTEBOOKS]);
        const handlerFn = vi.fn();
        const route = nextRouteForContract(sessionCloneContract).post(handlerFn);
        const { req, res } = fire({ apiKey: 'b4m_live_key', query: {}, body: {} });
        await route(req, res);
        expect(res._getStatusCode()).toBe(400);
        expect(handlerFn).not.toHaveBeenCalled();
      });

      it('403s a key without notebooks:write', async () => {
        validKey([ApiKeyScope.AI_CHAT]);
        const handlerFn = vi.fn();
        const route = nextRouteForContract(sessionCloneContract).post(handlerFn);
        const { req, res } = fire({ apiKey: 'b4m_live_key', query: { id: 'sess-1' }, body: {} });
        await route(req, res);
        expect(res._getStatusCode()).toBe(403);
        expect(handlerFn).not.toHaveBeenCalled();
      });
    });

    it('runs caller-mounted middleware BEFORE contract validation', async () => {
      // The regression this guards: installing validation with `router.use()` at
      // construction time puts it ahead of everything the caller mounts, so a flood
      // of malformed bodies 422s without ever reaching the rate limiter.
      const limiter = vi.fn((_req: unknown, _res: unknown, next: () => void) => next());
      const handlerFn = vi.fn();
      const route = nextRouteForContract(makeContract())
        .use(limiter as unknown as RateLimitHandler)
        .post(handlerFn);

      validKey([ApiKeyScope.AI_CHAT]);
      const { req, res } = fire({ apiKey: 'b4m_live_key', body: { message: 'hi', count: -1 } });
      await route(req, res);

      expect(res._getStatusCode()).toBe(422);
      expect(limiter).toHaveBeenCalledTimes(1);
      expect(handlerFn).not.toHaveBeenCalled();
    });

    it('runs the rateLimit option BEFORE validation, so a malformed body counts against it', async () => {
      // The option lives at the front of the prelude, so unlike a caller-mounted
      // `.use()` it beats validation as a hard guarantee - a flood of malformed
      // bodies still meters instead of 422ing for free ahead of the limiter.
      const limiter = vi.fn((_req: unknown, _res: unknown, next: () => void) => next());
      const handlerFn = vi.fn();
      const route = nextRouteForContract(makeContract(), { rateLimit: limiter as unknown as RateLimitHandler }).post(
        handlerFn
      );

      validKey([ApiKeyScope.AI_CHAT]);
      const { req, res } = fire({ apiKey: 'b4m_live_key', body: { message: 'hi', count: -1 } });
      await route(req, res);

      expect(res._getStatusCode()).toBe(422);
      expect(limiter).toHaveBeenCalledTimes(1);
      expect(handlerFn).not.toHaveBeenCalled();
    });

    it('validates and exposes the parsed body as req.validated', async () => {
      validKey([ApiKeyScope.AI_CHAT]);
      let seen: unknown;
      const route = nextRouteForContract(makeContract()).post((req, res) => {
        seen = req.validated;
        res.status(200).json({ ok: true });
      });
      const { req, res } = fire({ apiKey: 'b4m_live_key', body: { message: 'hi' } });
      await route(req, res);
      expect(res._getStatusCode()).toBe(200);
      // `count` came from the schema default, so validation genuinely ran.
      expect(seen).toEqual({ message: 'hi', count: 1 });
    });

    it('405s a method the contract does not declare, with an Allow header', async () => {
      // The body is deliberately invalid: a validator reached on GET would 422 instead.
      validKey([ApiKeyScope.AI_CHAT]);
      const route = nextRouteForContract(makeContract()).post((_req, res) => res.status(200).json({ ok: true }));
      const { req, res } = fire({ method: 'GET', apiKey: 'b4m_live_key', body: {} });
      await route(req, res);
      expect(res._getStatusCode()).toBe(405);
      expect(res.getHeader('Allow')).toBe('POST');
      expect(res._getJSONData()).toEqual(expect.objectContaining({ error: expect.stringContaining('GET') }));
    });

    it('405s a wrong method before the scope gate can misreport it as a 403', async () => {
      // An under-scoped key on the declared method is a 403 (see 'scopes' above); on an
      // undeclared method the route has nothing to authorize, so the verb answer wins.
      validKey([ApiKeyScope.READ_FILES]);
      const handlerFn = vi.fn();
      const route = nextRouteForContract(makeContract()).post(handlerFn);
      const { req, res } = fire({ method: 'DELETE', apiKey: 'b4m_live_key' });
      await route(req, res);
      expect(res._getStatusCode()).toBe(405);
      expect(handlerFn).not.toHaveBeenCalled();
      // Load-bearing: the guard runs ahead of apiKeyAuth, not merely ahead of the handler.
      expect(mockValidate).not.toHaveBeenCalled();
    });

    it('serves HEAD on a GET contract and advertises it in Allow', async () => {
      const getContract = makeContract({ method: 'get', auth: 'public', scopes: undefined, request: undefined });
      const handlerFn = vi.fn((_req, res) => res.status(200).json({ ok: true }));
      const route = nextRouteForContract(getContract).get(handlerFn);

      const head = fire({ method: 'HEAD', body: {} });
      await route(head.req, head.res);
      expect(head.res._getStatusCode()).toBe(200);
      expect(handlerFn).toHaveBeenCalledTimes(1);

      const wrong = fire({ method: 'DELETE', body: {} });
      await route(wrong.req, wrong.res);
      expect(wrong.res._getStatusCode()).toBe(405);
      expect(wrong.res.getHeader('Allow')).toBe('GET, HEAD');
    });
  });

  describe('baseApi allowedMethods', () => {
    it('405s OPTIONS on a route that does not list it', async () => {
      const route = baseApi({ auth: false, allowedMethods: ['post'] }).post((_req, res) => res.status(200).end());
      const { req, res } = fire({ method: 'OPTIONS', body: {} });
      await route(req, res);
      expect(res._getStatusCode()).toBe(405);
      expect(res.getHeader('Allow')).toBe('POST');
    });

    it('methodNotAllowedHandler 405s with the full Allow set, with no handler registered', async () => {
      const handler = methodNotAllowedHandler(['get', 'post', 'delete']);
      const { req, res } = fire({ method: 'PATCH', body: {} });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(405);
      expect(res.getHeader('Allow')).toBe('GET, HEAD, POST, DELETE');
      expect(res._getJSONData()).toEqual(expect.objectContaining({ request_id: expect.any(String) }));
    });

    it('leaves method matching to next-connect when the option is omitted', async () => {
      const route = baseApi({ auth: false }).post((_req, res) => res.status(200).end());
      const { req, res } = fire({ method: 'DELETE', body: {} });
      await route(req, res);
      expect(res._getStatusCode()).toBe(404);
      expect(res.getHeader('Allow')).toBeUndefined();
    });
  });

  describe('deprecated contracts', () => {
    const deprecated = { since: '2026-10-15', sunset: '2027-01-15', successor: '/api/v1/fixtures' };

    it('sends Deprecation, Sunset and Link on a handled response', async () => {
      validKey([ApiKeyScope.AI_CHAT]);
      const route = nextRouteForContract(makeContract({ deprecated })).post((_req, res) => res.json({ ok: true }));
      const { req, res } = fire({ apiKey: 'b4m_live_x' });
      await route(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(res.getHeader('Deprecation')).toBe('@1792022400');
      expect(res.getHeader('Sunset')).toBe('Fri, 15 Jan 2027 00:00:00 GMT');
      expect(res.getHeader('Link')).toBe('</api/v1/fixtures>; rel="successor-version"');
    });

    it('still sends them when the body fails validation', async () => {
      validKey([ApiKeyScope.AI_CHAT]);
      const route = nextRouteForContract(makeContract({ deprecated })).post((_req, res) => res.json({ ok: true }));
      const { req, res } = fire({ apiKey: 'b4m_live_x', body: { message: 1 } });
      await route(req, res);
      expect(res._getStatusCode()).toBe(422);
      expect(res.getHeader('Sunset')).toBe('Fri, 15 Jan 2027 00:00:00 GMT');
    });

    it('still sends them when the rateLimit option rejects the request', async () => {
      validKey([ApiKeyScope.AI_CHAT]);
      const limiter = (_req: unknown, res: { status: (code: number) => { json: (body: unknown) => void } }) =>
        res.status(429).json({ error: 'slow down' });
      const route = nextRouteForContract(makeContract({ deprecated }), {
        rateLimit: limiter as unknown as RateLimitHandler,
      }).post(vi.fn());
      const { req, res } = fire({ apiKey: 'b4m_live_x' });
      await route(req, res);
      expect(res._getStatusCode()).toBe(429);
      expect(res.getHeader('Sunset')).toBe('Fri, 15 Jan 2027 00:00:00 GMT');
    });

    it('sends none on a contract that is not deprecated', async () => {
      validKey([ApiKeyScope.AI_CHAT]);
      const route = nextRouteForContract(makeContract()).post((_req, res) => res.json({ ok: true }));
      const { req, res } = fire({ apiKey: 'b4m_live_x' });
      await route(req, res);
      expect(res.getHeader('Deprecation')).toBeUndefined();
    });
  });

  describe('client-version gate', () => {
    const clientHeaders = { 'x-client-name': 'b4m-sdk-ts', 'x-client-version': '2.0.0' };

    it('answers 426 with the envelope before the rate limit option or validation runs', async () => {
      validKey([ApiKeyScope.AI_CHAT]);
      mockCheckClientVersion.mockResolvedValue(new UpgradeRequiredError('b4m-sdk-ts', '2.0.0', '2.1.0'));
      const limiter = vi.fn();
      const handler = vi.fn();
      const route = nextRouteForContract(makeContract(), { rateLimit: limiter as unknown as RateLimitHandler }).post(
        handler
      );
      const { req, res } = fire({ apiKey: 'b4m_live_x', body: { message: 1 }, headers: clientHeaders });
      await route(req, res);
      expect(res._getStatusCode()).toBe(426);
      expect(res._getJSONData()).toMatchObject({
        error: 'b4m-sdk-ts 2.0.0 is no longer supported. Upgrade to 2.1.0 or later.',
        errorCode: 'upgrade_required',
        client_name: 'b4m-sdk-ts',
        minimum_version: '2.1.0',
      });
      expect(mockCheckClientVersion).toHaveBeenCalledWith(expect.objectContaining(clientHeaders), expect.anything());
      expect(limiter).not.toHaveBeenCalled();
      expect(handler).not.toHaveBeenCalled();
    });

    it('lets the request through when the gate does not object', async () => {
      validKey([ApiKeyScope.AI_CHAT]);
      const route = nextRouteForContract(makeContract()).post((_req, res) => res.json({ ok: true }));
      const { req, res } = fire({ apiKey: 'b4m_live_x', headers: clientHeaders });
      await route(req, res);
      expect(res._getStatusCode()).toBe(200);
    });
  });

  describe('response schema', () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it('strips an undeclared field outside production, naming it in a warning', async () => {
      vi.stubEnv('NODE_ENV', 'test');
      validKey([ApiKeyScope.AI_CHAT]);
      let warn: ReturnType<typeof vi.spyOn> | undefined;
      const route = nextRouteForContract(makeContract()).post((req, res) => {
        warn = vi.spyOn(req.logger, 'warn');
        res.json({ ok: true, passwordHash: 'secret' });
      });
      const { req, res } = fire({ apiKey: 'b4m_live_x' });
      await route(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(res._getJSONData()).toEqual({ ok: true });
      expect(warn).toHaveBeenCalledWith('[contract] fixtureOp response 200 sends undeclared fields: passwordHash');
    });

    it('logs undeclared nested and array fields in production but sends the body unchanged', async () => {
      vi.stubEnv('NODE_ENV', 'production');
      validKey([ApiKeyScope.AI_CHAT]);
      const NestedSchema = z.object({ ok: z.boolean(), items: z.array(z.object({ id: z.string() })) });
      let warn: ReturnType<typeof vi.spyOn> | undefined;
      const route = nextRouteForContract(
        makeContract({ responses: { 200: { description: 'ok', schema: NestedSchema } } })
      ).post((req, res) => {
        warn = vi.spyOn(req.logger, 'warn');
        res.json({
          ok: true,
          items: [
            { id: 'a', secret: 1 },
            { id: 'b', secret: 2 },
          ],
          debug: 'x',
          unset: undefined,
        });
      });
      const { req, res } = fire({ apiKey: 'b4m_live_x' });
      await route(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(res._getJSONData()).toEqual({
        ok: true,
        items: [
          { id: 'a', secret: 1 },
          { id: 'b', secret: 2 },
        ],
        debug: 'x',
      });
      expect(warn).toHaveBeenCalledWith(
        '[contract] fixtureOp response 200 sends undeclared fields: items[].secret, debug'
      );
    });

    it('leaves undeclared fields on an error body, which errorHandler assembles from additionalInfo', async () => {
      vi.stubEnv('NODE_ENV', 'test');
      validKey([ApiKeyScope.AI_CHAT]);
      const route = nextRouteForContract(
        makeContract({ responses: { 429: { description: 'limited', schema: z.object({ error: z.string() }) } } })
      ).post((_req, res) => res.status(429).json({ error: 'slow down', errorCode: 'token_rate_limit_exceeded' }));
      const { req, res } = fire({ apiKey: 'b4m_live_x' });
      await route(req, res);
      expect(res._getStatusCode()).toBe(429);
      expect(res._getJSONData()).toEqual({ error: 'slow down', errorCode: 'token_rate_limit_exceeded' });
    });

    it.each(['test', 'production'])(
      'sends the body unchanged and warns when it does not match the schema (NODE_ENV=%s)',
      async env => {
        vi.stubEnv('NODE_ENV', env);
        validKey([ApiKeyScope.AI_CHAT]);
        let warn: ReturnType<typeof vi.spyOn> | undefined;
        const route = nextRouteForContract(makeContract()).post((req, res) => {
          warn = vi.spyOn(req.logger, 'warn');
          res.json({ ok: 'yes', extra: 1 });
        });
        const { req, res } = fire({ apiKey: 'b4m_live_x' });
        await route(req, res);
        expect(res._getStatusCode()).toBe(200);
        expect(res._getJSONData()).toEqual({ ok: 'yes', extra: 1 });
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('fixtureOp response 200 violates schema'));
        expect(warn).toHaveBeenCalledWith(expect.stringMatching(/^[^\n]*"ok"[^\n]*$/));
      }
    );

    it.each(['test', 'production'])(
      'leaves a status with no declared schema (raw body) untouched (NODE_ENV=%s)',
      async env => {
        vi.stubEnv('NODE_ENV', env);
        validKey([ApiKeyScope.AI_CHAT]);
        const route = nextRouteForContract(
          makeContract({ responses: { 200: { description: 'ok', schema: OkSchema }, 202: { description: 'raw' } } })
        ).post((_req, res) => res.status(202).json({ anything: 'goes' }));
        const { req, res } = fire({ apiKey: 'b4m_live_x' });
        await route(req, res);
        expect(res._getStatusCode()).toBe(202);
        expect(res._getJSONData()).toEqual({ anything: 'goes' });
      }
    );
  });

  describe('verb binding (P3-1)', () => {
    it('throws when a handler is registered on a verb other than the contract method', () => {
      // A POST contract wired via .get(handler) would serve GET with validation on the
      // wrong verb - fail loud at registration instead.
      expect(() => nextRouteForContract(makeContract()).get(vi.fn())).toThrow(/method 'post'/i);
      expect(() => nextRouteForContract(makeContract({ method: 'put' })).post(vi.fn())).toThrow(/method 'put'/i);
    });

    it('throws for the registrars that previously bypassed the prelude (.all/.head/.options/.trace)', () => {
      // These were not wrapped before, so a handler mounted on them left req.validated
      // undefined and skipped the drift check. They now match no single-method contract.
      for (const verb of ['all', 'head', 'options', 'trace'] as const) {
        const route = nextRouteForContract(makeContract()) as unknown as Record<string, (h: unknown) => unknown>;
        expect(() => route[verb](vi.fn()), verb).toThrow(/method 'post'/i);
      }
    });
  });

  describe('pathParams', () => {
    // id arrives via req.query (Next's file-based routing convention), not req.params -
    // node-mocks-http's `query` option is what stands in for that here.
    const ParamsSchema = z.object({ id: z.string() });
    const makeParamContract = (over: Partial<Parameters<typeof defineEndpoint>[0]> = {}) =>
      makeContract({ pathParams: ParamsSchema, scopes: [], ...over });

    it('exposes the parsed path param as req.validatedParams, distinct from req.validated (body)', async () => {
      validKey([ApiKeyScope.AI_CHAT]);
      let seenParams: unknown;
      let seenBody: unknown;
      const route = nextRouteForContract(makeParamContract()).post((req, res) => {
        seenParams = req.validatedParams;
        seenBody = req.validated;
        res.status(200).json({ ok: true });
      });
      const { req, res } = fire({ apiKey: 'b4m_live_key', query: { id: 'sess-1' }, body: { message: 'hi' } });
      await route(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(seenParams).toEqual({ id: 'sess-1' });
      expect(seenBody).toEqual({ message: 'hi', count: 1 });
    });

    it('422s when the path param is missing, without reaching the handler', async () => {
      validKey([ApiKeyScope.AI_CHAT]);
      const handlerFn = vi.fn();
      const route = nextRouteForContract(makeParamContract()).post(handlerFn);
      const { req, res } = fire({ apiKey: 'b4m_live_key', query: {}, body: { message: 'hi' } });
      await route(req, res);
      expect(res._getStatusCode()).toBe(422);
      expect(handlerFn).not.toHaveBeenCalled();
    });

    it('ignores unrelated query-string keys alongside the path param', async () => {
      validKey([ApiKeyScope.AI_CHAT]);
      let seenParams: unknown;
      const route = nextRouteForContract(makeParamContract()).post((req, res) => {
        seenParams = req.validatedParams;
        res.status(200).json({ ok: true });
      });
      const { req, res } = fire({
        apiKey: 'b4m_live_key',
        query: { id: 'sess-1', unrelated: 'x' },
        body: { message: 'hi' },
      });
      await route(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(seenParams).toEqual({ id: 'sess-1' });
    });

    it('leaves validatedParams unset for a contract that declares no pathParams (no regression on the body-only path)', async () => {
      validKey([ApiKeyScope.AI_CHAT]);
      let seenParams: unknown = 'not-yet-set';
      const route = nextRouteForContract(makeContract()).post((req, res) => {
        seenParams = req.validatedParams;
        res.status(200).json({ ok: true });
      });
      const { req, res } = fire({ apiKey: 'b4m_live_key', body: { message: 'hi' } });
      await route(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(seenParams).toBeUndefined();
    });
  });

  describe('queryParams', () => {
    // Real query-string fields also arrive on req.query, same as pathParams - see
    // the pathParams describe block above for why node-mocks-http's `query` option
    // stands in for both.
    const QuerySchema = z.object({ limit: z.coerce.number().positive() });
    const makeQueryContract = (over: Partial<Parameters<typeof defineEndpoint>[0]> = {}) =>
      makeContract({ queryParams: QuerySchema, scopes: [], ...over });

    it('exposes the parsed query param as req.validatedQuery, distinct from req.validated (body)', async () => {
      validKey([ApiKeyScope.AI_CHAT]);
      let seenQuery: unknown;
      let seenBody: unknown;
      const route = nextRouteForContract(makeQueryContract()).post((req, res) => {
        seenQuery = req.validatedQuery;
        seenBody = req.validated;
        res.status(200).json({ ok: true });
      });
      const { req, res } = fire({ apiKey: 'b4m_live_key', query: { limit: '5' }, body: { message: 'hi' } });
      await route(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(seenQuery).toEqual({ limit: 5 });
      expect(seenBody).toEqual({ message: 'hi', count: 1 });
    });

    it('422s when the query param fails validation, without reaching the handler', async () => {
      validKey([ApiKeyScope.AI_CHAT]);
      const handlerFn = vi.fn();
      const route = nextRouteForContract(makeQueryContract()).post(handlerFn);
      const { req, res } = fire({ apiKey: 'b4m_live_key', query: { limit: '-1' }, body: { message: 'hi' } });
      await route(req, res);
      expect(res._getStatusCode()).toBe(422);
      expect(handlerFn).not.toHaveBeenCalled();
    });

    it('validates pathParams and queryParams independently out of the same req.query', async () => {
      validKey([ApiKeyScope.AI_CHAT]);
      let seenParams: unknown;
      let seenQuery: unknown;
      const route = nextRouteForContract(makeQueryContract({ pathParams: z.object({ id: z.string() }) })).post(
        (req, res) => {
          seenParams = req.validatedParams;
          seenQuery = req.validatedQuery;
          res.status(200).json({ ok: true });
        }
      );
      const { req, res } = fire({
        apiKey: 'b4m_live_key',
        query: { id: 'sess-1', limit: '5' },
        body: { message: 'hi' },
      });
      await route(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(seenParams).toEqual({ id: 'sess-1' });
      expect(seenQuery).toEqual({ limit: 5 });
    });

    it('leaves validatedQuery unset for a contract that declares no queryParams (no regression on the body-only path)', async () => {
      validKey([ApiKeyScope.AI_CHAT]);
      let seenQuery: unknown = 'not-yet-set';
      const route = nextRouteForContract(makeContract()).post((req, res) => {
        seenQuery = req.validatedQuery;
        res.status(200).json({ ok: true });
      });
      const { req, res } = fire({ apiKey: 'b4m_live_key', body: { message: 'hi' } });
      await route(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(seenQuery).toBeUndefined();
    });

    it('does not 422 a `.strict()` queryParams schema on account of a sibling pathParams key in the same req.query', async () => {
      // Regression: only the sibling pathParams's OWN declared keys are excluded
      // before parsing (see the asymmetric-scoping comment on nextRouteForContract),
      // so a strict queryParams schema never sees the pathParams key and can't
      // reject it as unrecognized.
      validKey([ApiKeyScope.AI_CHAT]);
      let seenQuery: unknown;
      const route = nextRouteForContract(
        makeContract({
          queryParams: z.strictObject({ limit: z.coerce.number() }),
          pathParams: z.object({ id: z.string() }),
          scopes: [],
        })
      ).post((req, res) => {
        seenQuery = req.validatedQuery;
        res.status(200).json({ ok: true });
      });
      const { req, res } = fire({
        apiKey: 'b4m_live_key',
        query: { id: 'sess-1', limit: '5' },
        body: { message: 'hi' },
      });
      await route(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(seenQuery).toEqual({ limit: 5 });
    });

    it('still 422s a `.strict()` queryParams schema on a genuinely unexpected query key, even alongside a path sibling', async () => {
      // Regression: excluding only the sibling pathParams key from queryParams's
      // input (queryParams is never picked down to its own keys) must not also
      // swallow a real unknown key - a strict schema's whole point is to reject
      // exactly this.
      validKey([ApiKeyScope.AI_CHAT]);
      const handlerFn = vi.fn();
      const route = nextRouteForContract(
        makeContract({
          queryParams: z.strictObject({ limit: z.coerce.number() }),
          pathParams: z.object({ id: z.string() }),
          scopes: [],
        })
      ).post(handlerFn);
      const { req, res } = fire({
        apiKey: 'b4m_live_key',
        query: { id: 'sess-1', limit: '5', extra: '1' },
        body: { message: 'hi' },
      });
      await route(req, res);
      expect(res._getStatusCode()).toBe(422);
      expect(handlerFn).not.toHaveBeenCalled();
    });

    it('does not leak the pathParams value into a `.passthrough()` queryParams schema', async () => {
      // Regression: only the sibling pathParams key is excluded before parsing, so
      // a loose (passthrough) queryParams schema can't pick up the path's field.
      validKey([ApiKeyScope.AI_CHAT]);
      let seenQuery: unknown;
      const route = nextRouteForContract(
        makeContract({
          queryParams: z.looseObject({ limit: z.coerce.number() }),
          pathParams: z.object({ id: z.string() }),
          scopes: [],
        })
      ).post((req, res) => {
        seenQuery = req.validatedQuery;
        res.status(200).json({ ok: true });
      });
      const { req, res } = fire({
        apiKey: 'b4m_live_key',
        query: { id: 'sess-1', limit: '5' },
        body: { message: 'hi' },
      });
      await route(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(seenQuery).toEqual({ limit: 5 });
    });

    it('still passes a genuinely unexpected query key through a `.passthrough()` queryParams schema, even alongside a path sibling', async () => {
      // Regression: excluding only the pathParams key must not also strip a real
      // extra query key - passthrough's whole point is to preserve exactly this.
      validKey([ApiKeyScope.AI_CHAT]);
      let seenQuery: unknown;
      const route = nextRouteForContract(
        makeContract({
          queryParams: z.looseObject({ limit: z.coerce.number() }),
          pathParams: z.object({ id: z.string() }),
          scopes: [],
        })
      ).post((req, res) => {
        seenQuery = req.validatedQuery;
        res.status(200).json({ ok: true });
      });
      const { req, res } = fire({
        apiKey: 'b4m_live_key',
        query: { id: 'sess-1', limit: '5', extra: '1' },
        body: { message: 'hi' },
      });
      await route(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(seenQuery).toEqual({ limit: 5, extra: '1' });
    });

    it('does not 422 a `.strict()` pathParams schema on account of a genuinely unexpected query key alongside a `.passthrough()` queryParams schema', async () => {
      // Regression: pathParams is picked down to its OWN declared keys, not
      // scoped by omitting the sibling's keys - the opposite of queryParams. Doing
      // it the queryParams way here would hand the path schema a real, unrelated
      // query key it never declared and was never meant to see.
      validKey([ApiKeyScope.AI_CHAT]);
      let seenParams: unknown;
      let seenQuery: unknown;
      const route = nextRouteForContract(
        makeContract({
          pathParams: z.strictObject({ id: z.string() }),
          queryParams: z.looseObject({ limit: z.coerce.number() }),
          scopes: [],
        })
      ).post((req, res) => {
        seenParams = req.validatedParams;
        seenQuery = req.validatedQuery;
        res.status(200).json({ ok: true });
      });
      const { req, res } = fire({
        apiKey: 'b4m_live_key',
        query: { id: 'sess-1', limit: '5', extra: '1' },
        body: { message: 'hi' },
      });
      await route(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(seenParams).toEqual({ id: 'sess-1' });
      expect(seenQuery).toEqual({ limit: 5, extra: '1' });
    });
  });
});
