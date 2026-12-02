import { NotAuthenticatedError, SessionRevokedError, type AuthenticatedApiClient } from '@bike4mind/client-auth';
import { isAxiosError } from 'axios';
import {
  INSTALLED_APPS_PAGE_LIMIT,
  INSTALLED_APPS_PATH,
  InstalledAppsServerError,
  type InstalledAppsServer,
} from './serverClient';

type HttpServerDeps = {
  getApiClient(): AuthenticatedApiClient | null;
  /** A credential-free fetch (Electron's `net.fetch` in production). */
  fetch(url: string): Promise<Response>;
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
        })
      ),
    revokeInstalledApp: appId => call(client => client.delete(`${INSTALLED_APPS_PATH}/${appId}`)),
    fetchBundle: appId => call(client => client.get(`${INSTALLED_APPS_PATH}/${appId}/bundle`)),
    downloadFile: async url => {
      let response: Response;
      try {
        response = await deps.fetch(url);
      } catch (error) {
        throw new InstalledAppsServerError({ kind: 'network', message: errorMessage(error) });
      }
      if (!response.ok) {
        throw new InstalledAppsServerError({
          kind: 'http',
          status: response.status,
          message: `Bundle file download failed with ${response.status}`,
        });
      }
      return new Uint8Array(await response.arrayBuffer());
    },
  };
}

function toServerError(error: unknown): InstalledAppsServerError {
  if (error instanceof InstalledAppsServerError) return error;
  if (error instanceof NotAuthenticatedError || error instanceof SessionRevokedError) {
    return new InstalledAppsServerError({ kind: 'signed_out' });
  }
  if (isAxiosError(error) && error.response) {
    return new InstalledAppsServerError({ kind: 'http', status: error.response.status, message: error.message });
  }
  return new InstalledAppsServerError({ kind: 'network', message: errorMessage(error) });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
