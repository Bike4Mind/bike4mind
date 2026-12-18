import '@bike4mind/server-utils/lib/settings/registerContributedSettings';
import { authMiddleware, auth } from '@server/auth/auth';
import { registerToolGearObserver } from '@bike4mind/server-utils/services/gears/toolGearObserver';
import { registerOrgAlertObserver } from '@bike4mind/server-utils/organizations/registerOrgAlertObserver';
import { logging } from '@server/middlewares/logging';
import { deployRevision } from '@server/middlewares/deployRevision';
import errorHandler from '@server/middlewares/errorHandler';
import { apiKeyAuth } from '@server/middlewares/apiKeyAuth';
import { connectorGrantAuth } from '@server/middlewares/connectorGrantAuth';
import { checkBlockedIP } from './checkBlockedIP';
import { oauthRouteGate } from '@server/middlewares/oauthRouteGate';
import { impersonationGate, impersonationAnonymousGate } from './impersonationGate';
import { apiKeyAnomalyDetection } from '@server/middlewares/apiKeyAnomalyDetection';
import { apiKeyRateLimit } from '@server/middlewares/apiKeyRateLimit';
import { defaultWriteRateLimit } from '@server/middlewares/defaultWriteRateLimit';
import { analyticsMiddleware } from '@server/analytics/analyticsMiddleware';
import { clientUsageMiddleware } from '@server/middlewares/clientUsage';
import { userActivityMiddleware } from '@server/middlewares/userActivity';
import { connectDB } from '@bike4mind/database/connect';
import { ApiKeyScopeValue, MethodNotAllowedError } from '@bike4mind/common';
import { Request, Response } from 'express';
import nc from 'next-connect';
import { Config, isDevelopment } from '@bike4mind/server-utils/utils/config';
import { createMethodGuard } from '@bike4mind/server-utils/utils/allowedMethods';
import { requestLogUrl } from './requestLogUrl';

// Gears: hook the shared tool pipeline once per lambda (fire-and-forget observer).
registerToolGearObserver();
registerOrgAlertObserver();

