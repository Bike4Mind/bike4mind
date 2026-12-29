/**
 * POST /api/mcp (also /mcp, via the rewrite in next.config.mjs) - the hosted Bike4Mind MCP server: the shared
 * @bike4mind/mcp-server tools over streamable HTTP with JSON responses. Stateless: each request builds its own
 * server and transport. Takes only an MCP key, or a personal key confined to one of MCP_ROUTE_CONFINED_SCOPE_FAMILIES,
 * as a Bearer token (server/mcp/hosted/credential.ts); each tool call
 * runs its route in-process with that key (server/mcp/hosted/inProcessTransport.ts). A request with no credential
 * can initialize (or, on 2026-07-28, discover), list tools and call the `about` tools (keylessHandler); any other
 * keyless tool call gets key guidance as a tool error. On 2026-07-28 a client declaring the MCP Tasks extension gets
 * a task for a job-starting tool call, polled with tasks/get under its key.
 */
import type { Request, Response } from 'express';
import {
  API_KEY_EXPIRED_ERROR_CODE,
  ApiKeyScope,
  isMcpConnectorRequestableScope,
  TooManyRequestsError,
} from '@bike4mind/common';
import { z } from 'zod';
import {
  ALL_TOOLS,
  createJobTasksExtension,
  hiddenTools,
  parseToolsets,
  registerBike4MindPrompts,
  registerBike4MindResources,
  registerBike4MindTools,
  UnknownToolsetError,
  WAIT_BUDGET_SECONDS,
  type ToolContext,
} from '@bike4mind/mcp-server';
import {
  createMcpHandler,
  isLegacyRequest,
  McpServer,
  WebStandardStreamableHTTPServerTransport,
} from '@modelcontextprotocol/server';
import { resolveDocOrigin } from '@bike4mind/server-utils/services/publish/viewerSecurity';
import { resolveRequestMcpClient } from '@bike4mind/server-utils/utils/resolveRequestUsageSource';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import { recordRequestFeatureUsed } from '@bike4mind/server-utils/analytics/featureUsed';
import { narrowKeyToNonSpending } from '@bike4mind/server-utils/utils/apiKeyNonSpendingScopes';
import { baseApi } from '@server/middlewares/baseApi';
import { checkBlockedIP } from '@server/middlewares/checkBlockedIP';
import {
  chainRefusalMessage,
  CREDENTIAL_MESSAGES,
  isKeylessRequest,
  screenCredential,
  screenKey,
} from '@server/mcp/hosted/credential';
import { createInProcessTransport, dispatchUserAgent } from '@server/mcp/hosted/inProcessTransport';
import { createHostedBlobs, configuredOrigin } from '@server/mcp/hosted/blobs';
import { classifyToolCall, traceDispatch, type DispatchTrace } from '@server/mcp/hosted/usageOutcome';
import { acquireToolCallSlot, chargeHandshake, MCP_MAX_IN_FLIGHT } from '@server/mcp/hosted/inFlight';
import { mcpAuthChallenge, mcpInsufficientScopeChallenge } from '@server/auth/mcpConnector/resource';

const MAX_BODY_BYTES = 6 * 1024 * 1024;

// Per client IP. A stateless client sends initialize and the initialized notification ahead of each call.
export const MCP_KEYLESS_REQUESTS_PER_MINUTE = 120;

/**
 * MCP_API_KEY_SCOPES plus MCP_ROUTE_CONFINED_SCOPE_FAMILIES, spelled out because the scope ledger
 * (scripts/apiKeyScopeRoutes.ts) reads members literally. The route test pins it equal to those two.
 */
export const MCP_ROUTE_SCOPES = [
  ApiKeyScope.ME_READ,
  ApiKeyScope.READ_NOTEBOOKS,
  ApiKeyScope.READ_FILES,
  ApiKeyScope.DATALAKE_READ,
  ApiKeyScope.DATALAKE_QUERY,
  ApiKeyScope.ARTIFACTS_PUBLISH,
  ApiKeyScope.FUNCTIONS_INVOKE,
  ApiKeyScope.FUNCTIONS_AUTHOR,
  ApiKeyScope.AI_CHAT,
  ApiKeyScope.AI_GENERATE,
  ApiKeyScope.SKILLS_WRITE,
  ApiKeyScope.WRITE_NOTEBOOKS,
  ApiKeyScope.WRITE_FILES,
  ApiKeyScope.READ_PROJECTS,
  ApiKeyScope.WRITE_PROJECTS,
  ApiKeyScope.DATALAKE_WRITE,
  ApiKeyScope.READ_AGENTS,
  ApiKeyScope.BOB_READ,
  ApiKeyScope.BOB_RUN,
  ApiKeyScope.EMAIL_CAMPAIGNS_WRITE,
];

