export interface IBaseEvent {
  type: string;
  /** ID of the user who triggered the event */
  userId?: string;
  counterValue?: number;
  metadata?: Record<string, unknown>;
}

/**
 * Where a credit-bearing action originated. Used in analytics events
 * (CounterLog.metadata.source) and in the financial ledger
 * (CreditTransaction.source) so reports can break down usage by surface.
 *
 * - `web`:    User-driven action in the browser (web chat, image gen UI, etc.)
 * - `cli`:    Request from the B4M CLI (identified by `b4m-cli/<ver>` User-Agent)
 * - `desktop`: Request from B4M Desktop (identified by `b4m-desktop/<ver>` User-Agent)
 * - `mcp`:    Request from an MCP host (identified by `b4m-mcp/<client>/<ver>` User-Agent)
 * - `api`:    Third-party API key holder hitting public endpoints (no first-party client UA)
 * - `agent`:  Server-side agent execution (Quest agents, automation)
 * - `system`: Background/cron jobs, internal scripts
 */
export type CompletionSource = 'web' | 'cli' | 'desktop' | 'mcp' | 'api' | 'agent' | 'system';

export const COMPLETION_SOURCES = ['web', 'cli', 'desktop', 'mcp', 'api', 'agent', 'system'] as const;

/**
 * Sources that count toward active users: first-party surfaces (and agent runs). `api` is third-party and
 * shown as its own series; `system` is background work. Must stay in sync with COMPLETION_SOURCES.
 */
export const ACTIVE_SOURCES = ['web', 'cli', 'desktop', 'mcp', 'agent'] as const satisfies readonly CompletionSource[];

/** The sources an API-key-authed request can carry - see {@link resolveApiCompletionSource}. */
export const API_KEY_COMPLETION_SOURCES = [
  'api',
  'cli',
  'desktop',
  'mcp',
] as const satisfies readonly CompletionSource[];

export type ApiKeyCompletionSource = (typeof API_KEY_COMPLETION_SOURCES)[number];

export const isApiKeyCompletionSource = (source: CompletionSource): source is ApiKeyCompletionSource =>
  (API_KEY_COMPLETION_SOURCES as readonly CompletionSource[]).includes(source);

/**
 * Response shape for the `/api/admin/usage-by-source` endpoint and any
 * consumer that surfaces counter-log activity grouped by `metadata.source`.
 * Hoisted here so the server handler and the client hook share one contract.
 */
export interface UsageBySourceBucket {
  source: CompletionSource;
  events: number;
  uniqueUsers: number;
}

export interface UsageBySourceResponse {
  windowHours: number;
  windowStart: string;
  windowEnd: string;
  buckets: UsageBySourceBucket[];
}

/**
 * One endpoint+method's request/latency rollup from the API-key usage log
 * (ApiKeyUsageLog). Request counts and latency only - this collection carries no
 * credits/COGS/feature, so this section must stay distinct from the UsageEvent
 * (COGS/credits) cuts and never imply COGS-per-endpoint.
 */
export interface IEndpointUsageBucket {
  endpoint: string;
  method: string;
  requests: number;
  avgResponseTimeMs: number;
  p95ResponseTimeMs: number;
  /** Fraction 0..1 of requests with statusCode >= 400. */
  errorRate: number;
}

/** Endpoint request count for one UTC day (over-time chart point). */
export interface IEndpointUsageDay {
  day: string; // YYYY-MM-DD (UTC)
  requests: number;
}

/**
 * Endpoint-level platform usage from ApiKeyUsageLog. This collection logs only
 * API-key-authed requests and has a 90-day TTL, so windows beyond 90d degrade to
 * credit/feature (UsageEvent) data only.
 */
export interface IPlatformEndpointUsage {
  byEndpoint: IEndpointUsageBucket[];
  overTime: IEndpointUsageDay[];
}

/**
 * One API key's observed traffic against a set of routes, from ApiKeyUsageLog.
 * The join key is `keyId`, which is the UserApiKey document id (set by
 * userApiKeyService/validate.ts).
 */
