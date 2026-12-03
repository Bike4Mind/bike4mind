/**
 * The hosted MCP server's ApiTransport: each tool call runs the route the OPERATIONS map names in this process,
 * through the route's own default export, so its auth, scope gate, validation, per-route limits and usage logging
 * apply as they do over HTTP. Only the operation name picks the route; tool input supplies params, query and body.
 */
import { MCP_CLIENT_NAME } from '@bike4mind/common';
import { OPERATIONS, type ApiTransport, type TransportResponse } from '@bike4mind/mcp-server';
import { markInProcessDispatch } from './dispatchMarker';
import { buildDispatchRequest, buildDispatchResponse, type DispatchResult, type OuterRequest } from './dispatchShim';
import { OPERATION_HANDLERS, type RouteLoader } from './operationHandlers';

export interface InProcessTransportOptions {
  /** The authenticated outer MCP request; its credential and CDN headers are carried to each dispatched route. */
  outer: OuterRequest;
  /** Aborts every dispatch still running, e.g. at the hosted wait budget. */
  signal: AbortSignal;
  /** MCP host name for usage attribution; anything outside MCP_CLIENT_NAME becomes `hosted`. */
  mcpClient?: string;
  /** Test seam; defaults to OPERATION_HANDLERS. */
  handlers?: Partial<Record<keyof typeof OPERATIONS, RouteLoader | null>>;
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

const notDispatchable = (message: string): TransportResponse => ({
  status: 501,
  headers: { 'content-type': 'application/json' },
  json: { error: message },
});

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('The dispatched request was aborted');
}

export function createInProcessTransport({
  outer,
  signal,
  mcpClient,
  handlers = OPERATION_HANDLERS,
}: InProcessTransportOptions): ApiTransport {
  const userAgent = dispatchUserAgent(mcpClient);

  return {
    async call(operation, request = {}) {
      const def = OPERATIONS[operation];
      const load = handlers[operation];
      if (!load) return notDispatchable(`${operation} is not available on this server yet.`);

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
        const handler = (await load()).default as (req: unknown, res: unknown) => unknown;
        // Aborted while the module loaded: the caller already sees a failure, so a mutating route must not run.
        if (abort.aborted) throw abortError(abort);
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
        throw error;
      } finally {
        abort.removeEventListener('abort', onAbort);
      }
    },
  };
}
