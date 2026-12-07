/**
 * POST /api/mcp (also /mcp, via the rewrite in next.config.mjs) - the hosted Bike4Mind MCP server: the shared
 * @bike4mind/mcp-server tools over streamable HTTP with JSON responses. Stateless: each request builds its own
 * server and transport. Takes only an MCP key as a Bearer token (server/mcp/hosted/credential.ts); each tool call
 * runs its route in-process with that key (server/mcp/hosted/inProcessTransport.ts).
 */
import type { Request, Response } from 'express';
import { ApiKeyScope, TooManyRequestsError } from '@bike4mind/common';
import {
  ALL_TOOLS,
  parseToolsets,
  registerBike4MindPrompts,
  registerBike4MindResources,
  registerBike4MindTools,
  UnknownToolsetError,
  WAIT_BUDGET_SECONDS,
  type ToolContext,
} from '@bike4mind/mcp-server';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { resolveDocOrigin } from '@bike4mind/server-utils/services/publish/viewerSecurity';
import { resolveRequestMcpClient } from '@bike4mind/server-utils/utils/resolveRequestUsageSource';
import { baseApi } from '@server/middlewares/baseApi';
import { chainRefusalMessage, CREDENTIAL_MESSAGES, screenCredential, screenKey } from '@server/mcp/hosted/credential';
import { createInProcessTransport, dispatchUserAgent } from '@server/mcp/hosted/inProcessTransport';
import { createHostedBlobs, configuredOrigin } from '@server/mcp/hosted/blobs';
import { acquireToolCallSlot, chargeHandshake, MCP_MAX_IN_FLIGHT } from '@server/mcp/hosted/inFlight';

const MAX_BODY_BYTES = 6 * 1024 * 1024;

/**
 * MCP_API_KEY_SCOPES, spelled out because the scope ledger (scripts/apiKeyScopeRoutes.ts) reads members literally.
 * The route test pins it equal to MCP_API_KEY_SCOPES.
 */
export const MCP_ROUTE_SCOPES = [
  ApiKeyScope.ME_READ,
  ApiKeyScope.READ_NOTEBOOKS,
  ApiKeyScope.READ_FILES,
  ApiKeyScope.ARTIFACTS_PUBLISH,
  ApiKeyScope.FUNCTIONS_INVOKE,
  ApiKeyScope.FUNCTIONS_AUTHOR,
];

const SERVER_INFO = { name: 'bike4mind', version: '1.0.0' };

/** The transport reads only these; the credential and any session id stay out of it. */
const FORWARDED_HEADERS = ['accept', 'content-type', 'mcp-protocol-version'];

const TOOL_NAMES = new Set(ALL_TOOLS.map(t => t.name));

type RpcMessage = { method?: unknown; id?: unknown; params?: { name?: unknown } };

const message = (req: Pick<Request, 'body'>): RpcMessage =>
  req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? (req.body as RpcMessage) : {};

// Same exemption as pages/api/mcp/functions.ts: a stateless client sends these ahead of every tool call.
const HANDSHAKE_METHODS = new Set(['initialize', 'notifications/initialized']);
const isHandshake = (req: Pick<Request, 'body'>) => {
  const { method } = message(req);
  return typeof method === 'string' && HANDSHAKE_METHODS.has(method);
};
const isToolCall = (req: Pick<Request, 'body'>) => message(req).method === 'tools/call';

/** A JSON-RPC tool result carrying `text` as an error, as McpServer answers its own tool failures. */
const toolErrorBody = (req: Pick<Request, 'body'>, text: string) => ({
  jsonrpc: '2.0',
  id: message(req).id ?? null,
  result: { content: [{ type: 'text', text }], isError: true },
});

/**
 * Answers a credential refusal. On `tools/call` it is an HTTP 200 tool error, because MCP clients take any 401 as
 * the start of an OAuth sign-in, which this endpoint does not offer; elsewhere a 401 with the Bearer challenge.
 */
function refuse(req: Request, res: Response, text: string, send: (body: unknown) => unknown = b => res.json(b)) {
  if (isToolCall(req)) {
    res.status(200);
    return send(toolErrorBody(req, text));
  }
  res.status(401);
  if (!res.headersSent) res.setHeader('WWW-Authenticate', 'Bearer');
  return send({ error: text, ...(req.requestId ? { request_id: req.requestId } : {}) });
}