export interface IApiKeyEndpointTraffic {
  keyId: string;
  userId: string;
  requests: number;
  lastUsed: Date;
}

/**
 * What the scope gate WOULD decide for one key if a set of `requiredScopes`
 * were declared on the routes it has been calling.
 *
 * `outcome` mirrors ScopeGateDecision (packages/server-utils/src/middlewares/apiKeyScopeGate.ts)
 * and is produced by calling that module's `decideScopeGate` - never by
 * reimplementing its rules here. A preflight that drifts from the runtime gate
 * reports a confidently wrong re-mint list, which is worse than no preflight.
 */
export interface IApiKeyScopePreflightRow extends IApiKeyEndpointTraffic {
  /** Scopes the key was actually minted with. */
  heldScopes: string[];
  /** 'deny' = 403s on enforcement. 'stagedAllow' = only surviving via staging. */
  outcome: 'allow' | 'stagedAllow' | 'deny';
}

/**
 * What a preflight run did and did not actually look at. An empty row list only
 * licenses enforcing in one step when BOTH hold: the window covered the full
 * logged history, and no part of the prefix is served by a router that does not
 * write ApiKeyUsageLog. Either one alone turns "nobody breaks" into a guess.
 */
export interface IApiKeyScopePreflightCoverage {
  /** True only when the window covered ApiKeyUsageLog's full 90-day TTL. */
  fullWindow: boolean;
  /**
   * Unlogged surfaces overlapping the prefix. API-key traffic to these is
   * authenticated by `verifyApiKey`, which writes no usage log, so it is
   * invisible to this tool no matter how busy the routes are.
   */
  unloggedPrefixes: string[];
}

/**
 * Result of a scope-enforcement preflight: who breaks if these scopes are
 * declared on these routes.
 */
export interface IApiKeyScopePreflight {
  endpointPrefix: string;
  requiredScopes: string[];
  /** Days of history examined. ApiKeyUsageLog's TTL caps real coverage at 90. */
  windowDays: number;
  /** Scopes currently staged, so a stagedAllow row is explicable. */
  stagedScopes: string[];
  /** Every key seen on these routes in the window, worst outcome first. */
  rows: IApiKeyScopePreflightRow[];
  /** True when the row cap was hit, so the caller knows the list is partial. */
  truncated: boolean;
  /** What this run could and could not see. Read before acting on zero rows. */
  coverage: IApiKeyScopePreflightCoverage;
}

/** One key on the admin legacy-key list (GET /api/admin/api-keys/legacy). */
export interface IAdminLegacyApiKeyRow {
  keyId: string;
  name: string;
  keyPrefix: string;
  userId: string;
  /** Absent when the owner account no longer exists. */
  ownerEmail?: string;
  ownerName?: string;
  createdAt: string;
  lastUsedAt: string;
}

/**
 * Recently used legacy API keys and their owners: who still has to move to a scoped key
 * before legacy access ends. Paged server-side, most recently used first.
 */
export interface IAdminLegacyApiKeys {
  rows: IAdminLegacyApiKeyRow[];
  page: number;
  limit: number;
  /** Matching keys across every page. */
  total: number;
  /** Distinct owners of the matching keys across every page. */
  ownerCount: number;
  /** Only keys used within this many days are listed. */
  usedWithinDays: number;
  /** The legacy window's dates (ISO); `null` until set. */
  cutoff: string | null;
  endsAt: string | null;
}

/**
 * The client signal a request carries: User-Agent, then x-b4m-client. Header names are matched
 * case-insensitively. The `b4m-mcp/` prefix is matched on this same value ({@link parseMcpClient}).
 * Source attribution and per-client rate limiting both read this, so the two cannot disagree about
 * which client made a request.
 */
export function resolveRequestClient(headers: Record<string, string | undefined>): string | undefined {
  const lookup = (name: string): string | undefined => {
    const lower = name.toLowerCase();
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === lower) return headers[key];
    }
    return undefined;
  };
  return lookup('user-agent') ?? lookup('x-b4m-client');
}

/** Caller-controlled and persisted, so only a short token is kept as the MCP host name. */
export const MCP_CLIENT_NAME = /^[A-Za-z0-9._-]{1,32}$/;
export const MCP_UNKNOWN_CLIENT = 'unknown';