interface BaseAPIOptions {
  /**
   * `true` (default) accepts either a `b4m_live_` API key or a JWT.
   * `false` leaves the route unauthenticated.
   * `'jwtOnly'` accepts a JWT ONLY - the api-key middlewares are not installed at
   * all, so a key-bearing request is never validated, metered, audited, or billed
   * before it is rejected by the JWT verifier. Rejecting a key *after* the api-key
   * chain ran would be a compensating control, not auth.
   */
  auth: boolean | 'jwtOnly';
  /** Maximum request body size in bytes (default: 1MB) */
  maxBodySize: number;
  /**
   * API-key scopes this route requires. When set, an API-key caller must hold
   * *at least one* of these scopes (OR semantics) or the request is rejected
   * with 403. Omit (default) to leave the route scope-less - any valid key is
   * authorized, exactly as before. JWT/browser callers are never affected: the
   * scope gate only runs for requests authenticated by an API key.
   */
  requiredScopes?: ApiKeyScopeValue[];
  /**
   * API-key scopes this route ALSO requires, on top of `requiredScopes` (AND
   * semantics - every one of these must be held). Use when a route needs two
   * orthogonal scopes together, e.g. a feature scope and a separate spend gate,
   * which `requiredScopes`'s OR list cannot express (see issue #2330). Unlike
   * `requiredScopes`, this has no staging grace period - see decideScopeGate's
   * doc comment (apiKeyScopeGate.ts).
   */
  alsoRequiredScopes?: ApiKeyScopeValue[];
  /**
   * Keep admitting legacy API keys that miss `requiredScopes` until the legacy window ends
   * (LEGACY_API_KEY_WINDOW in apiKeyScopeGate.ts). Only for a route keys could reach before it
   * declared scopes; a route that already enforced them must never opt in, or old keys would
   * gain access they lack today. Methods narrowed in the handler pass the same flag to
   * `assertApiKeyScope`.
   */
  grandfatherLegacyKeys?: boolean;
  /**
   * The route bills credits, so apiKeyAuth refuses a key whose owner lacks paid standing even when it holds a
   * non-spending scope the route accepts (EndpointContract.spendsCredits).
   */
  spendsCredits?: boolean;
  /**
   * OAuth reachability for this route. Relying-party OAuth access tokens are default-denied at
   * every JWT-authed route; set this to opt a route in.
   * - omitted (default): first-party-only (OAuth tokens rejected 403).
   * - [] : reachable by any OAuth token.
   * - ['profile', ...] : reachable only when the token's granted scopes include all listed scopes.
   * First-party sessions and API-key callers are never affected (they carry no OAuth marker).
   */
  oauthScopes?: string[];
  /**
   * Exempt this route's SAFE (idempotent) requests - GET/HEAD/OPTIONS - from
   * the per-DAY API-key quota. Use for async job-status polls and content
   * fetches so one async generation (submit + N polls + 1 fetch) costs a
   * single daily slot instead of N+2. Only safe methods are exempted, so a
   * POST on the same route still counts. The per-minute burst limit always
   * applies. Defaults to false (every request counts - unaudited routes fail
   * safe).
   */
  exemptReadsFromDailyRateLimit?: boolean;
  /**
   * Charge this route's API-key requests to the small, separate MANAGEMENT
   * quota instead of the key's configured one, so a key whose own window is
   * exhausted can still reach it. Strictly for low-volume key-administration
   * operations that cannot consume model spend - notably the self-service
   * rate-limit PATCH, which would otherwise sit behind the limiter it exists
   * to lift. It changes only which counter the request is charged to, never
   * who may call the route. Defaults to false.
   */
  meterAsKeyManagement?: boolean;
  /**
   * Requests this returns true for are not charged to the API key's per-minute or per-day counters, for
   * messages that do no work, such as a protocol handshake. The key is still authenticated and scoped.
   */
  skipApiKeyRateLimit?: (req: Request) => boolean;
  /**
   * Value of the `WWW-Authenticate` header on this route's 401 answers, naming the credential scheme it takes
   * (for example `Bearer`), so a client that arrives without one can learn how to authenticate.
   */
  authChallenge?: string | (() => string);
  /**
   * Accept MCP connector access tokens (`b4mc_...`, connectorGrantAuth.ts) on this route. Only the hosted MCP route
   * sets it; every other route accepts one only on a request the MCP route dispatches in-process.
   */
  acceptConnectorTokens?: boolean;
  /**
   * HTTP methods this route serves (GET implies HEAD). When set, any other method is answered
   * 405 with an `Allow` header AHEAD of the auth chain, so a wrong verb is never misreported as
   * a missing credential or scope. Omit to leave method matching to next-connect, whose
   * no-match answer is a 404 that only fires after auth has already run.
   */
  allowedMethods?: readonly string[];
  /**
   * `false` opts this route out of the default per-user write limit (defaultWriteRateLimit.ts), for
   * high-frequency, low-cost writes the app sends on its own, such as analytics events. Defaults to
   * true; a route's own `rateLimit` still applies either way.
   */
  defaultWriteRateLimit?: boolean;
  /**
   * `false` marks this route's writes as ones a client or machine sends on its own (telemetry, socket
   * tickets, polls, ingest), not actions the user took: they never stamp the user's `lastActiveAt`
   * (userActivity.ts). Defaults to true.
   */
  recordsActivity?: boolean;
  /**
   * Whether an API-key call to this route is a use of the key: stamps its `lastUsedAt` and logs a USED
   * event. Defaults to `recordsActivity`. Set `true` alongside `recordsActivity: false` for machine
   * routes where the key is genuinely in use (ingest, partner calls, CLI polls), so the key does not
   * read as unused; leave it to default `false` for first-party telemetry.
   */
  recordsKeyUse?: boolean;
}

/** 405s any method outside `allowedMethods` (GET implies HEAD), setting `Allow`; passes the rest. */
function methodGuard(allowedMethods: readonly string[]) {
  const checkMethod = createMethodGuard(allowedMethods);
  return (req: Request, res: Response, next: () => void) => {
    const result = checkMethod(req.method);
    if (result.allowed) return next();
    res.setHeader('Allow', result.allowHeader);
    throw new MethodNotAllowedError(result.message);
  };
}

/**
 * A handler that only ever answers 405, for a page that dispatches each method to its own
 * contract router: those routers' `Allow` names only their own method, while this one names
 * everything the path serves. It has no auth because it serves nothing - the dispatcher must
 * route every listed method elsewhere.
 */
export function methodNotAllowedHandler(allowedMethods: readonly string[]) {
  return nc<Request, Response>({ onError: errorHandler }).use(logging).all(methodGuard(allowedMethods));
}

/** Default max body size: 1MB - prevents memory exhaustion from large payloads */
const DEFAULT_MAX_BODY_SIZE = 1024 * 1024;