const SERVER_INFO = { name: 'bike4mind', version: '1.0.0' };
const ExpiredKeyRefusalSchema = z.object({
  errorCode: z.literal(API_KEY_EXPIRED_ERROR_CODE),
  renewal: z.object({ renew_url: z.url({ protocol: /^https?$/ }) }).optional(),
});
type ExpiredKeyRefusal = z.infer<typeof ExpiredKeyRefusalSchema>;

/**
 * The transport reads only these; the credential and any session id stay out of it. 2026-07-28 requests must carry
 * Mcp-Method and Mcp-Name to match their body, or the SDK refuses them.
 */
const FORWARDED_HEADERS = ['accept', 'content-type', 'mcp-protocol-version', 'mcp-method', 'mcp-name'];

const TOOL_NAMES = new Set(ALL_TOOLS.map(t => t.name));
const LIVE_ARTIFACT_TOOL_NAMES = new Set(ALL_TOOLS.filter(t => t.toolset === 'live_artifacts').map(t => t.name));
const KEYLESS_TOOL_NAMES = new Set(ALL_TOOLS.filter(t => t.toolset === 'about' && t.scope === null).map(t => t.name));

type RpcMessage = { method?: unknown; id?: unknown; params?: { name?: unknown; arguments?: unknown } };

const message = (req: Pick<Request, 'body'>): RpcMessage =>
  req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? (req.body as RpcMessage) : {};

// Same exemption as pages/api/mcp/functions.ts: a stateless client sends these ahead of every tool call.
// server/discover is the 2026-07-28 equivalent: that protocol has no initialize.
const HANDSHAKE_METHODS = new Set(['initialize', 'notifications/initialized', 'server/discover']);
const isHandshake = (req: Pick<Request, 'body'>) => {
  const { method } = message(req);
  return typeof method === 'string' && HANDSHAKE_METHODS.has(method);
};
const isToolCall = (req: Pick<Request, 'body'>) => message(req).method === 'tools/call';
// The Tasks extension (2026-07-28): each one polls or stops a job under the caller's key.
const TASK_METHODS = new Set(['tasks/get', 'tasks/cancel']);
const isTaskCall = (req: Pick<Request, 'body'>) => TASK_METHODS.has(message(req).method as string);
// Methods that dispatch routes in-process, so each holds an in-flight slot while it runs.
const DISPATCHING_METHODS = new Set(['tools/call', 'resources/list', 'resources/read', ...TASK_METHODS]);
const isDispatching = (req: Pick<Request, 'body'>) => DISPATCHING_METHODS.has(message(req).method as string);

/** A JSON-RPC tool result carrying `text` as an error, as McpServer answers its own tool failures. */
const toolErrorBody = (req: Pick<Request, 'body'>, text: string) => ({
  jsonrpc: '2.0',
  id: message(req).id ?? null,
  result: { content: [{ type: 'text', text }], isError: true },
});

/**
 * Answers a credential refusal with a 401 and the Bearer challenge, on every method. The challenge names the RFC 9728
 * metadata, so an MCP client that supports OAuth starts sign-in from it.
 */
function refuse(
  req: Request,
  res: Response,
  text: string,
  send: (body: unknown) => unknown = b => res.json(b),
  expiry?: ExpiredKeyRefusal
) {
  res.status(401);
  if (!res.headersSent) res.setHeader('WWW-Authenticate', mcpAuthChallenge());
  return send({ ...expiry, error: text, ...(req.requestId ? { request_id: req.requestId } : {}) });
}

