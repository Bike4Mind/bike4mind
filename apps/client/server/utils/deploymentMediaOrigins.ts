import { Logger } from '@bike4mind/observability';

const logger = new Logger({ metadata: { service: 'deploymentMediaOrigins' } });
// The origin of a configured URL, or '' when it is unset or unsafe to place in a CSP source list.
function cspSafeOrigin(raw: string | undefined, name: string, protocols: readonly string[]): string {
  const configured = raw?.trim();
  if (!configured) return '';
  try {
    if (
      /[\s;]/.test(configured) ||
      [...configured].some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)
    ) {
      throw new Error('Invalid endpoint');
    }
    const url = new URL(configured);
    if (!protocols.includes(url.protocol)) throw new Error('Unsupported protocol');
    if (/[\s;,'"*\\]/.test(url.origin)) throw new Error('Invalid origin');
    return url.origin;
  } catch {
    logger.warn('[csp] ignoring invalid deployment media origin', { name });
    return '';
  }
}

/**
 * The browser-reachable origin of the S3-compatible object store (self-host MinIO), or '' when
 * S3_PRESIGN_ENDPOINT is unset or unsafe to place in a CSP source list.
 */
export function resolveObjectStoreOrigin(raw: string | undefined): string {
  return cspSafeOrigin(raw, 'S3_PRESIGN_ENDPOINT', ['http:', 'https:']);
}

/**
 * The origin of the upstream What's New feed (WHATS_NEW_FEED_URL), whose notes' uploaded videos play from
 * its media route (server/releaseNotes/publicMedia.ts); '' when unset, not https, or unsafe.
 */
export function resolveWhatsNewUpstreamOrigin(raw: string | undefined): string {
  return cspSafeOrigin(raw, 'WHATS_NEW_FEED_URL', ['https:']);
}

/** The hosted status site, whose published files the in-app status page and banner read; '' when unset. */
export function resolveStatusSiteOrigin(raw: string | undefined): string {
  return cspSafeOrigin(raw, 'NEXT_PUBLIC_STATUS_PAGE_URL', ['https:']);
}

// Must stay in sync with isSharedDevStage in infra/router.ts, the only stage that creates the files domain.
const SHARED_DEV_STAGE = 'shared-dev';

/**
 * The shared-dev stage's files subdomain, derived from SERVER_DOMAIN; '' on every other stage or when
 * SERVER_DOMAIN is unset. The stage is SEED_STAGE_NAME, which infra/constants.ts sets on the app's function.
 */
export function resolveFilesOrigin(serverDomain: string | undefined, stage: string | undefined): string {
  return serverDomain && stage === SHARED_DEV_STAGE ? `https://files.dev.${serverDomain}` : '';
}

/**
 * Deployment-specific media origins the CSP in apps/client/proxy.ts adds to media-src and img-src.
 * Modal video validation accepts the same ones so a self-host store URL is not rejected.
 */
export function deploymentMediaOrigins(env: NodeJS.ProcessEnv = process.env): string[] {
  return [
    resolveObjectStoreOrigin(env.S3_PRESIGN_ENDPOINT),
    resolveFilesOrigin(env.SERVER_DOMAIN, env.SEED_STAGE_NAME),
  ].filter(Boolean);
}
