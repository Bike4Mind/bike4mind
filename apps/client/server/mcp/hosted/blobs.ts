import { createFetchBlobs, type BlobClient } from '@bike4mind/mcp-server';
import { resolveDocOrigin } from '@bike4mind/server-utils/services/publish/viewerSecurity';

/**
 * The deployment's own origin from config: APP_URL (also the CSRF allow-list, see selfhost/env-additions.txt), else
 * the canonical app host from SERVER_DOMAIN. Never the request's Host header, which a key holder controls.
 */
export function configuredOrigin(appUrl = process.env.APP_URL): string {
  if (appUrl) {
    try {
      return new URL(appUrl).origin;
    } catch {
      // A malformed APP_URL falls through to the canonical host.
    }
  }
  return resolveDocOrigin();
}

/** The slice of the published-pages storage this needs; S3Storage (fab-pipeline) satisfies it. */
export interface SigningStorage {
  browserSigningOrigin(): Promise<string>;
  getSignedUrl(path: string, method: 'put', options: { expiresIn: number }): Promise<string>;
}

/**
 * The origins the published-pages storage signs for: downloads use the browser signing origin and upload PUTs the
 * server client, which differ only when S3_PRESIGN_ENDPOINT is set. Read from the storage's own config at runtime,
 * never a committed host. Signing is local, so this makes no network call. A storage that cannot sign adds nothing.
 */
export async function publishStorageOrigins(storage: SigningStorage): Promise<string[]> {
  const origins = await Promise.all([
    storage.browserSigningOrigin().catch(() => ''),
    storage
      .getSignedUrl('__origin__', 'put', { expiresIn: 60 })
      .then(url => new URL(url).origin)
      .catch(() => ''),
  ]);
  return [...new Set(origins.filter(Boolean))];
}

/**
 * The hosted MCP server's BlobClient: transfers may reach `baseUrl` (the self-host upload proxy) and the
 * published-pages storage only. The storage loads on first transfer, so a request that moves no bytes never touches it.
 */
export function createHostedBlobs(
  baseUrl: string,
  loadStorage: () => Promise<SigningStorage> = async () =>
    (await import('@bike4mind/server-utils/utils/storage/index')).getPublishedArtifactsStorage()
): BlobClient {
  return createFetchBlobs({ baseUrl, allowedOrigins: async () => publishStorageOrigins(await loadStorage()) });
}
