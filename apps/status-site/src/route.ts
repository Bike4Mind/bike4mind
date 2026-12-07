import type { StatusRoute } from '@bike4mind/status-ui';

/** Where the publisher writes; must stay in sync with SNAPSHOT_KEY_PREFIX in packages/server-utils/src/status/publish/s3Publisher.ts. */
export const DATA_BASE = '/data/v1';

export function hrefFor(route: StatusRoute): string {
  if (route.name === 'history') return '/history';
  if (route.name === 'incident') return `/incidents/${encodeURIComponent(route.id)}`;
  return '/';
}

/** Every path but the data prefix serves index.html, so the route comes from the browser's location. */
export function routeFor(pathname: string): StatusRoute {
  const path = pathname.replace(/\/+$/, '') || '/';
  if (path === '/' || path === '/index.html') return { name: 'overview' };
  if (path === '/history') return { name: 'history' };
  const incident = /^\/incidents\/([^/]+)$/.exec(path);
  if (incident) {
    try {
      return { name: 'incident', id: decodeURIComponent(incident[1]) };
    } catch {
      return { name: 'not-found' };
    }
  }
  return { name: 'not-found' };
}
