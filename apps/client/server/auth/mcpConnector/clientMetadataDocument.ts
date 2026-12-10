/**
 * Client ID Metadata Documents (draft-ietf-oauth-client-id-metadata-document): an MCP connector's `client_id` is an
 * https URL, and the document served there names the client and its redirect URIs. It is the only way a connector is
 * identified today; dynamic registration is not offered.
 *
 * Fetch rules: https only, no redirects, the dialed address re-checked at connect time (fetchPinned refuses private,
 * loopback, link-local, unique-local and mapped addresses), a 5 s timeout and a 64 KiB cap. A good document is cached
 * briefly; a failure is never cached.
 */
import { z } from 'zod';
import {
  assertUrlAllowed,
  fetchPinned,
  isResponseTooLargeError,
  SsrfError,
} from '@bike4mind/server-utils/utils/ssrfProtection';

export const CIMD_FETCH_TIMEOUT_MS = 5_000;
export const CIMD_MAX_BYTES = 64 * 1024;
export const CIMD_CACHE_TTL_MS = 5 * 60 * 1000;
const CIMD_CACHE_MAX_ENTRIES = 200;
const MAX_CLIENT_ID_LENGTH = 2048;
const MAX_CLIENT_NAME_LENGTH = 100;

const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

export class ClientMetadataError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ClientMetadataError';
  }
}

export type ConnectorClientMetadata = {
  clientId: string;
  clientName: string;
  redirectUris: string[];
};

const parseUrl = (value: string): URL | null => {
  try {
    return new URL(value);
  } catch {
    return null;
  }
};

/**
 * Whether `clientId` has the shape of a metadata-document URL: https, a path below the root, no credentials,
 * fragment or dot segments, and already in canonical form so the document's own `client_id` can be compared exactly.
 */
export function isClientMetadataDocumentUrl(clientId: string): boolean {
  if (clientId.length > MAX_CLIENT_ID_LENGTH || !clientId.startsWith('https://')) return false;
  const url = parseUrl(clientId);
  if (!url || url.protocol !== 'https:' || url.username || url.password || clientId.includes('#')) return false;
  if (url.pathname === '/' || url.pathname.split('/').some(segment => segment === '.' || segment === '..')) {
    return false;
  }
  return url.href === clientId;
}

const isLoopbackHttp = (url: URL) => url.protocol === 'http:' && LOOPBACK_HOSTNAMES.has(url.hostname);

export const isLoopbackRedirect = (redirectUri: string): boolean => {
  const url = parseUrl(redirectUri);
  return !!url && isLoopbackHttp(url);
};

/** A registered redirect URI must be https on the client_id's own origin, or http on a loopback host. */
function isAllowedRegisteredRedirect(redirectUri: string, clientIdUrl: URL): boolean {
  if (/\s/.test(redirectUri) || redirectUri.includes('#')) return false;
  const url = parseUrl(redirectUri);
  if (!url || url.username || url.password) return false;
  if (url.protocol === 'https:') return url.origin === clientIdUrl.origin;
  return isLoopbackHttp(url);
}

/**
 * Whether the authorization request's `redirect_uri` matches a registered one: exactly, or for a loopback redirect
 * on any port (RFC 8252 7.3), since a native client binds whatever port is free at sign-in.
 */
export function redirectUriMatches(requested: string, registered: readonly string[]): boolean {
  if (registered.includes(requested)) return true;
  const url = parseUrl(requested);
  if (!url || !isLoopbackHttp(url) || requested.includes('#')) return false;
  return registered.some(candidate => {
    const allowed = parseUrl(candidate);
    return (
      !!allowed &&
      isLoopbackHttp(allowed) &&
      allowed.hostname === url.hostname &&
      allowed.pathname === url.pathname &&
      allowed.search === url.search
    );
  });
}

const DocumentSchema = z.object({
  client_id: z.string(),
  client_name: z.string().trim().min(1).max(MAX_CLIENT_NAME_LENGTH).optional(),
  redirect_uris: z.array(z.string()).min(1).max(20),
  // A connector is a public client using PKCE; any other authentication method is unsupported.
  token_endpoint_auth_method: z.literal('none').optional(),
});

function parseDocument(clientId: string, raw: string): ConnectorClientMetadata {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new ClientMetadataError('client metadata document is not JSON');
  }
  const parsed = DocumentSchema.safeParse(json);
  if (!parsed.success) throw new ClientMetadataError('client metadata document is malformed');
  const doc = parsed.data;
  if (doc.client_id !== clientId) {
    throw new ClientMetadataError('client metadata document client_id does not match its URL');
  }
  const clientIdUrl = new URL(clientId);
  if (!doc.redirect_uris.every(uri => isAllowedRegisteredRedirect(uri, clientIdUrl))) {
    throw new ClientMetadataError('client metadata document lists a redirect_uri off its own site');
  }
  return { clientId, clientName: doc.client_name ?? clientIdUrl.hostname, redirectUris: doc.redirect_uris };
}

async function fetchDocument(clientId: string): Promise<string> {
  try {
    await assertUrlAllowed(clientId);
    const response = await fetchPinned(
      clientId,
      {
        redirect: 'manual',
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(CIMD_FETCH_TIMEOUT_MS),
      },
      { maxBodyBytes: CIMD_MAX_BYTES }
    );
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      throw new ClientMetadataError('client metadata document URL redirects');
    }
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined);
      throw new ClientMetadataError(`client metadata document fetch answered ${response.status}`);
    }
    return await response.text();
  } catch (error) {
    if (error instanceof ClientMetadataError) throw error;
    if (error instanceof SsrfError) throw new ClientMetadataError('client metadata document host is not allowed');
    if (isResponseTooLargeError(error)) throw new ClientMetadataError('client metadata document is too large');
    if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
      throw new ClientMetadataError('client metadata document fetch timed out');
    }
    throw new ClientMetadataError('client metadata document could not be fetched');
  }
}

const cache = new Map<string, { metadata: ConnectorClientMetadata; expiresAt: number }>();

/** Test seam: forget cached documents. */
export function clearClientMetadataCache(): void {
  cache.clear();
}

/**
 * Fetches and validates the metadata document `clientId` names.
 * @throws ClientMetadataError for a client_id that is not a document URL, a refused fetch or an invalid document.
 */
export async function resolveClientMetadataDocument(clientId: string): Promise<ConnectorClientMetadata> {
  if (!isClientMetadataDocumentUrl(clientId)) throw new ClientMetadataError('client_id is not a metadata document URL');
  const now = Date.now();
  const cached = cache.get(clientId);
  if (cached && cached.expiresAt > now) return cached.metadata;

  const metadata = parseDocument(clientId, await fetchDocument(clientId));
  if (cache.size >= CIMD_CACHE_MAX_ENTRIES) cache.delete(cache.keys().next().value as string);
  cache.set(clientId, { metadata, expiresAt: now + CIMD_CACHE_TTL_MS });
  return metadata;
}