function toWebRequest(req: Request): globalThis.Request {
  const headers = new Headers();
  for (const name of FORWARDED_HEADERS) {
    const value = req.headers[name];
    if (typeof value === 'string') headers.set(name, value);
  }
  return new globalThis.Request(`http://localhost${req.url ?? '/api/mcp'}`, { method: 'POST', headers });
}

const baseUrl = (req: Request) => resolveDocOrigin(req.headers.host, req.headers['x-forwarded-proto']);

/**
 * For a connector grant calling a tool its scopes hide, the scope set a step-up authorization should ask for: the
 * grant's scopes plus the tool's. Null for an API key (which keeps the unknown-tool answer), for a tool whose scope
 * no connector may request, and for a paid scope on a grant whose account lacks paid standing or whose client
 * registration is unverified: consent would refuse or narrow it away.
 */
function stepUpScopes(req: Request, toolsets: ToolContext['toolsets']): string[] | null {
  const info = req.apiKeyInfo;
  const name = message(req).params?.name;
  if (info?.credentialKind !== 'connector' || !isToolCall(req) || typeof name !== 'string') return null;
  const tool = hiddenTools({ toolsets, scopes: info.scopes }).find(t => t.name === name);
  if (!tool?.scope || !isMcpConnectorRequestableScope(tool.scope)) return null;
  if (info.nonSpending && narrowKeyToNonSpending([tool.scope]).paidScopes.length > 0) return null;
  return [...new Set([...info.scopes, tool.scope])];
}

/** Parses `?toolsets=`, answering 400 for an unknown one (then returns undefined). */
function requestToolsets(req: Request, res: Response): ToolContext['toolsets'] | undefined {
  try {
    return parseToolsets(req.query.toolsets as string | string[] | undefined);
  } catch (error) {
    if (!(error instanceof UnknownToolsetError)) throw error;
    res.status(400).json({ error: error.message });
    return undefined;
  }
}

/**
 * Answers one MCP message with a fresh server holding the tools `scopes` and `toolsets` allow, then closes it and
 * runs `release` (an in-flight slot) whatever happens. A keyless server gets no resources or prompts: listing
 * notebooks would run an authenticated route with no credential. A 2025-era message is served as before, with JSON
 * responses; a 2026-07-28 one goes through the SDK's per-request handler, whose server also serves MCP Tasks.
 */
