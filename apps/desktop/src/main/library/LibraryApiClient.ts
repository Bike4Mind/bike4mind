import { isAxiosError, isCancel } from 'axios';
import {
  NotAuthenticatedError,
  SessionChangedError,
  SessionRevokedError,
  type AuthenticatedApiClient,
} from '@bike4mind/client-auth';

/**
 * The signed-in user's library over the app's own session: the public v1 routes the shared MCP
 * toolsets call (b4m-core/mcp-server/src/transport/operations.ts). With a first-party session
 * those routes skip the API-key scope gate and authorize exactly as the web app's own routes do,
 * through the same services (artifactService.get, loadAccessibleFabFile, assertLakeAccess).
 */

const TIMEOUT_MS = { read: 30_000, search: 60_000, download: 60_000 };

export type LibraryFailureKind = 'signed-out' | 'forbidden' | 'not-found' | 'rate-limited' | 'stopped' | 'failed';

/** A library call that did not succeed, already worded for the model. */
export class LibraryApiError extends Error {
  constructor(
    readonly kind: LibraryFailureKind,
    message: string,
    readonly status?: number,
    readonly errorCode?: string
  ) {
    super(message);
    this.name = 'LibraryApiError';
  }
}

export const LIBRARY_SIGNED_OUT =
  'Reading the Bike4Mind library needs a signed-in session. Ask the user to sign in again.';

export interface Page<T> {
  data: T[];
  next_cursor: string | null;
}

export interface DownloadResult {
  status: number;
  bytes: Uint8Array;
  contentRange: string | null;
}

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export class LibraryApiClient {
  constructor(
    private readonly api: Pick<AuthenticatedApiClient, 'get' | 'post' | 'getAxiosInstance'>,
    private readonly fetchImpl: Fetch = (url, init) => fetch(url, init)
  ) {}

  listArtifacts(query: { limit?: number; cursor?: string }, signal?: AbortSignal): Promise<Page<unknown>> {
    return this.page('/api/v1/artifacts', query, signal, 'Listing artifacts');
  }

  searchArtifacts(
    query: { q: string; type?: string; limit?: number; cursor?: string },
    signal?: AbortSignal
  ): Promise<Page<unknown>> {
    return this.page('/api/v1/artifacts/search', query, signal, 'Searching artifacts');
  }

  async getArtifact(id: string, version: number | undefined, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const path =
      version === undefined
        ? `/api/v1/artifacts/${segment(id)}`
        : `/api/v1/artifacts/${segment(id)}/versions/${segment(String(version))}`;
    return this.record(path, undefined, signal, 'Reading the artifact');
  }

  listLakes(
    query: { limit?: number; cursor?: string; public_lakes?: string },
    signal?: AbortSignal
  ): Promise<Page<unknown>> {
    return this.page('/api/v1/data-lakes', query, signal, 'Listing lakes');
  }

  async searchLake(
    lake: string,
    body: { query: string; top_k: number; min_score?: number },
    signal?: AbortSignal
  ): Promise<Record<string, unknown>> {
    const response = await this.call('Searching the lake', () =>
      this.api.post<unknown>(`/api/v1/data-lakes/${segment(lake)}/search`, body, {
        signal,
        timeout: TIMEOUT_MS.search,
      })
    );
    return asRecord(response, 'Searching the lake');
  }

  listFiles(query: { search?: string; limit?: number; cursor?: string }, signal?: AbortSignal): Promise<Page<unknown>> {
    return this.page('/api/v1/files', query, signal, 'Listing files');
  }

  async getFile(id: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    return this.record(`/api/v1/files/${segment(id)}`, undefined, signal, 'Reading the file');
  }

  /**
   * The first `maxBytes` of a signed download URL the server handed back. No account credential is
   * sent: the link is signed. Refused unless https, or plain http to this deployment or a local host.
   */
  async download(url: string, maxBytes: number, signal: AbortSignal): Promise<DownloadResult> {
    const target = this.checkDownloadUrl(url);
    let response: Response;
    try {
      response = await this.fetchImpl(target.toString(), {
        headers: { Range: `bytes=0-${maxBytes - 1}` },
        credentials: 'omit',
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS.download)]),
      });
    } catch (error) {
      if (signal.aborted) throw new LibraryApiError('stopped', 'Stopped before the download finished.');
      const timedOut = error instanceof Error && error.name === 'TimeoutError';
      // The message only: the URL carries the signature.
      throw new LibraryApiError(
        'failed',
        timedOut ? 'Downloading the file ran out of time. Try again.' : 'Downloading the file failed.'
      );
    }
    if (response.status !== 200 && response.status !== 206) {
      await response.body?.cancel().catch(() => undefined);
      throw new LibraryApiError('failed', `Downloading the file failed with HTTP ${response.status}.`, response.status);
    }
    return {
      status: response.status,
      bytes: await readCapped(response, maxBytes),
      contentRange: response.headers.get('content-range'),
    };
  }

  private checkDownloadUrl(url: string): URL {
    const base = this.api.getAxiosInstance().defaults.baseURL;
    let parsed: URL;
    try {
      parsed = new URL(url, base);
    } catch {
      throw new LibraryApiError('failed', 'The server returned a download link that does not parse.');
    }
    if (parsed.username || parsed.password) {
      throw new LibraryApiError('failed', 'Refused a download link that carries credentials.');
    }
    const sameOrigin = base ? parsed.origin === new URL(base).origin : false;
    const plainOk = LOCAL_HOSTS.has(parsed.hostname) || sameOrigin;
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && plainOk)) {
      throw new LibraryApiError('failed', 'Refused a download link that is not https.');
    }
    return parsed;
  }

  private async page(
    path: string,
    query: Record<string, unknown>,
    signal: AbortSignal | undefined,
    action: string
  ): Promise<Page<unknown>> {
    const body = await this.record(path, query, signal, action);
    return {
      data: Array.isArray(body.data) ? body.data : [],
      next_cursor: typeof body.next_cursor === 'string' ? body.next_cursor : null,
    };
  }

  private async record(
    path: string,
    query: Record<string, unknown> | undefined,
    signal: AbortSignal | undefined,
    action: string
  ): Promise<Record<string, unknown>> {
    const params = query ? Object.fromEntries(Object.entries(query).filter(([, value]) => value !== undefined)) : {};
    const response = await this.call(action, () =>
      this.api.get<unknown>(path, { params, signal, timeout: TIMEOUT_MS.read })
    );
    return asRecord(response, action);
  }

  private async call<T>(action: string, send: () => Promise<T>): Promise<T> {
    try {
      return await send();
    } catch (error) {
      throw toLibraryError(error, action);
    }
  }
}

