import { NotAuthenticatedError, SessionRevokedError, type AuthenticatedApiClient } from '@bike4mind/client-auth';
import { isAxiosError } from 'axios';
import {
  BundleFileRejectedError,
  INSTALLED_APPS_PAGE_LIMIT,
  INSTALLED_APPS_PATH,
  InstalledAppsServerError,
  type InstalledAppsServer,
} from './serverClient';

/** Per API call, in ms: a stalled server must not hold a refresh or an open forever. */
export const INSTALLED_APPS_API_TIMEOUT_MS = 30_000;
/** An install renders and stores a bundle before it answers, so it gets longer than a read. */
export const INSTALL_APP_TIMEOUT_MS = 120_000;
/** Per bundle file, in ms, headers and body together. */
export const BUNDLE_FILE_DOWNLOAD_TIMEOUT_MS = 120_000;

type HttpServerDeps = {
  getApiClient(): AuthenticatedApiClient | null;
  /** Electron's `net.fetch` in production. */
  fetch(url: string, init: RequestInit): Promise<Response>;
};

/** The installed-apps endpoints over the signed-in session's API client. */
export function createHttpInstalledAppsServer(deps: HttpServerDeps): InstalledAppsServer {
  const call = async (request: (client: AuthenticatedApiClient) => Promise<unknown>): Promise<unknown> => {
    const client = deps.getApiClient();
    if (!client) throw new InstalledAppsServerError({ kind: 'signed_out' });
    try {
      return await request(client);
    } catch (error) {
      throw toServerError(error);
    }
  };

  return {
    listInstalledApps: cursor =>
      call(client =>
        client.get(INSTALLED_APPS_PATH, {
          params: { limit: INSTALLED_APPS_PAGE_LIMIT, ...(cursor ? { cursor } : {}) },
          timeout: INSTALLED_APPS_API_TIMEOUT_MS,
        })
      ),
    installApp: request =>
      call(client => client.post(INSTALLED_APPS_PATH, request, { timeout: INSTALL_APP_TIMEOUT_MS })),
    fetchSettings: () => call(client => client.get('/api/settings/fetch', { timeout: INSTALLED_APPS_API_TIMEOUT_MS })),
    fetchAvailability: artifactId =>
      call(client =>
        client.get(`${INSTALLED_APPS_PATH}/availability`, {
          params: { artifact_id: artifactId },
          timeout: INSTALLED_APPS_API_TIMEOUT_MS,
        })
      ),
    revokeInstalledApp: appId =>
      call(client => client.delete(`${INSTALLED_APPS_PATH}/${appId}`, { timeout: INSTALLED_APPS_API_TIMEOUT_MS })),
    fetchBundle: appId =>
      call(client => client.get(`${INSTALLED_APPS_PATH}/${appId}/bundle`, { timeout: INSTALLED_APPS_API_TIMEOUT_MS })),
    downloadFile: async (url, expected) => {
      if (!isHttpsUrl(url)) throw new BundleFileRejectedError('malformed', 'Bundle file URL is not https');
      // The signal also bounds the body read below, so a host that stalls mid-stream is cut off too.
      const signal = AbortSignal.timeout(BUNDLE_FILE_DOWNLOAD_TIMEOUT_MS);
      let response: Response;
      try {
        response = await deps.fetch(url, { credentials: 'omit', cache: 'no-store', signal });
      } catch (error) {
        throw new InstalledAppsServerError({ kind: 'network', message: errorMessage(error) });
      }
      if (!isHttpsUrl(response.url || url))
        throw new BundleFileRejectedError('malformed', 'Bundle file was served from a non-https URL');
      if (!response.ok) {
        throw new InstalledAppsServerError({
          kind: 'http',
          status: response.status,
          message: `Bundle file download failed with ${response.status}`,
        });
      }
      try {
        return await readAtMost(response, expected.size);
      } catch (error) {
        if (error instanceof BundleFileRejectedError) throw error;
        throw new InstalledAppsServerError({ kind: 'network', message: errorMessage(error) });
      }
    },
  };
}

function isHttpsUrl(url: string): boolean {
  try {
    return new URL(url).protocol === 'https:';
  } catch {
    return false;
  }
}

/** The body, refused as soon as it exceeds `limit` bytes, whatever Content-Length claimed. */
async function readAtMost(response: Response, limit: number): Promise<Uint8Array> {
  const tooLarge = () =>
    new BundleFileRejectedError('file_mismatch', `Bundle file is larger than its declared ${limit} bytes`);
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > limit) {
    await response.body?.cancel();
    throw tooLarge();
  }
  if (!response.body) return new Uint8Array(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
    if (received > limit) {
      await reader.cancel();
      throw tooLarge();
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function toServerError(error: unknown): InstalledAppsServerError {
  if (error instanceof InstalledAppsServerError) return error;
  if (error instanceof NotAuthenticatedError || error instanceof SessionRevokedError) {
    return new InstalledAppsServerError({ kind: 'signed_out' });
  }
  if (isAxiosError(error) && error.response) {
    const body = error.response.data as { error?: unknown } | undefined;
    return new InstalledAppsServerError({
      kind: 'http',
      status: error.response.status,
      message: error.message,
      ...(typeof body?.error === 'string' ? { serverMessage: body.error } : {}),
    });
  }
  return new InstalledAppsServerError({ kind: 'network', message: errorMessage(error) });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