async function serve(
  req: Request,
  res: Response,
  {
    scopes,
    exposureCeiling,
    credentialExpiresAt,
    toolsets,
    release,
    keyless = false,
  }: Pick<ToolContext, 'scopes' | 'toolsets' | 'credentialExpiresAt'> &
    Partial<Pick<ToolContext, 'exposureCeiling'>> & { release?: () => Promise<void>; keyless?: boolean }
) {
  let server: McpServer | undefined;
  const trace: DispatchTrace = {};
  try {
    const signal = AbortSignal.timeout(WAIT_BUDGET_SECONDS.http * 1000);
    const ctx = {
      transport: createInProcessTransport({
        outer: req,
        signal,
        mcpClient: resolveRequestMcpClient(req),
        logger: req.logger,
        onDispatch: (request, answer) => traceDispatch(trace, request, answer),
      }),
      kind: 'http',
      // Transfers are allowed to the configured origin only: the Host header picks links, never where bytes go.
      blobs: createHostedBlobs(configuredOrigin()),
      signal,
      scopes,
      exposureCeiling,
      credentialExpiresAt,
      toolsets,
      waitBudgetSeconds: WAIT_BUDGET_SECONDS.http,
      baseUrl: baseUrl(req),
    } satisfies ToolContext;
    const build = (era: 'legacy' | 'modern') => {
      server = new McpServer(SERVER_INFO, { extensions: era === 'modern' ? [createJobTasksExtension(ctx)] : [] });
      registerBike4MindTools(server, ctx);
      if (!keyless) {
        registerBike4MindResources(server, ctx);
        registerBike4MindPrompts(server, ctx);
      }
      // Both hosted transports close after each request, so advertise only the registered list operations.
      const { tools, prompts, resources } = server.server.getCapabilities();
      server.server.registerCapabilities({
        ...(tools && { tools: { listChanged: false } }),
        ...(prompts && { prompts: { listChanged: false } }),
        ...(resources && { resources: { listChanged: false, subscribe: false } }),
      });
      return server;
    };

    const request = toWebRequest(req);
    let answer: globalThis.Response;
    if (await isLegacyRequest(request, req.body)) {
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      await build('legacy').connect(transport);
      answer = await transport.handleRequest(request, { parsedBody: req.body });
    } else {
      // Mid-call notifications are dropped, as with enableJsonResponse on the 2025 leg.
      const modern = createMcpHandler(() => build('modern'), {
        legacy: 'reject',
        responseMode: 'json',
        onerror: error => req.logger.warn('MCP 2026-07-28 handler error', { error }),
        logger: {
          debug: (...args: unknown[]) => req.logger.debug('MCP SDK', { args }),
          // The json-mode notice is logged on every handler construction, so it is expected noise.
          warn: (...args: unknown[]) =>
            String(args[0]).startsWith("responseMode: 'json'")
              ? undefined
              : req.logger.warn('MCP SDK warning', { args }),
        },
      });
      try {
        answer = await modern.fetch(request, { parsedBody: req.body });
      } finally {
        await modern.close();
      }
    }
    answer.headers.forEach((value, name) => res.setHeader(name, value));
    const body = await answer.text();
    // Keyless calls write no usage row; req.mcpTool is set only on the keyed path.
    if (isToolCall(req) && req.mcpTool) {
      const usage = classifyToolCall(body, {
        args: message(req).params?.arguments,
        trace,
        liveArtifact: LIVE_ARTIFACT_TOOL_NAMES.has(req.mcpTool),
        scopeHidden: hiddenTools({ toolsets, scopes }).some(t => t.name === req.mcpTool),
      });
      req.mcpOutcome = usage.outcome;
      req.mcpErrorCause = usage.cause;
      req.mcpPage = usage.page;
      if (usage.outcome === 'ok') await recordRequestFeatureUsed(req, 'api_request');
    }
    res.status(answer.status);
    return body ? res.send(body) : res.end();
  } finally {
    try {
      await server?.close();
    } finally {
      await release?.().catch(error => req.logger.warn('Failed to release an MCP in-flight slot', { error }));
    }
  }
}

/**
 * No credential: discovery and the `about` tools, with every tool listed unfiltered so a client sees what a key
 * unlocks. Any other tool call is a 401 whose challenge points at the protected-resource metadata, which starts an
 * OAuth sign-in in a client that supports it. No account is looked up and nothing is charged; the limiter counts per
 * client IP.
 */
const keylessHandler = baseApi({ auth: false, allowedMethods: ['POST'], maxBodySize: MAX_BODY_BYTES })
  .use(checkBlockedIP({ surface: 'app' }))
  .use(rateLimit({ limit: MCP_KEYLESS_REQUESTS_PER_MINUTE, windowMs: 60_000, bucket: 'POST /api/mcp keyless' }))
  .post(async (req, res) => {
    const toolsets = requestToolsets(req, res);
    if (!toolsets) return;
    const name = message(req).params?.name;
    if (isToolCall(req) && !(typeof name === 'string' && KEYLESS_TOOL_NAMES.has(name))) {
      return refuse(req, res, CREDENTIAL_MESSAGES.keylessToolCall(baseUrl(req)));
    }
    return serve(req, res, { scopes: 'all', toolsets, keyless: true });
  });

// The route's own res.json, kept for refusals that must not pass back through the rewording override below.
const routeJson = new WeakMap<Response, Response['json']>();

