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

/** The slice of the files storage this needs; S3Storage (fab-pipeline) satisfies it. */
export interface FileSigningStorage {
  getSignedUrl(path: string, method: 'get', options: { expiresIn: number; audience: 'browser' }): Promise<string>;
}

/**
 * The origin of the files storage's download links: GET /api/v1/files/{id} signs `download_url` with the browser
 * audience (signFabFileGet in server-utils/files/browserFileSigner.ts), so sign one the same way and keep its
 * origin. Local signing, no network call; a storage that cannot sign adds nothing.
 */
export async function filesStorageOrigins(storage: FileSigningStorage): Promise<string[]> {
  try {
    return [new URL(await storage.getSignedUrl('__origin__', 'get', { expiresIn: 60, audience: 'browser' })).origin];
  } catch {
    return [];
  }
}

const storageModule = () => import('@bike4mind/server-utils/utils/storage/index');

/**
 * The hosted MCP server's BlobClient: transfers may reach `baseUrl` (the self-host upload proxy), the published-pages
 * storage and the files storage (read_file) only. The storages load on first transfer, so a request that moves no
 * bytes never touches them.
 */
export function createHostedBlobs(
  baseUrl: string,
  loadStorage: () => Promise<SigningStorage> = async () => (await storageModule()).getPublishedArtifactsStorage(),
  loadFilesStorage: () => Promise<FileSigningStorage> = async () => (await storageModule()).getFilesStorage()
): BlobClient {
  return createFetchBlobs({
    baseUrl,
    allowedOrigins: async () => {
      const [pages, files] = await Promise.all([
        // Each storage fails on its own, so one that cannot load leaves the other's transfers working.
        loadStorage().then(publishStorageOrigins, () => []),
        loadFilesStorage().then(filesStorageOrigins, () => []),
      ]);
      return [...new Set([...pages, ...files])];
    },
  });
}