// Module-scope = per Lambda container. True only for the first request a container serves,
// so CloudWatch can isolate cold-container latency from warm reuse.
let isFirstInvocation = true;

export function baseApi<Req extends Request = Request, Res extends Response = Response>(
  options: Partial<BaseAPIOptions> = {}
) {
  const resolvedOptions: BaseAPIOptions = {
    auth: true,
    maxBodySize: DEFAULT_MAX_BODY_SIZE,
    ...options,
  };

  const router = nc<Req, Res>({
    onError: errorHandler,
  });

  // FIRST, ahead of every middleware that can await (connectDB, the auth/api-key chain, route
  // feature gates): the crypto-shred fence (MemoryPrincipalKeyModel) refuses a write only when a
  // purge lands at or after this instant, so a later stamp lets a mid-request purge lift its own
  // tombstone.
  router.use((req, _res, next) => {
    req.receivedAt = new Date();
    next();
  });

  // Immediately after the stamp, ahead of connectDB, the body-size 413 and every auth middleware
  // (the things that can reject): even a 413/401 must tell a stale tab that a deploy happened.
  router.use(deployRevision);

  // Add req.logger early in the middleware chain, so subsequent
  // middlewares can take advantage of it.
  router.use(logging);

  // Emit one req-timing line per request (prod only): total time, DB-connect time, and whether
  // this was the container's cold first request. Lets cold-open latency be measured/attributed
  // in CloudWatch. `connectMs` is set by the connectDB middleware below.
  router.use((req, res, next) => {
    if (isDevelopment()) return next();
    const start = Date.now();
    const containerCold = isFirstInvocation;
    isFirstInvocation = false;
    // 'finish' fires on a clean response; 'close' fires if the client disconnects (or the socket
    // is destroyed) before that. Listen for both so an aborted/errored request still emits - a
    // single guard keeps it to one line, since 'finish' is followed by 'close' on a normal response.
    let logged = false;
    const emit = () => {
      if (logged) return;
      logged = true;
      req.logger
        .withMetadata({
          totalMs: Date.now() - start,
          connectMs: req.__connectMs ?? null,
          containerCold,
          aborted: !res.writableEnded, // true when the response never completed cleanly
          // statusCode defaults to 200, so an aborted request is only a sent status when headersSent.
          status: res.statusCode,
          headersSent: res.headersSent,
          ...(req.user ? { userId: req.user.id } : {}),
        })
        .info('req-timing');
    };
    res.on('finish', emit);
    res.on('close', emit);
    next();
  });

  // After logging (so the 405 body carries request_id), before the DB connect and every
  // auth middleware.
  const { allowedMethods } = resolvedOptions;
  if (allowedMethods) {
    // `all`, not `use`: next-connect 404s without running any middleware when only `use`
    // handlers match the method, so a `use` guard is skipped on any route without a mounted
    // auth sub-router (every `auth: false` route). An `all` handler matches every method.
    router.all(methodGuard(allowedMethods));
  }

  const { authChallenge } = resolvedOptions;
  if (authChallenge) {
    // The 401 is written by auth middleware that knows nothing of the route, so the header goes on as the
    // status line is flushed; any other status is left alone.
    router.use((_req, res, next) => {
      const writeHead = res.writeHead.bind(res) as (...args: unknown[]) => Response;
      res.writeHead = ((...args: unknown[]) => {
        const status = typeof args[0] === 'number' ? args[0] : res.statusCode;
        if (status === 401 && !res.hasHeader('WWW-Authenticate')) {
          res.setHeader('WWW-Authenticate', typeof authChallenge === 'function' ? authChallenge() : authChallenge);
        }
        return writeHead(...args);
      }) as typeof res.writeHead;
      next();
    });
  }

  // Check request body size to prevent memory exhaustion
  router.use((req, res, next) => {
    const contentLength = req.headers['content-length'];
    if (contentLength && parseInt(contentLength, 10) > resolvedOptions.maxBodySize) {
      return res.status(413).json({
        error: 'Request entity too large',
        maxSize: resolvedOptions.maxBodySize,
        request_id: req.requestId,
      });
    }
    next();
  });

  // Connect to the database. Timed so req-timing can attribute the cold-container Mongo
  // connect cost (~0ms when the connection is reused on a warm container).
  router.use(async (req, res, next) => {
    const connectStart = Date.now();
    try {
      await connectDB(Config.MONGODB_URI.replace('%STAGE%', Config.STAGE), req.logger);
    } finally {
      // Record the duration even when connectDB throws (exhausted retries), so the slow-failure
      // path still shows up in req-timing instead of as a null. Rethrow is preserved.
      req.__connectMs = Date.now() - connectStart;
    }

    next();
  });

  for (const middleware of authMiddleware) {
    router.use(middleware);
  }

  if (!resolvedOptions.auth) router.use(impersonationAnonymousGate);
  if (resolvedOptions.auth) {
    // 'jwtOnly' skips the whole api-key chain, so a presented key is never
    // validated/metered/billed - it simply isn't a credential this route knows,
    // and `auth` below rejects the request with 401.
    if (resolvedOptions.auth !== 'jwtOnly') {
      // A connector token first: it is neither an API key nor a JWT, and is refused outright where not accepted.
      router.use(
        connectorGrantAuth({
          requiredScopes: resolvedOptions.requiredScopes,
          alsoRequiredScopes: resolvedOptions.alsoRequiredScopes,
          acceptConnectorTokens: resolvedOptions.acceptConnectorTokens,
          spendsCredits: resolvedOptions.spendsCredits,
        })
      );

      // Check API key authentication FIRST, before JWT
      // This allows API keys to work independently without requiring JWT/SST setup.
      // requiredScopes (when set) makes an under-scoped key 403 here instead of authorizing.
      router.use(
        apiKeyAuth(resolvedOptions.requiredScopes, resolvedOptions.alsoRequiredScopes, {
          recordUse: resolvedOptions.recordsKeyUse ?? resolvedOptions.recordsActivity !== false,
          grandfatherLegacyKeys: resolvedOptions.grandfatherLegacyKeys,
          spendsCredits: resolvedOptions.spendsCredits,
        })
      );

      // Detect anomalies in API key usage (runs after apiKeyAuth, before handler)
      // This runs asynchronously and doesn't block requests
      router.use(apiKeyAnomalyDetection());

      // Enforce per-API-key rate limits (skips non-API-key requests)
      router.use(
        apiKeyRateLimit({
          exemptReadsFromDailyLimit: resolvedOptions.exemptReadsFromDailyRateLimit,
          counter: resolvedOptions.meterAsKeyManagement ? 'management' : 'request',
          skip: resolvedOptions.skipApiKeyRateLimit,
        })
      );
    }

    // Apply JWT authentication middleware (will be skipped if already authenticated via API key)
    router.use(auth);
    router.use(impersonationGate);

    // Default-deny relying-party OAuth tokens: a no-op for first-party sessions and API keys,
    // and 403 for an OAuth token unless this route opted in via `oauthScopes`.
    router.use(oauthRouteGate({ oauthScopes: resolvedOptions.oauthScopes }));

    // Fire-and-forget analytics: ≤1 emit/user/UTC-day per Lambda instance (best-effort).
    // Gates on human JWT only; no-op when B4M_ANALYTICS_ENABLED is false or secrets unset.
    router.use(analyticsMiddleware());

    // Per-user record of which clients (web, desktop, CLI, MCP host, API) they use; at most one write a day.
    router.use(clientUsageMiddleware());

    // An admin's `all` IP block refuses every write an authenticated caller makes from that network:
    // checkout, every AI completion route, and whatever spends money or compute next, with no per-route
    // list to keep current. Anonymous entry points (sign-in, signup, embed) opt in with checkBlockedIP.
    router.use(checkBlockedIP({ surface: 'app', writesOnly: true, exemptAdmins: true }));

    // After baseApi's auth and IP-block gates, so a request they refuse never spends the user's write budget.
    // Requests refused later (a route's own rateLimit, validation, handler errors) still count.
    if (resolvedOptions.defaultWriteRateLimit !== false) router.use(defaultWriteRateLimit);

    // "Last active" means an action, so only writes stamp it, throttled per user. Last in the chain,
    // so a write the gates above refuse is not counted.
    if (resolvedOptions.recordsActivity !== false) router.use(userActivityMiddleware());
  }

  // TODO: idempotency middleware disabled - it was creating a lot of idempotency keys in local
  // storage, causing localStorage quota exceeded errors. Needs a permanent fix before re-enabling.
  // router.use(idempotency());

  router.use(async (req, res, next) => {
    if (!isDevelopment()) {
      const path = requestLogUrl((req.url ?? '').split('?')[0]);
      req.logger.info(`API Request: ${req.method} ${path}`);
    }
    next();
  });

  return router;
}
