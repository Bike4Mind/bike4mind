/**
 * The hosted MCP server's ApiTransport: each tool call runs the route the OPERATIONS map names in this process,
 * through the route's own default export, so its auth, scope gate, validation, per-route limits and usage logging
 * apply as they do over HTTP. Only the operation name picks the route; tool input supplies params, query and body.
 */
import { MCP_CLIENT_NAME } from '@bike4mind/common';
import type { Logger } from '@bike4mind/observability';
import { OPERATIONS, type ApiTransport, type TransportRequest, type TransportResponse } from '@bike4mind/mcp-server';
import { markInProcessDispatch } from './dispatchMarker';
import { buildDispatchRequest, buildDispatchResponse, type DispatchResult, type OuterRequest } from './dispatchShim';
import {
  OPERATION_HANDLERS,
  resolveRouteLoader,
  routeBodyLimit,
  type HandlerEntry,
  type RouteLoader,
} from './operationHandlers';

export interface InProcessTransportOptions {
  /** The authenticated outer MCP request; its credential and CDN headers are carried to each dispatched route. */
  outer: OuterRequest;
  /** Aborts every dispatch still running, e.g. at the hosted wait budget. */
  signal: AbortSignal;
  /** MCP host name for usage attribution; anything outside MCP_CLIENT_NAME becomes `hosted`. */
  mcpClient?: string;
  /** Where a route that fails to load or throws is logged; the tool only sees a generic 500. */
  logger?: Pick<Logger, 'error'>;
  /**
   * Sees each dispatch's request and answer (null when it threw, as at the wait budget's abort), so the outer usage
   * row can name the page a call acted on and why it failed. See usageOutcome.ts traceDispatch.
   */
  onDispatch?: (request: TransportRequest, answer: Pick<TransportResponse, 'status' | 'json'> | null) => void;
  /** Test seam; defaults to OPERATION_HANDLERS. */
  handlers?: Partial<Record<keyof typeof OPERATIONS, HandlerEntry>>;
  /** Test seam for the add-on routes an OPTIONAL_ROUTE entry resolves through; defaults to the generated map. */
  optionalRoutes?: Readonly<Record<string, RouteLoader>>;
}

/** `b4m-mcp/<client>` marks each dispatched request as MCP traffic, so usage and spend carry the `mcp` source. */
export function dispatchUserAgent(mcpClient: string | undefined): string {
  return `b4m-mcp/${mcpClient && MCP_CLIENT_NAME.test(mcpClient) ? mcpClient : 'hosted'}`;
}

function mapResult({ status, headers, bytes }: DispatchResult): TransportResponse {
  const base = { status, headers };
  // Reported, never followed, as the ApiTransport contract says.
  if (status >= 300 && status < 400 && headers.location) return { ...base, redirect: headers.location };
  if (bytes.length === 0) return base;
  if (/json/i.test(headers['content-type'] ?? '')) {
    try {
      return { ...base, json: JSON.parse(new TextDecoder().decode(bytes)) };
    } catch {
      // Declared JSON but not parseable: hand back the bytes rather than guess.
    }
  }
  return { ...base, bytes };
}

const jsonError = (status: number, error: string): TransportResponse => ({
  status,
  headers: { 'content-type': 'application/json' },
  json: { error },
});

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('The dispatched request was aborted');
}

export function createInProcessTransport({
  outer,
  signal,
  mcpClient,
  logger,
  onDispatch,
  handlers = OPERATION_HANDLERS,
  optionalRoutes,
}: InProcessTransportOptions): ApiTransport {
  const userAgent = dispatchUserAgent(mcpClient);

  const transport: ApiTransport = {
    async call(operation, request = {}) {
      const def = OPERATIONS[operation];
      const load = resolveRouteLoader(operation, handlers, optionalRoutes);
      if (load === 'pending') return jsonError(501, `${operation} is not available on this server yet.`);
      if (load === 'absent' || load === 'stdio-only') {
        return jsonError(501, `${operation} is not available on this server.`);
      }

      const abort = request.signal ? AbortSignal.any([signal, request.signal]) : signal;
      if (abort.aborted) throw abortError(abort);

      const { params, query, body } = request;
      const req = buildDispatchRequest(outer, { method: def.method, path: def.path, params, query, body }, userAgent);
      markInProcessDispatch(req);
      const { res, done } = buildDispatchResponse(req);
      // An abort while the route module loads rejects `done` before anything awaits it.
      done.catch(() => undefined);

      const onAbort = () => res.destroy();
      abort.addEventListener('abort', onAbort, { once: true });
      try {
        const route = await load();
        // Aborted while the module loaded: the caller already sees a failure, so a mutating route must not run.
        if (abort.aborted) throw abortError(abort);
        // Next's apiResolver enforces each route's own bodyParser.sizeLimit before the route runs.
        const limit = routeBodyLimit(route);
        if (limit !== undefined && Number(req.headers['content-length'] ?? 0) > limit) {
          res.destroy();
          return jsonError(413, 'Request entity too large');
        }
        const handler = route.default as (req: unknown, res: unknown) => unknown;
        // The route's promise can settle before its response does; `done` is the answer unless the route throws.
        const handled = Promise.resolve(handler(req, res)).then(
          () => done,
          (error: unknown) => {
            res.destroy();
            throw error;
          }
        );
        return mapResult(await Promise.race([done, handled]));
      } catch (error) {
        if (abort.aborted) throw abortError(abort);
        // As Next answers a route rejection: the detail goes to the log, never to the caller.
        logger?.error('MCP in-process dispatch failed', { operation, error });
        return jsonError(500, 'Internal server error');
      } finally {
        abort.removeEventListener('abort', onAbort);
      }
    },
  };
  if (!onDispatch) return transport;
  return {
    async call(operation, request = {}) {
      let res: TransportResponse;
      try {
        res = await transport.call(operation, request);
      } catch (error) {
        onDispatch(request, null);
        throw error;
      }
      onDispatch(request, res);
      return res;
    },
  };
}
