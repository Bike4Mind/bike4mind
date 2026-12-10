import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

const h = vi.hoisted(() => ({ fetchPinned: vi.fn(), assertUrlAllowed: vi.fn() }));

// Literal-IP URLs go through the real check (no DNS involved); a named host is treated as public so the suite never
// touches the network.
vi.mock('@bike4mind/server-utils/utils/ssrfProtection', async importOriginal => {
  const actual = await importOriginal<typeof import('@bike4mind/server-utils/utils/ssrfProtection')>();
  h.assertUrlAllowed.mockImplementation(async (url: string) => {
    if (/^https:\/\/(\d|\[)/.test(url)) return actual.assertUrlAllowed(url);
  });
  return { ...actual, assertUrlAllowed: h.assertUrlAllowed, fetchPinned: h.fetchPinned };
});

import {
  ClientMetadataError,
  clearClientMetadataCache,
  isClientMetadataDocumentUrl,
  redirectUriMatches,
  resolveClientMetadataDocument,
} from './clientMetadataDocument';

const CLIENT_ID = 'https://claude.example/oauth/mcp-client.json';

const doc = (overrides: Record<string, unknown> = {}) => ({
  client_id: CLIENT_ID,
  client_name: 'Claude',
  redirect_uris: ['https://claude.example/api/callback', 'http://localhost/callback'],
  token_endpoint_auth_method: 'none',
  ...overrides,
});

const respondWith = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  (h.fetchPinned as Mock).mockResolvedValue(
    new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers })
  );

const refusal = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error('expected a refusal');
    },
    (error: unknown) => {
      expect(error).toBeInstanceOf(ClientMetadataError);
      return (error as Error).message;
    }
  );

describe('isClientMetadataDocumentUrl', () => {
  it.each(['https://claude.example/oauth/mcp-client.json', 'https://claude.example:8443/client'])('accepts %s', url =>
    expect(isClientMetadataDocumentUrl(url)).toBe(true)
  );

  it.each([
    'http://claude.example/client',
    'https://claude.example/',
    'https://claude.example',
    'https://user:pw@claude.example/client',
    'https://claude.example/client#frag',
    'https://claude.example/a/../client',
    'https://CLAUDE.example/client',
    'b4m_client_1234abcd',
    `https://claude.example/${'a'.repeat(2100)}`,
  ])('refuses %s', url => expect(isClientMetadataDocumentUrl(url)).toBe(false));
});

describe('redirectUriMatches', () => {
  const registered = ['https://claude.example/cb', 'http://127.0.0.1/callback', 'http://localhost/cb?x=1'];

  it('matches exactly', () => expect(redirectUriMatches('https://claude.example/cb', registered)).toBe(true));

  it('lets a loopback redirect use any port (RFC 8252 7.3)', () => {
    expect(redirectUriMatches('http://127.0.0.1:53111/callback', registered)).toBe(true);
    expect(redirectUriMatches('http://localhost:9000/cb?x=1', registered)).toBe(true);
  });

  it('keeps host, path and query exact for a loopback redirect, and ports exact for https', () => {
    expect(redirectUriMatches('http://localhost:53111/callback', registered)).toBe(false);
    expect(redirectUriMatches('http://127.0.0.1:53111/other', registered)).toBe(false);
    expect(redirectUriMatches('http://localhost:9000/cb?x=2', registered)).toBe(false);
    expect(redirectUriMatches('https://claude.example:444/cb', registered)).toBe(false);
    expect(redirectUriMatches('https://evil.example/cb', registered)).toBe(false);
  });
});

describe('resolveClientMetadataDocument', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearClientMetadataCache();
  });

  it('returns the client from a valid document, fetched with no redirects, a timeout and a 64 KiB cap', async () => {
    respondWith(200, doc());

    await expect(resolveClientMetadataDocument(CLIENT_ID)).resolves.toEqual({
      clientId: CLIENT_ID,
      clientName: 'Claude',
      redirectUris: doc().redirect_uris,
    });
    const [url, init, options] = (h.fetchPinned as Mock).mock.calls[0];
    expect(url).toBe(CLIENT_ID);
    expect(init.redirect).toBe('manual');
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(options).toEqual({ maxBodyBytes: 64 * 1024 });
  });

  it('caches a good document and never caches a failure', async () => {
    respondWith(500, 'nope');
    await refusal(resolveClientMetadataDocument(CLIENT_ID));
    respondWith(200, doc());
    await resolveClientMetadataDocument(CLIENT_ID);
    await resolveClientMetadataDocument(CLIENT_ID);
    expect(h.fetchPinned).toHaveBeenCalledTimes(2);
  });

  it('refuses a redirect', async () => {
    respondWith(302, '', { location: 'https://claude.example/elsewhere.json' });
    expect(await refusal(resolveClientMetadataDocument(CLIENT_ID))).toMatch(/redirects/);
    expect(h.fetchPinned).toHaveBeenCalledTimes(1);
  });

  it.each(['https://10.0.0.5/client.json', 'https://127.0.0.1/client.json', 'https://[::ffff:a9fe:a9fe]/c'])(
    'refuses a private address before fetching: %s',
    async clientId => {
      expect(await refusal(resolveClientMetadataDocument(clientId))).toMatch(/not allowed/);
      expect(h.fetchPinned).not.toHaveBeenCalled();
    }
  );

  it('refuses when the dialed address is refused at connect time', async () => {
    const { SsrfError } = await import('@bike4mind/server-utils/utils/ssrfProtection');
    (h.fetchPinned as Mock).mockRejectedValue(new SsrfError('resolves to a private address'));
    expect(await refusal(resolveClientMetadataDocument(CLIENT_ID))).toMatch(/not allowed/);
  });

  it('refuses an oversize document', async () => {
    (h.fetchPinned as Mock).mockRejectedValue(
      Object.assign(new Error('body exceeds cap'), { name: 'PinnedFetchError', code: 'size_cap' })
    );
    expect(await refusal(resolveClientMetadataDocument(CLIENT_ID))).toMatch(/too large/);
  });

  it('refuses a fetch that times out', async () => {
    (h.fetchPinned as Mock).mockRejectedValue(new DOMException('The operation timed out.', 'TimeoutError'));
    expect(await refusal(resolveClientMetadataDocument(CLIENT_ID))).toMatch(/timed out/);
  });

  it('refuses a document whose client_id is not its own URL', async () => {
    respondWith(200, doc({ client_id: 'https://other.example/client.json' }));
    expect(await refusal(resolveClientMetadataDocument(CLIENT_ID))).toMatch(/does not match/);
  });

  it.each([
    ['another site', 'https://evil.example/cb'],
    ['plain http off loopback', 'http://claude.example/cb'],
    ['a fragment', 'https://claude.example/cb#x'],
  ])('refuses a redirect_uri on %s', async (_label, uri) => {
    respondWith(200, doc({ redirect_uris: [uri] }));
    expect(await refusal(resolveClientMetadataDocument(CLIENT_ID))).toMatch(/redirect_uri/);
  });

  it('refuses a confidential client and a non-JSON body', async () => {
    respondWith(200, doc({ token_endpoint_auth_method: 'client_secret_basic' }));
    await refusal(resolveClientMetadataDocument(CLIENT_ID));
    respondWith(200, '<html>');
    expect(await refusal(resolveClientMetadataDocument(CLIENT_ID))).toMatch(/not JSON/);
  });

  it('refuses a client_id that is not a document URL without fetching', async () => {
    await refusal(resolveClientMetadataDocument('http://claude.example/client'));
    expect(h.fetchPinned).not.toHaveBeenCalled();
  });
});
