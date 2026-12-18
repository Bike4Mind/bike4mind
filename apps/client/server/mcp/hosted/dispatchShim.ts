/**
 * A node:http request/response pair that runs a Next API route in-process, as Next's apiResolver would hand it:
 * `req.query` with the path params merged, `req.cookies`, a pre-parsed `req.body`, and the `status/json/send/redirect`
 * response helpers. The route's whole baseApi chain (auth, scope gate, usage log on `finish`, timing on
 * `finish`/`close`) then runs as it does over HTTP. Used by inProcessTransport.ts.
 */
import { IncomingMessage, ServerResponse, type IncomingHttpHeaders, type OutgoingHttpHeaders } from 'node:http';
import { Writable } from 'node:stream';
import { buildGuardedUrl, type TransportRequest } from '@bike4mind/mcp-server';
import { isSelfHost } from '@bike4mind/server-utils/utils/trustedClientIpHeaders';

export interface OuterRequest {
  headers: IncomingHttpHeaders;
  socket?: { remoteAddress?: string } | null;
}

export interface DispatchTarget extends Pick<TransportRequest, 'params' | 'query' | 'body'> {
  method: string;
  /** Route template, e.g. `/api/v1/published-pages/{public_id}`; never taken from tool input. */
  path: string;
}

export interface DispatchResult {
  status: number;
  headers: Record<string, string>;
  bytes: Uint8Array;
}

/**
 * The only outer headers an inner request carries: the credential, the CDN viewer headers getClientIp and the
 * network lookups read, and what routes use to render their own origin. Everything else is dropped, `x-api-key`
 * included, so the inner request authenticates with exactly the Bearer key the outer route admitted.
 */
const FORWARDED_HEADERS = [
  'authorization',
  'cloudfront-viewer-address',
  'cloudfront-viewer-asn',
  'cloudfront-viewer-country',
  'host',
  'x-forwarded-proto',
] as const;

// Never parsed by the shim: only used to resolve and validate the route path and query.
const PLACEHOLDER_ORIGIN = 'http://in-process.invalid';

type NextRequest = IncomingMessage & {
  query: Record<string, string | string[]>;
  cookies: Record<string, string>;
  body: unknown;
};

type NextResponse = ServerResponse & {
  status(code: number): NextResponse;
  json(body: unknown): void;
  send(body: unknown): void;
  redirect(statusOrUrl: number | string, url?: string): void;
};

function nullSocket(remoteAddress: string | undefined): Writable & { remoteAddress?: string } {
  const socket: Writable & { remoteAddress?: string } = new Writable({
    write(_chunk, _encoding, callback) {
      // Async like a real socket, so `finish` fires after the handler's synchronous writes.
      setImmediate(callback);
    },
  });
  socket.remoteAddress = remoteAddress;
  return socket;
}

/** Throws when a path param could change which route is hit (see buildGuardedUrl). */
export function buildDispatchRequest(outer: OuterRequest, target: DispatchTarget, userAgent: string): NextRequest {
  const url = new URL(buildGuardedUrl(PLACEHOLDER_ORIGIN, target.path, target.params, target.query));

  const headers: IncomingHttpHeaders = {};
  const forwarded = isSelfHost() ? [...FORWARDED_HEADERS, 'x-forwarded-for'] : FORWARDED_HEADERS;
  for (const name of forwarded) {
    const value = outer.headers[name];
    if (typeof value === 'string') headers[name] = value;
  }
  headers['user-agent'] = userAgent;
  const json = target.body === undefined ? undefined : JSON.stringify(target.body);
  if (json !== undefined) {
    headers['content-type'] = 'application/json';
    headers['content-length'] = String(Buffer.byteLength(json));
  }

  const req = new IncomingMessage(nullSocket(outer.socket?.remoteAddress) as never) as NextRequest;
  req.method = target.method;
  req.url = `${url.pathname}${url.search}`;
  req.headers = headers;
  // Next merges the matched route's params over the query string; only the template's names are matched.
  const query: Record<string, string | string[]> = {};
  for (const [key, value] of url.searchParams) {
    const prior = query[key];
    query[key] = prior === undefined ? value : [...(Array.isArray(prior) ? prior : [prior]), value];
  }
  for (const [, name] of target.path.matchAll(/\{(\w+)\}/g)) {
    const value = target.params?.[name];
    if (value !== undefined) query[name] = value;
  }
  req.query = query;
  req.cookies = {};
  req.body = target.body === undefined ? {} : JSON.parse(json!);
  // The stream carries the body too, for a route that reads it raw.
  if (json !== undefined) req.push(json);
  req.push(null);
  return req;
}

