import { afterEach, describe, expect, it, vi } from 'vitest';
import { AxiosError, AxiosHeaders, type AxiosInstance, type InternalAxiosRequestConfig } from 'axios';
import { uploadWebFile, type WebUploadOptions } from './webFileUpload';

const FILE = { name: 'notes.txt', mediaType: 'text/plain', bytes: Buffer.from('hello') };

function httpError(status: number, data: unknown = {}, headers: Record<string, string> = {}): AxiosError {
  const config = { headers: new AxiosHeaders() } as InternalAxiosRequestConfig;
  return new AxiosError(
    `Request failed with status code ${status}`,
    'ERR_BAD_REQUEST',
    config,
    {},
    {
      status,
      statusText: '',
      data,
      headers,
      config,
    }
  );
}

function setup(statuses: Array<string | null> = ['clean']) {
  const post = vi.fn().mockResolvedValue({ data: { id: 'f1', upload_url: 'https://bucket.example.com/put?sig=1' } });
  const get = vi.fn();
  for (const s of statuses) get.mockResolvedValueOnce({ data: { moderation_status: s } });
  const axios = { post, get, defaults: { baseURL: 'https://app.example.com' } } as unknown as AxiosInstance;
  const fetchImpl = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
  // The poll deadline reads Date.now, so each sleep moves that clock instead of spending real time.
  let now = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const sleep = vi.fn(async (ms: number) => {
    now += ms;
  });
  const controller = new AbortController();
  const opts = (extra: Partial<WebUploadOptions> = {}): WebUploadOptions => ({
    signal: controller.signal,
    fetchImpl: fetchImpl as unknown as typeof fetch,
    sleep,
    pollMs: 1000,
    ...extra,
  });
  return { axios, post, get, fetchImpl, sleep, controller, opts };
}

