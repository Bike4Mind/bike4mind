// Serialized with .toString() into an edge function: no imports, and the only free names the
// function reads are the constants below.

export const QA_STATUS_SEARCH_KEYS = ['product', 'tenant', 'env', 'branch', 'from', 'to', 'range'] as const;

const QA_KEYS: readonly string[] = QA_STATUS_SEARCH_KEYS;
export const INCIDENT_ID_RE = /^[a-z0-9]{10}$/;
// PUBLIC_SLUG_PATTERN in ./types.ts, inlined because the edge copy cannot import it.
export const PRODUCT_SLUG_RE = /^[a-z][a-z0-9-]{2,40}$/;
// RFC 3986 pchar without '/': a test key is free text the router encodes into one segment.
export const QA_SEGMENT_RE = /^[A-Za-z0-9._~%!$&'()*+,;=:@-]{1,1024}$/;

export type StatusPathTarget = { kind: 'qa'; path: string } | { kind: 'status'; path: string };

/** The only copy of the rules that tell a QA deep link from a status page path. `uri` has no query string. */
export function statusPathTarget(uri: string, queryKeys: readonly string[]): StatusPathTarget {
  const path = uri.length > 1 && uri.charAt(uri.length - 1) === '/' ? uri.slice(0, -1) : uri;
  if (path === '/status') {
    for (let i = 0; i < queryKeys.length; i += 1) {
      if (QA_KEYS.indexOf(queryKeys[i]) !== -1) return { kind: 'qa', path: '/admin/qa' };
    }
    return { kind: 'status', path: '/' };
  }
  if (path === '/status/history') return { kind: 'status', path: '/history' };
  const parts = path.split('/');
  if (parts[1] === 'status') {
    if (parts[2] === 'incidents' && parts.length === 4 && INCIDENT_ID_RE.test(parts[3])) {
      return { kind: 'status', path: '/incidents/' + parts[3] };
    }
    if (parts[2] === 'products' && parts.length === 4 && PRODUCT_SLUG_RE.test(parts[3])) {
      return { kind: 'status', path: '/products/' + parts[3] };
    }
    if (parts[2] === 'runs' || parts[2] === 'tests') {
      const segment = parts[3];
      // A dot segment, encoded or not, would resolve away in the redirect target.
      if (parts.length === 4 && QA_SEGMENT_RE.test(segment) && !/^(?:\.|%2e){1,2}$/i.test(segment)) {
        return { kind: 'qa', path: '/admin/qa/' + parts[2] + '/' + segment };
      }
      return { kind: 'qa', path: '/admin/qa' };
    }
  }
  return { kind: 'status', path: '/' };
}

/** True for /status, /status/history, /status/incidents/... and any other path the status page answers. */
export function isPublicStatusPath(pathname: string): boolean {
  return (
    (pathname === '/status' || pathname.startsWith('/status/')) && statusPathTarget(pathname, []).kind === 'status'
  );
}
