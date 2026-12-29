import type { AppId, InstallAppRequest } from '@bike4mind/common';

/**
 * The installed-apps endpoints as the runtime needs them. Responses are returned RAW (`unknown`):
 * install records go through the tolerant client read and bundle descriptors through
 * readAppBundle, both of which must see exactly what the server sent.
 */
export type InstalledAppsServer = {
  /** One page of `GET /api/v1/installed-apps`. */
  listInstalledApps(cursor: string | null): Promise<unknown>;
  /** `POST /api/v1/installed-apps`: install one artifact version; answers the new record. */
  installApp(request: InstallAppRequest): Promise<unknown>;
  /** `GET /api/settings/fetch`: the settings rows this user may read. */
  fetchSettings(): Promise<unknown>;
  /** `GET /api/v1/installed-apps/availability`: whether the setting lets this user install the artifact. */
  fetchAvailability(artifactId: string): Promise<unknown>;
  /** `DELETE /api/v1/installed-apps/{appId}`: revoke the install for every device. */
  revokeInstalledApp(appId: AppId): Promise<unknown>;
  /** `GET /api/v1/installed-apps/{appId}/bundle`: the descriptor plus short-lived download URLs. */
  fetchBundle(appId: AppId): Promise<unknown>;
  /**
   * Download one bundle file from a URL the bundle response gave. Never sends credentials, and
   * never buffers more than `expected.size` bytes; the caller checks size and hash of the result.
   */
  downloadFile(url: string, expected: { size: number }): Promise<Uint8Array>;
};

/**
 * Why a server call failed, so the runtime can name the refusal: `signed_out` (no session, or it
 * was revoked), `network` (no response at all) or `http` (the server answered with an error).
 */
export type InstalledAppsServerFailure =
  | { kind: 'signed_out' }
  | { kind: 'network'; message: string }
  | { kind: 'http'; status: number; message: string; serverMessage?: string };

export class InstalledAppsServerError extends Error {
  constructor(readonly failure: InstalledAppsServerFailure) {
    super(failure.kind === 'signed_out' ? 'Not signed in' : failure.message);
    this.name = 'InstalledAppsServerError';
  }
}

export function serverFailureOf(error: unknown): InstalledAppsServerFailure {
  if (error instanceof InstalledAppsServerError) return error.failure;
  return { kind: 'network', message: error instanceof Error ? error.message : String(error) };
}

export const INSTALLED_APPS_PATH = '/api/v1/installed-apps';
/** The list endpoint's page size cap (PaginationQuerySchema). */
export const INSTALLED_APPS_PAGE_LIMIT = 100;

/**
 * A bundle file download the client refused itself: a non-https URL (`malformed`) or a body larger
 * than the descriptor declares (`file_mismatch`). Never retried as a server fault.
 */
export class BundleFileRejectedError extends Error {
  constructor(
    readonly detail: 'malformed' | 'file_mismatch',
    message: string
  ) {
    super(message);
    this.name = 'BundleFileRejectedError';
  }
}
