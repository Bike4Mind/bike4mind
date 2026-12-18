/**
 * Maps a CDN request path (the part after `/api/app-files/serve/`) to the S3
 * bucket and key it should be read from.
 *
 * PARITY: this is the inverse of the `router.routeBucket(...)` rewrites in
 * infra/buckets.ts (and of toCdnPath in apps/client/app/utils/s3.ts). If a
 * rewrite is added/changed there, update this mapping in lockstep.
 * The allowlist below must mirror the routeBucket prefixes exactly - only
 * prefixes routed through CloudFront are reachable here.
 */

/**
 * The base URL path for the local dev file proxy.
 * Infra sets NEXT_PUBLIC_CDN_URL to this string for personal `sst dev` stages
 * (DEV_ROUTER_DISTRIBUTION_ID set). Must stay in sync with infra/router.ts
 * LOCAL_FILE_PROXY_BASE.
 */
export const LOCAL_FILE_PROXY_BASE = '/api/app-files/serve';

// A constant, not an inline startsWith literal: checkUserFileCdnPrefixes.test.ts reads those as CDN routes.
const GENERATED_PROXY_PREFIX = 'generated/';

export type ProxyTarget = { bucket: 'appFiles'; key: string };

/**
 * The generated-bucket key behind a `generated/<key>` proxy path, or null. Not a CloudFront route:
 * generated media is only reachable through signed URLs, and the self-host proxy serves this path
 * solely behind a token (generatedMediaUrlToken.ts). Also resolves legacy `<cdnUrl>/generated/<key>`
 * links stored in content.
 */
export function generatedKeyFromProxyPath(cdnPath: string): string | null {
  const key = cdnPath.startsWith(GENERATED_PROXY_PREFIX) ? cdnPath.slice(GENERATED_PROXY_PREFIX.length) : '';
  return key || null;
}

/**
 * Maps an app-files bucket key to its CDN request path (no leading slash). Server-side twin of
 * toCdnPath in apps/client/app/utils/s3.ts; a parity test keeps the two in sync.
 */
export function appFileKeyToCdnPath(key: string): string {
  if (key.startsWith('organizations/')) return `org-files/${key.slice('organizations/'.length)}`;
  if (key.startsWith('admin/logos/')) return `admin-logos/${key.slice('admin/logos/'.length)}`;
  return key;
}

export function resolveProxyTarget(cdnPath: string): ProxyTarget | null {
  if (cdnPath.startsWith('org-files/')) {
    // infra: org-files -> appFilesBucket with `^/org-files/(.*)$` -> `/organizations/$1`
    return { bucket: 'appFiles', key: `organizations/${cdnPath.slice('org-files/'.length)}` };
  }
  if (cdnPath.startsWith('proxied-images/')) {
    return { bucket: 'appFiles', key: cdnPath };
  }
  if (cdnPath.startsWith('admin-logos/')) {
    // infra: admin-logos -> appFilesBucket with `^/admin-logos/(.*)$` -> `/admin/logos/$1`
    return { bucket: 'appFiles', key: `admin/logos/${cdnPath.slice('admin-logos/'.length)}` };
  }
  if (cdnPath.startsWith('profile-photos/')) {
    return { bucket: 'appFiles', key: cdnPath };
  }
  if (cdnPath.startsWith('tavern-sounds/defaults/')) {
    return { bucket: 'appFiles', key: cdnPath };
  }
  if (cdnPath.startsWith('tavern-icons/')) {
    return { bucket: 'appFiles', key: cdnPath };
  }
  if (cdnPath.startsWith('app-config/')) {
    return { bucket: 'appFiles', key: cdnPath };
  }
  if (cdnPath.startsWith('email-assets/')) {
    return { bucket: 'appFiles', key: cdnPath };
  }
  // Not an allowlisted prefix - block.
  return null;
}
