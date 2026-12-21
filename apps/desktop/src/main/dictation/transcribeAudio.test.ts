import { describe, expect, it, vi } from 'vitest';
import { AxiosError, AxiosHeaders, type AxiosInstance, type InternalAxiosRequestConfig } from 'axios';
import { transcribeAudio } from './transcribeAudio';

const AUDIO = new Uint8Array([1, 2, 3, 4]);

const MINTED = {
  upload_url: 'https://bucket.example.com/',
  upload_fields: { key: 'transcribe-uploads/u1/a.webm', Policy: 'p' },
  file_key: 'transcribe-uploads/u1/a.webm',
  expires_at: '2026-12-17T12:05:00.000Z',
};

function httpError(status: number, data: unknown = {}): AxiosError {
  const config = { headers: new AxiosHeaders() } as InternalAxiosRequestConfig;
  return new AxiosError(
    `status ${status}`,
    'ERR_BAD_REQUEST',
    config,
    {},
    {
      status,
      statusText: '',
      data,
      headers: {},
      config,
    }
  );
}

function setup(baseURL = 'https://app.example.com') {
  const post = vi.fn();
  const api = { post, getAxiosInstance: () => ({ defaults: { baseURL } }) as unknown as AxiosInstance };
  const fetchImpl = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
  return { api, post, fetchImpl, options: { fetchImpl: fetchImpl as unknown as typeof fetch } };
}

describe('transcribeAudio', () => {
  it('mints an upload, posts the audio with every field before the file and no Authorization, then transcribes', async () => {
    const { api, post, fetchImpl, options } = setup();
    post.mockResolvedValueOnce(MINTED).mockResolvedValueOnce({ text: 'hello there' });

    expect(await transcribeAudio(api, AUDIO, options)).toEqual({ ok: true, text: 'hello there' });

    expect(post).toHaveBeenNthCalledWith(
      1,
      '/api/v1/transcriptions/uploads',
      { mime_type: 'audio/webm', file_size: 4 },
      expect.anything()
    );
    expect(post).toHaveBeenNthCalledWith(2, '/api/v1/transcriptions', { file_key: MINTED.file_key }, expect.anything());
    const [target, init] = fetchImpl.mock.calls[0] as [URL, RequestInit];
    expect(target.href).toBe('https://bucket.example.com/');
    expect(init.method).toBe('POST');
    expect(init.headers).toBeUndefined();
    const names = [...(init.body as FormData).keys()];
    expect(names).toEqual(['key', 'Policy', 'file']);
  });

  it('reports insufficient credits from either call', async () => {
    const mint = setup();
    mint.post.mockRejectedValueOnce(httpError(422, { errorCode: 'insufficient_credits' }));
    expect(await transcribeAudio(mint.api, AUDIO, mint.options)).toEqual({ ok: false, reason: 'no-credits' });

    const run = setup();
    run.post.mockResolvedValueOnce(MINTED).mockRejectedValueOnce(httpError(422, { errorCode: 'insufficient_credits' }));
    expect(await transcribeAudio(run.api, AUDIO, run.options)).toEqual({ ok: false, reason: 'no-credits' });
  });

  it.each([
    ['a 422 that is not about credits', httpError(422, { errorCode: 'other' })],
    ['a gateway timeout', httpError(504)],
    ['a network failure', new Error('offline')],
  ])('fails on %s', async (_name, error) => {
    const { api, post, options } = setup();
    post.mockResolvedValueOnce(MINTED).mockRejectedValueOnce(error);
    expect(await transcribeAudio(api, AUDIO, options)).toEqual({ ok: false, reason: 'failed' });
  });

  it('fails without transcribing when storage refuses the audio', async () => {
    const { api, post, fetchImpl, options } = setup();
    post.mockResolvedValueOnce(MINTED);
    fetchImpl.mockResolvedValueOnce(new Response(null, { status: 403 }));
    expect(await transcribeAudio(api, AUDIO, options)).toEqual({ ok: false, reason: 'failed' });
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('fails on a response that is not the contract shape', async () => {
    const { api, post, fetchImpl, options } = setup();
    post.mockResolvedValueOnce({ nope: true });
    expect(await transcribeAudio(api, AUDIO, options)).toEqual({ ok: false, reason: 'failed' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('resolves a same-origin upload path against the API base', async () => {
    const { api, post, fetchImpl, options } = setup('http://localhost:3000');
    post.mockResolvedValueOnce({ ...MINTED, upload_url: '/upload' }).mockResolvedValueOnce({ text: 'x' });
    await transcribeAudio(api, AUDIO, options);
    expect((fetchImpl.mock.calls[0] as [URL])[0].href).toBe('http://localhost:3000/upload');
  });

  it('never downgrades to plain http when the API is on https', async () => {
    const { api, post, fetchImpl, options } = setup();
    post.mockResolvedValueOnce({ ...MINTED, upload_url: 'http://bucket.example.com/' });
    expect(await transcribeAudio(api, AUDIO, options)).toEqual({ ok: false, reason: 'failed' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
