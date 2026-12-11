import axios, { AxiosError, AxiosHeaders } from 'axios';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AuthenticatedApiClient } from '@bike4mind/client-auth';
import { FileTooLargeError, FilesApiClient } from './FilesApiClient';

const ID = 'a'.repeat(24);
const NOW = '2026-11-20T10:00:00.000Z';

const created = { id: ID, upload_url: 'https://s3.example.test/put?sig=1', upload_url_expires_at: NOW };

function fileBody(status: string) {
  return {
    id: ID,
    file_name: 'a.mp4',
    mime_type: 'video/mp4',
    file_size: 4,
    moderation_status: status,
    download_url: status === 'clean' ? 'https://s3.example.test/get' : null,
    download_url_expires_at: status === 'clean' ? NOW : null,
    created_at: NOW,
  };
}

function setup(statuses: string[]) {
  const queue = [...statuses];
  const get = vi.fn(async () => fileBody(queue.shift() ?? 'pending'));
  const post = vi.fn(async (): Promise<unknown> => created);
  const api = { get, post, getAxiosInstance: () => ({ defaults: { baseURL: 'https://api.example.test' } }) };
  return { client: new FilesApiClient(api as unknown as AuthenticatedApiClient), get, post };
}

const bytes = Buffer.from('abcd');

afterEach(() => vi.restoreAllMocks());

describe('FilesApiClient.upload', () => {
  it('uploads, then polls until the file is clean', async () => {
    const put = vi.spyOn(axios, 'put').mockResolvedValue({ status: 200 });
    const { client, get, post } = setup(['pending', 'pending', 'clean']);
    const result = await client.upload('a.mp4', 'video/mp4', bytes, {
      action: 'Uploading',
      purpose: 'studio_deliverable',
      pollMs: 0,
    });
    expect(result).toEqual({ id: ID });
    expect(get).toHaveBeenCalledTimes(3);
    expect(post).toHaveBeenCalledWith(
      '/api/v1/files',
      { file_name: 'a.mp4', mime_type: 'video/mp4', file_size: 4, purpose: 'studio_deliverable' },
      expect.anything()
    );
    const [url, body, config] = put.mock.calls[0];
    expect(url).toBe(created.upload_url);
    expect(body).toBe(bytes);
    expect(config?.headers).toEqual({ 'Content-Type': 'video/mp4', 'If-None-Match': '*' });
  });

  it('bounds the byte PUT at 5 minutes and the JSON calls at 60 s', async () => {
    const put = vi.spyOn(axios, 'put').mockResolvedValue({ status: 200 });
    const { client, get, post } = setup(['clean']);
    await client.upload('a.mp4', 'video/mp4', bytes, { action: 'Uploading', pollMs: 0 });
    expect(put.mock.calls[0]?.[2]).toMatchObject({ timeout: 300_000 });
    expect(post).toHaveBeenCalledWith('/api/v1/files', expect.anything(), { timeout: 60_000 });
    expect(get).toHaveBeenCalledWith(`/api/v1/files/${ID}`, expect.objectContaining({ timeout: 60_000 }));
  });

  it('sends no purpose unless one is given', async () => {
    vi.spyOn(axios, 'put').mockResolvedValue({ status: 200 });
    const { client, post } = setup(['clean']);
    await client.upload('a.png', 'image/png', bytes, { action: 'Uploading', pollMs: 0 });
    expect(post).toHaveBeenCalledWith(
      '/api/v1/files',
      { file_name: 'a.png', mime_type: 'image/png', file_size: 4 },
      expect.anything()
    );
  });

  it('stops polling after maxPolls', async () => {
    vi.spyOn(axios, 'put').mockResolvedValue({ status: 200 });
    const { client, get } = setup([]);
    await expect(
      client.upload('a.mp4', 'video/mp4', bytes, { action: 'Uploading', pollMs: 0, maxPolls: 4 })
    ).rejects.toThrow(/still being checked/);
    expect(get).toHaveBeenCalledTimes(4);
  });

  it('fails at once when the file is blocked', async () => {
    vi.spyOn(axios, 'put').mockResolvedValue({ status: 200 });
    const { client, get } = setup(['scanning', 'blocked']);
    await expect(client.upload('a.mp4', 'video/mp4', bytes, { action: 'Uploading', pollMs: 0 })).rejects.toThrow(
      /blocked/
    );
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('aborts the poll when the signal fires', async () => {
    vi.spyOn(axios, 'put').mockResolvedValue({ status: 200 });
    const { client, get } = setup([]);
    const controller = new AbortController();
    get.mockImplementation(async () => {
      controller.abort();
      return fileBody('pending');
    });
    await expect(
      client.upload('a.mp4', 'video/mp4', bytes, { action: 'Uploading', pollMs: 5_000, signal: controller.signal })
    ).rejects.toThrow(/cancel/i);
    expect(get).toHaveBeenCalledTimes(1);
  });
});

describe('FilesApiClient.create', () => {
  it('turns file_too_large into FileTooLargeError with the server limit', async () => {
    const headers = new AxiosHeaders();
    const refusal = new AxiosError('Request failed', 'ERR', undefined, undefined, {
      status: 400,
      statusText: '',
      headers,
      config: { headers },
      data: { errorCode: 'file_too_large', limit_bytes: 31_457_280, requested_bytes: 40_000_000 },
    });
    const { client, post } = setup([]);
    post.mockRejectedValue(refusal);
    const error = await client.create('big.mp4', 'video/mp4', bytes, 'Uploading').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(FileTooLargeError);
    expect(error).toMatchObject({ limitBytes: 31_457_280, requestedBytes: 40_000_000 });
    expect((error as FileTooLargeError).message).toBe('big.mp4 is 38.1 MB; this server accepts files under 30 MB.');
  });
});
