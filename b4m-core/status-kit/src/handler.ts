import { aggregate } from './aggregate';
import { assertUniqueCheckNames, runChecks } from './checks';
import { STATUS_KIT_SCHEMA_VERSION, type AnonymousStatus, type Check, type DetailedStatus } from './types';

export const DEFAULT_CACHE_MS = 10_000;

export interface StatusHandlerOptions {
  checks: readonly Check[];
  /**
   * Bearer token that unlocks the detailed tier. Without one, every caller gets the anonymous tier.
   * A function is read per request, so a rotated secret takes effect without a redeploy.
   */
  detailToken?: string | (() => string | undefined);
  /** Results are reused for this long so anonymous traffic cannot multiply the load of the checks. */
  cacheMs?: number;
  clock?: () => number;
}

export type StatusHandler = (request: Request) => Promise<Response>;

const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
};

// Length leaks, content does not: every byte of the longer input is compared.
function timingSafeEqual(a: string, b: string): boolean {
  const length = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < length; i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

function bearerToken(request: Request): string | null | undefined {
  const header = request.headers.get('authorization');
  if (header === null) return undefined;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  return match ? match[1] : null;
}

function json(body: unknown, status: number, method: string): Response {
  return new Response(method === 'HEAD' ? null : JSON.stringify(body), { status, headers: JSON_HEADERS });
}

/**
 * A fetch-style handler for the product's status endpoint, usable directly as a Next.js App Router
 * `GET` export. Anonymous callers get `{ status, checkedAt, schemaVersion }` and nothing else; a
 * caller with the detail token also gets the per-check reports. A major outage answers 503 so plain
 * uptime monitors see it; the body has the same shape either way.
 */
export function createStatusHandler(options: StatusHandlerOptions): StatusHandler {
  assertUniqueCheckNames(options.checks);
  const cacheMs = options.cacheMs ?? DEFAULT_CACHE_MS;
  const clock = options.clock ?? Date.now;
  let cached: { at: number; value: DetailedStatus } | undefined;
  let inFlight: Promise<DetailedStatus> | undefined;

  const evaluate = async (): Promise<DetailedStatus> => {
    const now = clock();
    if (cached && now - cached.at < cacheMs) return cached.value;
    inFlight ??= (async () => {
      try {
        const checks = await runChecks(options.checks, clock);
        const value: DetailedStatus = {
          status: aggregate(checks),
          checkedAt: new Date(clock()).toISOString(),
          schemaVersion: STATUS_KIT_SCHEMA_VERSION,
          checks,
        };
        cached = { at: clock(), value };
        return value;
      } finally {
        inFlight = undefined;
      }
    })();
    return inFlight;
  };

  return async request => {
    const method = request.method.toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      return new Response(null, { status: 405, headers: { allow: 'GET, HEAD', 'cache-control': 'no-store' } });
    }

    const presented = bearerToken(request);
    let detailed = false;
    if (presented !== undefined) {
      const expected = typeof options.detailToken === 'function' ? options.detailToken() : options.detailToken;
      // A wrong or unconfigured token is an error rather than a silent downgrade, so a hub misconfiguration shows.
      if (!expected || presented === null || !timingSafeEqual(presented, expected)) {
        return json({ error: 'unauthorized' }, 401, method);
      }
      detailed = true;
    }

    const result = await evaluate();
    const httpStatus = result.status === 'major_outage' ? 503 : 200;
    if (detailed) return json(result, httpStatus, method);
    const anonymous: AnonymousStatus = {
      status: result.status,
      checkedAt: result.checkedAt,
      schemaVersion: result.schemaVersion,
    };
    return json(anonymous, httpStatus, method);
  };
}