/** How a hosted MCP call ended, stamped on its ApiKeyUsageLog row (pages/api/mcp/index.ts). */
export const MCP_CALL_OUTCOMES = ['ok', 'needs_confirmation', 'pending', 'tool_error', 'protocol_error'] as const;
export type McpCallOutcome = (typeof MCP_CALL_OUTCOMES)[number];

/** Why a hosted MCP call failed; `tool_refusal` is a tool error with no failing route behind it. */
export const MCP_ERROR_CAUSES = [
  'missing_scope',
  'unauthorized',
  'not_found',
  'conflict',
  'invalid',
  'rate_limited',
  'upstream',
  'tool_refusal',
] as const;
export type McpErrorCause = (typeof MCP_ERROR_CAUSES)[number];

const MCP_USER_AGENT = /^b4m-mcp\/([^/]*)(?:\/(\S*))?$/i;

/**
 * Parses a `b4m-mcp/<client>/<version>` client signal. A malformed client name becomes `unknown`
 * (the request is still MCP); a malformed version is dropped. Attribution only, never an auth input.
 */
export function parseMcpClient(
  headers: Record<string, string | undefined>
): { client: string; version?: string } | undefined {
  const match = MCP_USER_AGENT.exec(resolveRequestClient(headers) ?? '');
  if (!match) return undefined;
  const client = MCP_CLIENT_NAME.test(match[1]) ? match[1] : MCP_UNKNOWN_CLIENT;
  return match[2] && CLIENT_VERSION.test(match[2]) ? { client, version: match[2] } : { client };
}

/**
 * First-party HTTP client attribution, not an authorization signal. Only new
 * writes use this classifier; stored source values are never inferred again.
 */
export function resolveApiCompletionSource(headers: Record<string, string | undefined>): ApiKeyCompletionSource {
  if (parseMcpClient(headers)) return 'mcp';
  const client = resolveRequestClient(headers) ?? '';
  if (/^b4m-desktop\/\S+$/i.test(client)) return 'desktop';
  return /^b4m-cli\//i.test(client) ? 'cli' : 'api';
}

/**
 * The first-party surfaces recorded per user on `IUser.clientUsage`. A subset of
 * {@link CompletionSource}: `agent` and `system` are never a person using a client.
 */
export const CLIENT_SURFACES = ['web', 'desktop', 'cli', 'mcp', 'api'] as const satisfies readonly CompletionSource[];

export type ClientSurface = (typeof CLIENT_SURFACES)[number];

export interface ClientSurfaceSignal {
  surface: ClientSurface;
  /** The `<ver>` of a `b4m-desktop/<ver>`, `b4m-cli/<ver>` or `b4m-mcp/<client>/<ver>` client, when well-formed. */
  version?: string;
}

const FIRST_PARTY_CLIENT = /^b4m-(desktop|cli)\/(\S+)$/i;
// Caller-controlled and persisted, so only a short semver-ish token is kept.
const CLIENT_VERSION = /^[\w.+-]{1,32}$/;

/**
 * Which surface an authenticated request came from. Same caller-controlled signal as
 * {@link resolveApiCompletionSource}, so it is attribution only, never an authorization input.
 * A first-party client header wins; otherwise a delegated credential (API key, OAuth token) is
 * `api` and a session cookie is `web`.
 */
export function resolveClientSurface(
  headers: Record<string, string | undefined>,
  options: { delegatedCredential: boolean }
): ClientSurfaceSignal {
  const mcp = parseMcpClient(headers);
  if (mcp) return mcp.version ? { surface: 'mcp', version: mcp.version } : { surface: 'mcp' };
  const match = FIRST_PARTY_CLIENT.exec(resolveRequestClient(headers) ?? '');
  if (match) {
    const surface = match[1].toLowerCase() as 'desktop' | 'cli';
    return CLIENT_VERSION.test(match[2]) ? { surface, version: match[2] } : { surface };
  }
  return { surface: options.delegatedCredential ? 'api' : 'web' };
}