function headerRecord(headers: OutgoingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value !== undefined) out[name] = Array.isArray(value) ? value.join(', ') : String(value);
  }
  return out;
}

const toBuffer = (chunk: unknown, encoding: unknown): Buffer =>
  typeof chunk === 'string'
    ? Buffer.from(chunk, typeof encoding === 'string' ? (encoding as BufferEncoding) : 'utf8')
    : Buffer.from(chunk as Uint8Array);

/**
 * A response that records what the route writes. `done` resolves on `finish` with the status, headers and body, and
 * rejects on `close` without `finish` (destroyed or aborted), which still lets baseApi's timing hook log.
 */
export function buildDispatchResponse(req: IncomingMessage): { res: NextResponse; done: Promise<DispatchResult> } {
  const res = new ServerResponse(req) as NextResponse;
  res.assignSocket(req.socket as never);
  const chunks: Buffer[] = [];

  // Node's end(chunk) writes internally, never through res.write, so each chunk is recorded exactly once.
  // Untyped: the overloads cannot be forwarded through one signature.
  const write = ServerResponse.prototype.write as (this: ServerResponse, ...args: unknown[]) => boolean;
  const end = ServerResponse.prototype.end as (this: ServerResponse, ...args: unknown[]) => ServerResponse;
  res.write = function (this: ServerResponse, chunk: unknown, encoding?: unknown, callback?: unknown) {
    if (chunk != null && typeof chunk !== 'function') chunks.push(toBuffer(chunk, encoding));
    return write.call(this, chunk, encoding, callback);
  } as typeof res.write;
  res.end = function (this: ServerResponse, chunk?: unknown, encoding?: unknown, callback?: unknown) {
    if (typeof chunk === 'function') return end.call(this, chunk);
    if (chunk != null) chunks.push(toBuffer(chunk, encoding));
    return end.call(this, typeof encoding === 'function' ? encoding : callback);
  } as typeof res.end;

  // Headers passed to writeHead go straight to the wire, not into getHeaders(); fold them in so they are recorded.
  const writeHead = ServerResponse.prototype.writeHead as (this: ServerResponse, ...args: unknown[]) => ServerResponse;
  res.writeHead = function (this: ServerResponse, status: number, ...rest: unknown[]) {
    const reason = typeof rest[0] === 'string' ? rest.shift() : undefined;
    const headers = rest[0];
    if (Array.isArray(headers)) {
      for (let i = 0; i + 1 < headers.length; i += 2) this.setHeader(String(headers[i]), headers[i + 1]);
    } else if (headers && typeof headers === 'object') {
      for (const [name, value] of Object.entries(headers)) if (value !== undefined) this.setHeader(name, value);
    }
    return reason === undefined ? writeHead.call(this, status) : writeHead.call(this, status, reason);
  } as typeof res.writeHead;

  // The helpers Next's apiResolver installs, with its semantics.
  res.status = code => {
    res.statusCode = code;
    return res;
  };
  res.send = body => {
    if (body === null || body === undefined || res.statusCode === 204 || res.statusCode === 304) {
      res.end();
      return;
    }
    if (Buffer.isBuffer(body) || body instanceof Uint8Array) {
      if (!res.hasHeader('content-type')) res.setHeader('content-type', 'application/octet-stream');
      res.setHeader('content-length', body.byteLength);
      res.end(body);
      return;
    }
    const jsonLike = ['object', 'number', 'boolean'].includes(typeof body);
    const text = jsonLike ? JSON.stringify(body) : String(body);
    if (jsonLike) res.setHeader('content-type', 'application/json; charset=utf-8');
    res.setHeader('content-length', Buffer.byteLength(text));
    res.end(text);
  };
  res.json = body => {
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.send(JSON.stringify(body));
  };
  res.redirect = (statusOrUrl, url) => {
    const [status, location] = typeof statusOrUrl === 'string' ? [307, statusOrUrl] : [statusOrUrl, url ?? '/'];
    res.writeHead(status, { Location: location });
    res.end(location);
  };

  const done = new Promise<DispatchResult>((resolve, reject) => {
    res.once('finish', () =>
      resolve({ status: res.statusCode, headers: headerRecord(res.getHeaders()), bytes: Buffer.concat(chunks) })
    );
    res.once('close', () => {
      if (!res.writableFinished) reject(new Error('The dispatched request closed before it finished'));
    });
  });
  return { res, done };
}
