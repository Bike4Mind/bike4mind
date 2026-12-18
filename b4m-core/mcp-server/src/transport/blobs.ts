import { MCP_INLINE_CONTENT_MAX_BYTES } from '../context';

export interface BlobResponse {
  status: number;
  headers: Record<string, string>;
  bytes: Uint8Array;
}

/**
 * Moves bytes to and from the signed URLs the publish routes hand out: the presigned upload `upload_urls` and the
 * 303 target of `downloadPublishedPageFile`. Those are storage URLs, not routes, so they stay out of OPERATIONS.
 * Every call checks the host first (assertBlobHost); a relative URL resolves against the deployment origin.
 */
export interface BlobClient {
  /** The absolute URL a transfer to `url` would reach, or a BlobHostError; for URLs handed to someone else. */
  resolve(url: string): Promise<string>;
  /** `headers` is for request headers storage honors on a signed GET, such as `Range`. */
  get(url: string, signal?: AbortSignal, headers?: Record<string, string>): Promise<BlobResponse>;
  put(
    url: string,
    init: { headers?: Record<string, string>; body: Uint8Array },
    signal?: AbortSignal
  ): Promise<{ status: number }>;
}

export class BlobHostError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BlobHostError';
  }
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Resolves `url` against `baseUrl` and refuses it unless its origin is `baseUrl`'s or on `allowedOrigins`, it is
 * https (http only for a local host or `baseUrl` itself) and it carries no credentials. Callers pass a configured
 * `baseUrl` (never the request's Host) and `allowedOrigins`, never tool arguments, so a signed URL a route returns
 * can only point at the deployment or its own storage. `'any-https'` drops the origin list for stdio, which cannot
 * know the storage origins and runs on the user's machine against the backend they configured.
 */
export function assertBlobHost(url: string, baseUrl: string, allowedOrigins: AllowedOrigins): URL {
  let parsed: URL;
  try {
    parsed = new URL(url, baseUrl);
  } catch {
    throw new BlobHostError('Refused a transfer URL that does not parse.');
  }
  if (parsed.username || parsed.password) throw new BlobHostError('Refused a transfer URL that carries credentials.');
  const base = new URL(baseUrl).origin;
  // Plain http only to a local host or the configured origin itself (a self-host stack without TLS).
  const plainOk = LOCAL_HOSTS.has(parsed.hostname) || parsed.origin === base;
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && plainOk)) {
    throw new BlobHostError(`Refused a transfer URL over ${parsed.protocol.replace(':', '')}: only https is allowed.`);
  }
  if (allowedOrigins === 'any-https') return parsed;
  const allowed = new Set([base, ...allowedOrigins.filter(Boolean)]);
  if (!allowed.has(parsed.origin)) {
    throw new BlobHostError(`Refused a transfer to ${parsed.host}: not this deployment or its storage.`);
  }
  return parsed;
}

async function readCapped(response: Response, maxBytes: number): Promise<Uint8Array> {
  const declared = Number(response.headers.get('content-length') ?? NaN);
  if (declared > maxBytes) {
    await response.body?.cancel();
    throw new Error(`The file is ${declared} bytes, over the ${maxBytes}-byte limit for one transfer.`);
  }
  if (!response.body) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new Error(`The file is over the ${maxBytes}-byte limit for one transfer.`);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** Exact storage origins, or `'any-https'` (stdio only; see assertBlobHost). */
export type AllowedOrigins = readonly string[] | 'any-https';

export interface FetchBlobsOptions {
  /** Deployment origin; relative URLs (the self-host upload proxy) resolve against it and it is always allowed. */
  baseUrl: string;
  /** Storage origins besides `baseUrl`, e.g. the published-pages bucket's signing origin. Exact origins. */
  allowedOrigins: AllowedOrigins | (() => Promise<readonly string[]>);
  fetch?: typeof fetch;
  /** Largest body either way, in bytes. Defaults to MCP_INLINE_CONTENT_MAX_BYTES. */
  maxBytes?: number;
}

/** A BlobClient over `fetch`. Redirects are refused, so a signed URL cannot bounce the request to another host. */
export function createFetchBlobs({
  baseUrl,
  allowedOrigins,
  fetch: fetchImpl,
  maxBytes = MCP_INLINE_CONTENT_MAX_BYTES,
}: FetchBlobsOptions): BlobClient {
  const doFetch = fetchImpl ?? globalThis.fetch;
  let origins: Promise<AllowedOrigins> | undefined;
  const allowed = () =>
    (origins ??= typeof allowedOrigins === 'function' ? allowedOrigins() : Promise.resolve(allowedOrigins));

  return {
    async resolve(url) {
      return assertBlobHost(url, baseUrl, await allowed()).toString();
    },
    async get(url, signal, headers) {
      const target = assertBlobHost(url, baseUrl, await allowed());
      const response = await doFetch(target, { method: 'GET', headers, redirect: 'error', signal });
      return {
        status: response.status,
        headers: Object.fromEntries(response.headers.entries()),
        bytes: await readCapped(response, maxBytes),
      };
    },
    async put(url, { headers = {}, body }, signal) {
      if (body.byteLength > maxBytes) {
        throw new Error(`The file is ${body.byteLength} bytes, over the ${maxBytes}-byte limit for one transfer.`);
      }
      const target = assertBlobHost(url, baseUrl, await allowed());
      const response = await doFetch(target, { method: 'PUT', headers, body, redirect: 'error', signal });
      await response.body?.cancel();
      return { status: response.status };
    },
  };
}