const handler = baseApi({
  // Any one MCP scope: a confined key is refused on a route that names none of its scopes.
  requiredScopes: MCP_ROUTE_SCOPES,
  allowedMethods: ['POST'],
  maxBodySize: MAX_BODY_BYTES,
  skipApiKeyRateLimit: isHandshake,
  authChallenge: mcpAuthChallenge,
  acceptConnectorTokens: true,
})
  .use(async (req, res, next) => {
    const refusal = screenKey(req.apiKeyInfo);
    if (refusal) return refuse(req, res, refusal, routeJson.get(res));
    if (isHandshake(req)) {
      const retryAfter = await chargeHandshake(req.apiKeyInfo!.keyId, req.apiKeyInfo!.rateLimit.requestsPerMinute);
      if (retryAfter !== null) {
        res.setHeader('Retry-After', retryAfter);
        throw new TooManyRequestsError(`Too many MCP handshakes for this key. Try again in ${retryAfter} seconds.`);
      }
    }
    return next();
  })
  .post(async (req, res) => {
    // The 2025-06-18 protocol dropped batching; one message per request keeps the limiter's count honest.
    if (Array.isArray(req.body)) {
      return res
        .status(400)
        .json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Send one message per request.' } });
    }

    const toolsets = requestToolsets(req, res);
    if (!toolsets) return;

    // Before any slot is taken: the call never runs, and the challenge sends the client to re-consent (MCP step-up).
    const stepUp = stepUpScopes(req, toolsets);
    if (stepUp) {
      req.mcpOutcome = 'protocol_error';
      req.mcpErrorCause = 'missing_scope';
      res.setHeader('WWW-Authenticate', mcpInsufficientScopeChallenge(stepUp));
      return res.status(403).json({
        jsonrpc: '2.0',
        id: message(req).id ?? null,
        error: {
          code: -32000,
          message: 'This connector needs more permissions for this tool. Reconnect to grant them.',
        },
      });
    }

    let release: (() => Promise<void>) | undefined;
    if (isDispatching(req)) {
      release = (await acquireToolCallSlot(req.apiKeyInfo!.keyId)) ?? undefined;
      const busy = `This key already has ${MCP_MAX_IN_FLIGHT} calls running. Retry when one finishes.`;
      // No tool name on this row: the instant refusal would skew the tool's latency.
      if (!release && isToolCall(req)) {
        req.mcpOutcome = 'protocol_error';
        req.mcpErrorCause = 'rate_limited';
        return res.json(toolErrorBody(req, busy));
      }
      if (!release)
        return res.json({ jsonrpc: '2.0', id: message(req).id ?? null, error: { code: -32000, message: busy } });
    }
    if (isToolCall(req)) {
      const name = message(req).params?.name;
      req.mcpTool = typeof name === 'string' && TOOL_NAMES.has(name) ? name : 'unknown';
    }
    if (isTaskCall(req)) req.mcpTool = message(req).method as string;

    return serve(req, res, {
      scopes: req.apiKeyInfo!.scopes,
      exposureCeiling: req.apiKeyInfo!.exposureCeiling,
      credentialExpiresAt: req.apiKeyInfo!.expiresAt ? new Date(req.apiKeyInfo!.expiresAt).toISOString() : null,
      toolsets,
      release,
    });
  });

/**
 * Sends a keyless request to keylessHandler; otherwise screens the credential before the auth chain runs, and
 * rewords the chain's own credential refusals (an invalid or expired key, or a key holding no MCP scope) into ones
 * that say how to get an MCP key.
 */
export default async function mcpRoute(req: Request, res: Response) {
  // Usage rows for this request and every route it dispatches carry the mcp source and the host's name.
  if (!resolveRequestMcpClient(req)) {
    req.headers['user-agent'] = dispatchUserAgent(req.headers['user-agent']?.split('/')[0]?.trim());
  }

  if (isKeylessRequest(req)) return keylessHandler(req, res);

  const early = screenCredential(req);
  if (early) return refuse(req, res, early);

  const json = res.json.bind(res) as Response['json'];
  routeJson.set(res, json);
  res.json = ((body: unknown) => {
    const scopeRefusal =
      res.statusCode === 403 && !!body && typeof body === 'object' && 'required_scopes' in body && !req.apiKeyInfo;
    if (scopeRefusal) return refuse(req, res, CREDENTIAL_MESSAGES.notMcpKey, json);
    if (res.statusCode === 401) {
      // Preserve only the public expiry contract, never arbitrary authentication error details.
      const expiry = ExpiredKeyRefusalSchema.safeParse(body);
      return refuse(
        req,
        res,
        chainRefusalMessage(req.apiKeyFailureReason),
        json,
        expiry.success ? expiry.data : undefined
      );
    }
    return json(body);
  }) as Response['json'];

  return handler(req, res);
}

export const config = {
  api: {
    externalResolver: true,
    // Must cover MAX_BODY_BYTES, which baseApi checks first.
    bodyParser: { sizeLimit: '6mb' },
  },
};