function toWebRequest(req: Request): globalThis.Request {
  const headers = new Headers();
  for (const name of FORWARDED_HEADERS) {
    const value = req.headers[name];
    if (typeof value === 'string') headers.set(name, value);
  }
  return new globalThis.Request(`http://localhost${req.url ?? '/api/mcp'}`, { method: 'POST', headers });
}

// The route's own res.json, kept for refusals that must not pass back through the rewording override below.
const routeJson = new WeakMap<Response, Response['json']>();

const handler = baseApi({
  // Any one MCP scope: a confined key is refused on a route that names none of its scopes.
  requiredScopes: MCP_ROUTE_SCOPES,
  allowedMethods: ['POST'],
  maxBodySize: MAX_BODY_BYTES,
  skipApiKeyRateLimit: isHandshake,
  authChallenge: 'Bearer',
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

    let toolsets: ToolContext['toolsets'];
    try {
      toolsets = parseToolsets(req.query.toolsets as string | string[] | undefined);
    } catch (error) {
      if (error instanceof UnknownToolsetError) return res.status(400).json({ error: error.message });
      throw error;
    }

    let release: (() => Promise<void>) | undefined;
    if (isToolCall(req)) {
      release = (await acquireToolCallSlot(req.apiKeyInfo!.keyId)) ?? undefined;
      // No tool name on this row: the instant refusal would skew the tool's latency.
      if (!release) {
        return res.json(
          toolErrorBody(req, `This key already has ${MCP_MAX_IN_FLIGHT} tool calls running. Retry when one finishes.`)
        );
      }
      const name = message(req).params?.name;
      req.mcpTool = typeof name === 'string' && TOOL_NAMES.has(name) ? name : 'unknown';
    }

    const baseUrl = resolveDocOrigin(req.headers.host, req.headers['x-forwarded-proto']);
    const signal = AbortSignal.timeout(WAIT_BUDGET_SECONDS.http * 1000);
    let server: McpServer | undefined;
    try {
      server = new McpServer(SERVER_INFO);
      const ctx = {
        transport: createInProcessTransport({
          outer: req,
          signal,
          mcpClient: resolveRequestMcpClient(req),
          logger: req.logger,
        }),
        kind: 'http',
        // Transfers are allowed to the configured origin only: the Host header picks links, never where bytes go.
        blobs: createHostedBlobs(configuredOrigin()),
        signal,
        scopes: req.apiKeyInfo!.scopes,
        exposureCeiling: req.apiKeyInfo!.exposureCeiling,
        credentialExpiresAt: req.apiKeyInfo!.expiresAt ? new Date(req.apiKeyInfo!.expiresAt).toISOString() : null,
        toolsets,
        waitBudgetSeconds: WAIT_BUDGET_SECONDS.http,
        baseUrl,
      } satisfies ToolContext;
      registerBike4MindTools(server, ctx);
      registerBike4MindPrompts(server, ctx);
      registerBike4MindResources(server, ctx);
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      await server.connect(transport);
      const answer = await transport.handleRequest(toWebRequest(req), { parsedBody: req.body });
      answer.headers.forEach((value, name) => res.setHeader(name, value));
      const body = await answer.text();
      res.status(answer.status);
      return body ? res.send(body) : res.end();
    } finally {
      try {
        await server?.close();
      } finally {
        await release?.().catch(error => req.logger.warn('Failed to release an MCP in-flight slot', { error }));
      }
    }
  });

/**
 * Screens the credential before the auth chain runs, and rewords the chain's own credential refusals (an invalid
 * or expired key, or a key holding no MCP scope) into ones that say how to get an MCP key.
 */
export default async function mcpRoute(req: Request, res: Response) {
  const early = screenCredential(req);
  if (early) return refuse(req, res, early);

  // Usage rows for this request and every route it dispatches carry the mcp source and the host's name.
  if (!resolveRequestMcpClient(req)) {
    req.headers['user-agent'] = dispatchUserAgent(req.headers['user-agent']?.split('/')[0]?.trim());
  }

  const json = res.json.bind(res) as Response['json'];
  routeJson.set(res, json);
  res.json = ((body: unknown) => {
    const scopeRefusal =
      res.statusCode === 403 && !!body && typeof body === 'object' && 'required_scopes' in body && !req.apiKeyInfo;
    if (scopeRefusal) return refuse(req, res, CREDENTIAL_MESSAGES.notMcpKey, json);
    if (res.statusCode === 401) return refuse(req, res, chainRefusalMessage(req.apiKeyFailureReason), json);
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