/** One path segment, refusing a value that could change which route is reached. */
function segment(value: string): string {
  if (value === '' || value === '.' || value === '..' || /[/\\?#]|%2f|%5c/i.test(value)) {
    throw new LibraryApiError('not-found', 'That id is not one the library uses.');
  }
  return encodeURIComponent(value);
}

function asRecord(value: unknown, action: string): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  throw new LibraryApiError('failed', `${action} returned a shape this app does not read.`);
}

async function readCapped(response: Response, maxBytes: number): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const room = maxBytes - total;
    chunks.push(value.byteLength > room ? value.subarray(0, room) : value);
    total += Math.min(value.byteLength, room);
    if (total >= maxBytes) {
      // A storage that ignores Range sends the whole file; stop reading once the cap is met.
      await reader.cancel().catch(() => undefined);
      break;
    }
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return bytes;
}

/** Turn any failure into a LibraryApiError, never passing an axios error (or its request config) on. */
export function toLibraryError(error: unknown, action: string): LibraryApiError {
  if (error instanceof LibraryApiError) return error;
  if (
    error instanceof SessionRevokedError ||
    error instanceof NotAuthenticatedError ||
    error instanceof SessionChangedError
  ) {
    return new LibraryApiError('signed-out', LIBRARY_SIGNED_OUT, 401);
  }
  if (isCancel(error)) return new LibraryApiError('stopped', `Stopped before ${action.toLowerCase()} finished.`);
  if (!isAxiosError(error)) return new LibraryApiError('failed', `${action} failed.`);
  const status = error.response?.status;
  const body = (error.response?.data ?? {}) as { errorCode?: unknown };
  const errorCode = typeof body.errorCode === 'string' ? body.errorCode : undefined;
  if (!error.response) {
    if (error.code === 'ECONNABORTED' || error.code === 'ETIMEDOUT') {
      return new LibraryApiError('failed', `${action} timed out.`);
    }
    return new LibraryApiError('failed', `${action} failed: the server could not be reached.`);
  }
  if (status === 401) return new LibraryApiError('signed-out', LIBRARY_SIGNED_OUT, 401);
  if (status === 403) return new LibraryApiError('forbidden', `${action} was refused by the server.`, 403, errorCode);
  if (status === 404) return new LibraryApiError('not-found', `${action} found nothing.`, 404, errorCode);
  if (status === 429) return new LibraryApiError('rate-limited', 'Rate limited. Wait a minute, then try again.', 429);
  return new LibraryApiError('failed', `${action} failed with HTTP ${status}.`, status, errorCode);
}
