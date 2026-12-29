import { rateLimitMessage } from '../rateLimit';
import type { TransportResponse } from '../transport/types';

export const str = (v: unknown) => (typeof v === 'string' ? v : '');
export const strOrNull = (v: unknown) => (typeof v === 'string' ? v : null);
export const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
export const nextCursor = (body: { next_cursor?: unknown }) =>
  typeof body.next_cursor === 'string' ? body.next_cursor : null;

/** The `error` text of an API error body (ApiErrorSchema in @bike4mind/common), or `fallback`. */
export function apiError(res: TransportResponse, fallback: string): string {
  const error = (res.json as { error?: unknown } | undefined)?.error;
  return typeof error === 'string' && error.trim() ? error : fallback;
}

/** A 403 from the API key scope gate, which names the scopes the route needs. */
export function isScopeRefusal(res: TransportResponse): boolean {
  const scopes = (res.json as { required_scopes?: unknown } | undefined)?.required_scopes;
  return res.status === 403 && Array.isArray(scopes) && scopes.length > 0;
}

/**
 * The statuses every route answers alike, in words a model can act on: a 403 naming `required_scopes` is the key's
 * missing scope, any other 403 the route's own reason. Tools map 404 and their own codes before calling this.
 */
export function httpFailure(res: TransportResponse, action: string, scope: string): string {
  if (res.status === 403) {
    if (isScopeRefusal(res)) return `${action} was refused: the key needs ${scope}.`;
    return `${action} was refused: ${apiError(res, 'forbidden')}.`;
  }
  if (res.status === 400 || res.status === 422) return `${action} was rejected: ${apiError(res, 'invalid request')}.`;
  if (res.status === 401)
    return `${action} was refused: the credential is not valid or has expired. Reconnect, or use a new API key.`;
  if (res.status === 413)
    return `${action} was refused: the request is too large (the limit is about 1 MB). Send a smaller request.`;
  if (res.status === 429) return rateLimitMessage(res);
  return `${action} failed with HTTP ${res.status}. Try again shortly.`;
}
