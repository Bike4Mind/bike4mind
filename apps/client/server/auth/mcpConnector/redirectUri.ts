/**
 * Redirect URI matching for MCP connectors, shared by the metadata-document path (clientMetadataDocument.ts) and
 * registered connector rows (oauthServer.ts validateClient). Dependency-free, since oauthServer is imported widely.
 */
const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

const parseUrl = (value: string): URL | null => {
  try {
    return new URL(value);
  } catch {
    return null;
  }
};

export const isLoopbackHttp = (url: URL) => url.protocol === 'http:' && LOOPBACK_HOSTNAMES.has(url.hostname);

/**
 * Whether the authorization request's `redirect_uri` matches a registered one: exactly, or for a loopback redirect
 * on any port (RFC 8252 7.3), since a native client binds whatever port is free at sign-in.
 */
export function redirectUriMatches(requested: string, registered: readonly string[]): boolean {
  if (registered.includes(requested)) return true;
  const url = parseUrl(requested);
  if (!url || !isLoopbackHttp(url) || requested.includes('#')) return false;
  return registered.some(candidate => {
    const allowed = parseUrl(candidate);
    return (
      !!allowed &&
      isLoopbackHttp(allowed) &&
      allowed.hostname === url.hostname &&
      allowed.pathname === url.pathname &&
      allowed.search === url.search
    );
  });
}
