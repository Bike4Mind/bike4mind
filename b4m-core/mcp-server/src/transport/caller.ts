import type { ApiTransport } from './types';

/** Set by the API on every response to a request an API key authenticated; kept in sync with apiKeyAuth.ts. */
const KEY_SCOPES_HEADER = 'x-api-key-scopes';

export interface Caller {
  /** The key's scopes; `'all'` when no key authenticated the call (a stored login) or the server sent none. */
  scopes: readonly string[] | 'all';
  /** Only a stored-login caller is told; `undefined` for a key, an older server or a refused read. */
  isAdmin?: boolean;
}

/**
 * Reads who the credential is from one `GET /api/v1/me`. The scopes header rides on every status, a 403 for a key
 * without `me:read` included. Throws only when the request itself fails.
 */
export async function readCaller(transport: ApiTransport, signal?: AbortSignal): Promise<Caller> {
  const res = await transport.call('getMe', { signal });
  const header = Object.entries(res.headers).find(([name]) => name.toLowerCase() === KEY_SCOPES_HEADER)?.[1];
  const scopes =
    header === undefined
      ? ('all' as const)
      : header
          .split(',')
          .map(s => s.trim())
          .filter(Boolean);
  const isAdmin = res.status === 200 ? (res.json as { is_admin?: unknown } | undefined)?.is_admin : undefined;
  return { scopes, ...(typeof isAdmin === 'boolean' ? { isAdmin } : {}) };
}
