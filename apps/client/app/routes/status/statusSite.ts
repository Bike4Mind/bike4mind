import { statusPathTarget } from '@bike4mind/common/status';

/** Origin of an external status site, or null when this app serves its own /status. */
export function externalStatusOrigin(
  raw: string | undefined = process.env.NEXT_PUBLIC_STATUS_PAGE_URL,
  currentHost: string | undefined = typeof window === 'undefined' ? undefined : window.location.host
): string | null {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    const bare = url.pathname === '/' && !url.search && !url.hash && !url.username && !url.password;
    // A bare https origin that is not this page's own host (it would redirect to itself). The server
    // applies the same shape plus a user-content host check the client cannot see.
    if (url.protocol !== 'https:' || !bare || url.host.toLowerCase() === currentHost?.toLowerCase()) return null;
    return url.origin;
  } catch {
    return null;
  }
}

/** Incident permalinks point at the status site when there is one, else at this app's /status. */
export function statusPermalinkBase(origin: string, raw?: string): string {
  return externalStatusOrigin(raw) ?? `${origin}/status`;
}

/**
 * Where the browser should go instead when an external status site is configured: the same page on that
 * site. QA deep links and unconfigured deployments stay in the app (null).
 */
export function externalStatusUrl(pathname: string, search: Record<string, unknown>, raw?: string): string | null {
  const site = externalStatusOrigin(raw);
  if (!site) return null;
  const target = statusPathTarget(pathname, Object.keys(search));
  if (target.kind !== 'status') return null;
  return target.path === '/' ? `${site}/` : `${site}${target.path}`;
}