describe('uploadWebFile', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('registers, PUTs without Authorization and with If-None-Match, then polls until clean', async () => {
    const { axios, post, get, fetchImpl, opts } = setup(['pending', 'scanning', 'clean']);
    const states: string[] = [];
    const result = await uploadWebFile(axios, FILE, opts({ onState: s => states.push(s) }));

    expect(result).toEqual({ ok: true, id: 'f1' });
    expect(post).toHaveBeenCalledWith(
      '/api/v1/files',
      { file_name: 'notes.txt', mime_type: 'text/plain', file_size: 5 },
      expect.anything()
    );
    const [url, init] = fetchImpl.mock.calls[0];
    expect(String(url)).toBe('https://bucket.example.com/put?sig=1');
    expect(init.method).toBe('PUT');
    expect(init.headers).toEqual({ 'Content-Type': 'text/plain', 'If-None-Match': '*' });
    expect(Object.keys(init.headers).map(k => k.toLowerCase())).not.toContain('authorization');
    expect(get).toHaveBeenCalledTimes(3);
    expect(states).toEqual(['registering', 'uploading', 'scanning', 'done']);
  });

  it('resolves a relative upload path against the API base (self-host)', async () => {
    const { axios, post, fetchImpl, opts } = setup();
    post.mockResolvedValue({ data: { id: 'f1', upload_url: '/api/files/put/f1?token=t' } });
    await uploadWebFile(axios, FILE, opts());
    expect(String(fetchImpl.mock.calls[0][0])).toBe('https://app.example.com/api/files/put/f1?token=t');
  });

  it('refuses a plain-http upload URL when the API is on https, without sending the bytes', async () => {
    const { axios, post, fetchImpl, opts } = setup();
    post.mockResolvedValue({ data: { id: 'f1', upload_url: 'http://127.0.0.1:9000/put?sig=1' } });
    expect(await uploadWebFile(axios, FILE, opts())).toMatchObject({ ok: false, refusal: 'failed' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('allows a plain-http object store on another port when the API is on http (self-host)', async () => {
    const { axios, post, fetchImpl, opts } = setup();
    axios.defaults.baseURL = 'http://localhost:3000';
    post.mockResolvedValue({ data: { id: 'f1', upload_url: 'http://localhost:9000/bucket/f1?sig=1' } });
    expect(await uploadWebFile(axios, FILE, opts())).toEqual({ ok: true, id: 'f1' });
    expect(String(fetchImpl.mock.calls[0][0])).toBe('http://localhost:9000/bucket/f1?sig=1');
  });

  it('refuses a non-http upload URL scheme', async () => {
    const { axios, post, fetchImpl, opts } = setup();
    axios.defaults.baseURL = 'http://localhost:3000';
    post.mockResolvedValue({ data: { id: 'f1', upload_url: 'file:///etc/passwd' } });
    expect(await uploadWebFile(axios, FILE, opts())).toMatchObject({ ok: false, refusal: 'failed' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('allows a plain-http upload URL on the API origin (self-host)', async () => {
    const { axios, post, fetchImpl, opts } = setup();
    axios.defaults.baseURL = 'http://localhost:3000';
    post.mockResolvedValue({ data: { id: 'f1', upload_url: '/api/files/put/f1?token=t' } });
    expect(await uploadWebFile(axios, FILE, opts())).toEqual({ ok: true, id: 'f1' });
    expect(String(fetchImpl.mock.calls[0][0])).toBe('http://localhost:3000/api/files/put/f1?token=t');
  });

  it('treats a 412 PUT as already uploaded', async () => {
    const { axios, fetchImpl, opts } = setup();
    fetchImpl.mockResolvedValue(new Response(null, { status: 412 }));
    expect(await uploadWebFile(axios, FILE, opts())).toEqual({ ok: true, id: 'f1' });
  });

  it('fails on an expired upload URL (403)', async () => {
    const { axios, fetchImpl, opts } = setup();
    fetchImpl.mockResolvedValue(new Response(null, { status: 403 }));
    expect(await uploadWebFile(axios, FILE, opts())).toMatchObject({ ok: false, refusal: 'failed' });
  });

  it('refuses a blocked file', async () => {
    const { axios, opts } = setup(['pending', 'blocked']);
    expect(await uploadWebFile(axios, FILE, opts())).toMatchObject({ ok: false, refusal: 'blocked' });
  });

  it.each([
    [{ error: 'Storage limit reached', errorCode: 'storage_limit_exceeded' }, 'quota'],
    [{ error: 'Org storage', errorCode: 'org_storage_limit_exceeded' }, 'quota'],
    [{ error: 'File size exceeds maximum file size', errorCode: 'file_too_large' }, 'too-large'],
    [{ error: 'File type not supported' }, 'unsupported'],
  ])('maps a 400 %j to %s', async (data, refusal) => {
    const { axios, post, fetchImpl, opts } = setup();
    post.mockRejectedValue(httpError(400, data));
    const result = await uploadWebFile(axios, FILE, opts());
    expect(result).toMatchObject({ ok: false, refusal });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    [{ error: 'Validation failed' }, 'unsupported'],
    [{ error: 'file_size: exceeds maximum file size' }, 'too-large'],
  ])('maps a 422 schema rejection %j to %s', async (data, refusal) => {
    const { axios, post, fetchImpl, opts } = setup();
    post.mockRejectedValue(httpError(422, data));
    const result = await uploadWebFile(axios, FILE, opts());
    expect(result).toMatchObject({ ok: false, refusal });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('never surfaces raw server text in the detail', async () => {
    const { axios, post, opts } = setup();
    post.mockRejectedValue(httpError(400, { error: 'x'.repeat(500) }));
    const result = await uploadWebFile(axios, FILE, opts());
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.detail.length).toBeLessThan(200);
  });

  it('retries a 429 once when Retry-After is short', async () => {
    const { axios, post, sleep, opts } = setup();
    post
      .mockRejectedValueOnce(httpError(429, {}, { 'retry-after': '2' }))
      .mockResolvedValue({ data: { id: 'f1', upload_url: 'https://bucket.example.com/put' } });
    expect(await uploadWebFile(axios, FILE, opts())).toEqual({ ok: true, id: 'f1' });
    expect(post).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(2000, expect.anything());
  });

  it('gives up on a 429 with a long Retry-After', async () => {
    const { axios, post, opts } = setup();
    post.mockRejectedValue(httpError(429, {}, { 'retry-after': '60' }));
    expect(await uploadWebFile(axios, FILE, opts())).toMatchObject({ ok: false, refusal: 'rate-limited' });
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('reports offline when the server cannot be reached', async () => {
    const { axios, post, opts } = setup();
    post.mockRejectedValue(new AxiosError('getaddrinfo ENOTFOUND', 'ENOTFOUND'));
    expect(await uploadWebFile(axios, FILE, opts())).toMatchObject({ ok: false, refusal: 'offline' });
  });

  it('times out when scanning never finishes', async () => {
    const { axios, get, opts } = setup([]);
    get.mockResolvedValue({ data: { moderation_status: null } });
    const result = await uploadWebFile(axios, FILE, opts({ timeoutMs: 3000 }));
    expect(result).toMatchObject({ ok: false, refusal: 'timeout' });
    expect(get.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('stops with cancelled when aborted mid-poll', async () => {
    const { axios, get, sleep, controller, opts } = setup([]);
    get.mockResolvedValue({ data: { moderation_status: 'pending' } });
    sleep.mockImplementationOnce(async () => controller.abort());
    expect(await uploadWebFile(axios, FILE, opts())).toMatchObject({ ok: false, refusal: 'cancelled' });
    expect(get).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['blocked', ['pending', 'blocked']],
    ['timeout', null],
  ] as const)('names the landed file on a %s after the PUT', async (refusal, statuses) => {
    const { axios, get, opts } = setup(statuses ? [...statuses] : []);
    if (!statuses) get.mockResolvedValue({ data: { moderation_status: 'pending' } });
    expect(await uploadWebFile(axios, FILE, opts({ timeoutMs: 3000 }))).toMatchObject({ ok: false, refusal, id: 'f1' });
  });

  it('names the landed file when Stop lands mid-poll', async () => {
    const { axios, get, sleep, controller, opts } = setup([]);
    get.mockResolvedValue({ data: { moderation_status: 'pending' } });
    sleep.mockImplementationOnce(async () => controller.abort());
    expect(await uploadWebFile(axios, FILE, opts())).toMatchObject({ ok: false, refusal: 'cancelled', id: 'f1' });
  });

  it('names no file when the PUT itself failed', async () => {
    const { axios, fetchImpl, opts } = setup();
    fetchImpl.mockResolvedValueOnce(new Response(null, { status: 403 }));
    const result = await uploadWebFile(axios, FILE, opts());
    expect(result).toMatchObject({ ok: false, refusal: 'failed' });
    expect(result).not.toHaveProperty('id');
  });

  it('resumes an earlier upload by polling its id without registering or PUTting again', async () => {
    const { axios, post, get, fetchImpl, opts } = setup(['clean']);
    expect(await uploadWebFile(axios, FILE, opts({ existingId: 'f0' }))).toEqual({ ok: true, id: 'f0' });
    expect(post).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(get.mock.calls[0][0]).toBe('/api/v1/files/f0');
  });

  it('refuses a zero-byte file before registering it', async () => {
    const { axios, post, opts } = setup();
    const result = await uploadWebFile(axios, { ...FILE, bytes: Buffer.alloc(0) }, opts());
    expect(result).toMatchObject({ ok: false, refusal: 'unsupported' });
    expect(post).not.toHaveBeenCalled();
  });
});
