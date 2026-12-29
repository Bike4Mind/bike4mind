import { AxiosError, AxiosHeaders } from 'axios';
import { describe, expect, it, vi } from 'vitest';
import { SessionRevokedError } from '@bike4mind/client-auth';
import { LIBRARY_SIGNED_OUT, LibraryApiClient, LibraryApiError, toLibraryError } from './LibraryApiClient';

function axiosFailure(status: number, data: unknown = {}): AxiosError {
  const error = new AxiosError('Request failed', 'ERR_BAD_RESPONSE');
  error.response = { status, data, statusText: '', headers: {}, config: { headers: new AxiosHeaders() } };
  return error;
}

function apiWith(get = vi.fn(), post = vi.fn(), baseURL = 'https://app.example.com') {
  return { get, post, getAxiosInstance: () => ({ defaults: { baseURL } }) } as never;
}

describe('LibraryApiClient', () => {
  it('calls the v1 routes the MCP toolsets use, dropping absent params', async () => {
    const get = vi.fn().mockResolvedValue({ data: [{ id: 'a' }], next_cursor: null });
    const client = new LibraryApiClient(apiWith(get));
    await client.listArtifacts({ limit: 5, cursor: undefined });
    await client.searchArtifacts({ q: 'plan', limit: 5 });
    await client.listLakes({ limit: 5 });
    await client.listFiles({ limit: 5, search: 'x' });
    expect(get.mock.calls.map(call => [call[0], call[1].params])).toEqual([
      ['/api/v1/artifacts', { limit: 5 }],
      ['/api/v1/artifacts/search', { q: 'plan', limit: 5 }],
      ['/api/v1/data-lakes', { limit: 5 }],
      ['/api/v1/files', { limit: 5, search: 'x' }],
    ]);
  });

  it('encodes ids into one path segment and refuses route-changing ones', async () => {
    const get = vi.fn().mockResolvedValue({ id: 'a' });
    const post = vi.fn().mockResolvedValue({ results: [] });
    const client = new LibraryApiClient(apiWith(get, post));
    await client.getArtifact('artifact html', undefined);
    await client.getArtifact('a1', 3);
    await client.searchLake('my-lake', { query: 'q', top_k: 3 });
    expect(get.mock.calls.map(call => call[0])).toEqual([
      '/api/v1/artifacts/artifact%20html',
      '/api/v1/artifacts/a1/versions/3',
    ]);
    expect(post).toHaveBeenCalledWith('/api/v1/data-lakes/my-lake/search', { query: 'q', top_k: 3 }, expect.anything());
    for (const bad of ['..', 'a/b', 'a%2Fb', '']) {
      await expect(client.getFile(bad)).rejects.toBeInstanceOf(LibraryApiError);
    }
  });

  it('downloads only the first maxBytes of an https link, without credentials', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(new Response('abcdefghij', { status: 200, headers: { 'content-range': 'bytes 0-9/10' } }));
    const client = new LibraryApiClient(apiWith(), fetchImpl);
    const got = await client.download('https://storage.example.com/x?sig=1', 4, new AbortController().signal);
    expect(Buffer.from(got.bytes).toString()).toBe('abcd');
    expect(fetchImpl.mock.calls[0][1]).toMatchObject({
      credentials: 'omit',
      redirect: 'error',
      headers: { Range: 'bytes=0-3' },
    });
  });

  it('refuses plain http to a foreign host and links with credentials', async () => {
    const fetchImpl = vi.fn();
    const client = new LibraryApiClient(apiWith(), fetchImpl);
    const signal = new AbortController().signal;
    await expect(client.download('http://evil.example.com/x', 4, signal)).rejects.toThrow('not https');
    await expect(client.download('https://u:p@storage.example.com/x', 4, signal)).rejects.toThrow('credentials');
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('toLibraryError', () => {
  it('maps the session and HTTP failures', () => {
    expect(toLibraryError(new SessionRevokedError('revoked'), 'Listing').message).toBe(LIBRARY_SIGNED_OUT);
    expect(toLibraryError(axiosFailure(401), 'Listing').kind).toBe('signed-out');
    expect(toLibraryError(axiosFailure(403), 'Listing')).toMatchObject({ kind: 'forbidden', status: 403 });
    expect(toLibraryError(axiosFailure(404), 'Listing')).toMatchObject({ kind: 'not-found', status: 404 });
    expect(toLibraryError(axiosFailure(429), 'Listing').kind).toBe('rate-limited');
    expect(toLibraryError(axiosFailure(422, { errorCode: 'insufficient_credits' }), 'Searching')).toMatchObject({
      status: 422,
      errorCode: 'insufficient_credits',
    });
  });
});
