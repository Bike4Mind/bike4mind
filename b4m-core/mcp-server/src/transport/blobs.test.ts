import { describe, expect, it, vi } from 'vitest';
import { assertBlobHost, BlobHostError, createFetchBlobs } from './blobs';

const BASE = 'https://app.example.com';
const STORAGE = 'https://bucket.storage.example.net';

describe('assertBlobHost', () => {
  it('allows the deployment origin, a listed storage origin and a relative proxy path', () => {
    expect(assertBlobHost(`${STORAGE}/drafts/x?sig=1`, BASE, [STORAGE]).origin).toBe(STORAGE);
    expect(assertBlobHost('/api/publish/artifact/draft-upload?draftId=d', BASE, []).origin).toBe(BASE);
    expect(assertBlobHost('http://localhost:3000/x', 'http://localhost:3000', []).origin).toBe('http://localhost:3000');
    expect(assertBlobHost('/x', 'http://b4m.lan', []).origin).toBe('http://b4m.lan');
  });
  it.each([
    ['a foreign host', 'https://evil.example.org/x'],
    ['a look-alike subdomain', 'https://bucket.storage.example.net.evil.org/x'],
    ['embedded credentials', 'https://user:pass@bucket.storage.example.net/x'],
    ['plain http on a listed non-local host', 'http://bucket.storage.example.net/x'],
    ['plain http to the https deployment host', 'http://app.example.com/x'],
    ['another port', 'https://bucket.storage.example.net:8443/x'],
    ['a non-http scheme', 'file:///etc/passwd'],
  ])('refuses %s', (_name, url) => {
    expect(() => assertBlobHost(url, BASE, [STORAGE])).toThrow(BlobHostError);
  });

  it("with 'any-https' allows any https origin but still refuses plain http, credentials and other schemes", () => {
    expect(assertBlobHost('https://elsewhere.example.org/x', BASE, 'any-https').host).toBe('elsewhere.example.org');
    for (const url of [
      'http://bucket.storage.example.net/x',
      'https://user:pass@bucket.storage.example.net/x',
      'file:///etc/passwd',
    ]) {
      expect(() => assertBlobHost(url, BASE, 'any-https')).toThrow(BlobHostError);
    }
  });
});

describe('createFetchBlobs', () => {
  const ok = (body: BodyInit | null = null, headers: Record<string, string> = {}) =>
    vi.fn(async () => new Response(body, { status: 200, headers }));

  it('GETs an allowed URL without following redirects', async () => {
    const fetch = ok('hello');
    const blobs = createFetchBlobs({ baseUrl: BASE, allowedOrigins: [STORAGE], fetch });
    const res = await blobs.get(`${STORAGE}/f`);
    expect(new TextDecoder().decode(res.bytes)).toBe('hello');
    expect((fetch.mock.calls[0] as unknown as [URL, RequestInit])[1].redirect).toBe('error');
  });

  it('sends the GET request headers it is given', async () => {
    const fetch = ok('he');
    const blobs = createFetchBlobs({ baseUrl: BASE, allowedOrigins: [STORAGE], fetch });
    await blobs.get(`${STORAGE}/f`, undefined, { Range: 'bytes=0-1' });
    expect((fetch.mock.calls[0] as unknown as [URL, RequestInit])[1].headers).toEqual({ Range: 'bytes=0-1' });
  });

  it('refuses a foreign host before any request', async () => {
    const fetch = ok();
    const blobs = createFetchBlobs({ baseUrl: BASE, allowedOrigins: async () => [STORAGE], fetch });
    await expect(blobs.get('https://evil.example.org/x')).rejects.toThrow(BlobHostError);
    await expect(blobs.put('https://evil.example.org/x', { body: new Uint8Array(1) })).rejects.toThrow(BlobHostError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('resolves an allowed URL to absolute and refuses a foreign one, without a request', async () => {
    const fetch = ok();
    const blobs = createFetchBlobs({ baseUrl: BASE, allowedOrigins: [STORAGE], fetch });
    expect(await blobs.resolve('/api/x?y=1')).toBe(`${BASE}/api/x?y=1`);
    await expect(blobs.resolve('https://evil.example.org/x')).rejects.toThrow(BlobHostError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('refuses an oversize body either way', async () => {
    const fetch = ok(new Uint8Array(10));
    const blobs = createFetchBlobs({ baseUrl: BASE, allowedOrigins: [STORAGE], fetch, maxBytes: 4 });
    await expect(blobs.get(`${STORAGE}/f`)).rejects.toThrow(/limit/);
    await expect(blobs.put(`${STORAGE}/f`, { body: new Uint8Array(5) })).rejects.toThrow(/limit/);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('refuses a declared content-length over the cap without reading the body', async () => {
    const fetch = ok('x', { 'content-length': '999' });
    const blobs = createFetchBlobs({ baseUrl: BASE, allowedOrigins: [STORAGE], fetch, maxBytes: 4 });
    await expect(blobs.get(`${STORAGE}/f`)).rejects.toThrow(/999 bytes/);
  });

  it('PUTs the bytes and headers to a resolved relative URL', async () => {
    const fetch = ok();
    const blobs = createFetchBlobs({ baseUrl: BASE, allowedOrigins: [], fetch });
    const res = await blobs.put('/api/publish/artifact/draft-upload?draftId=d', {
      headers: { 'x-upload-token': 't' },
      body: new Uint8Array([1, 2]),
    });
    expect(res.status).toBe(200);
    const [url, init] = fetch.mock.calls[0] as unknown as [URL, RequestInit];
    expect(String(url)).toBe(`${BASE}/api/publish/artifact/draft-upload?draftId=d`);
    expect(init).toMatchObject({ method: 'PUT', headers: { 'x-upload-token': 't' }, redirect: 'error' });
  });
});
