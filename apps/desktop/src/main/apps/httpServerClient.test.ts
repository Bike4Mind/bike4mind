import type { AuthenticatedApiClient } from '@bike4mind/client-auth';
import { describe, expect, it, vi } from 'vitest';
import { createHttpInstalledAppsServer } from './httpServerClient';
import { BundleFileRejectedError } from './serverClient';

const URL_OK = 'https://files.example.com/bundle/index.html?signature=abc';

function respond(
  body: ConstructorParameters<typeof Response>[0],
  init: ResponseInit & { url?: string } = {}
): Response {
  const response = new Response(body, init);
  if (init.url) Object.defineProperty(response, 'url', { value: init.url });
  return response;
}

/** A body that streams `chunks` with no Content-Length, as a chunked response would. */
function streamed(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

function server(fetch: (url: string, init: RequestInit) => Promise<Response>) {
  return createHttpInstalledAppsServer({ getApiClient: () => null, fetch: vi.fn(fetch) });
}

describe('downloadFile', () => {
  it('fetches without credentials and returns the bytes', async () => {
    const fetch = vi.fn(async () => respond(new Uint8Array([1, 2, 3]), { url: URL_OK }));
    const client = createHttpInstalledAppsServer({ getApiClient: () => null, fetch });
    expect(await client.downloadFile(URL_OK, { size: 3 })).toEqual(new Uint8Array([1, 2, 3]));
    expect(fetch).toHaveBeenCalledWith(URL_OK, expect.objectContaining({ credentials: 'omit' }));
  });

  it('refuses a URL that is not https without fetching it', async () => {
    const fetch = vi.fn();
    const client = createHttpInstalledAppsServer({ getApiClient: () => null, fetch });
    for (const url of ['http://files.example.com/a', 'file:///etc/hosts', 'not a url']) {
      await expect(client.downloadFile(url, { size: 1 })).rejects.toMatchObject({ detail: 'malformed' });
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it('refuses a body that ended up on a non-https URL', async () => {
    const client = server(async () => respond('x', { url: 'http://files.example.com/a' }));
    await expect(client.downloadFile(URL_OK, { size: 1 })).rejects.toBeInstanceOf(BundleFileRejectedError);
  });

  it('refuses a body larger than declared, by header or as it streams, before buffering it', async () => {
    const byHeader = server(async () =>
      respond(streamed([new Uint8Array(2)]), { headers: { 'content-length': '5000000' }, url: URL_OK })
    );
    await expect(byHeader.downloadFile(URL_OK, { size: 2 })).rejects.toMatchObject({ detail: 'file_mismatch' });

    let pulled = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        controller.enqueue(new Uint8Array(1024));
      },
    });
    const byStream = server(async () => respond(endless, { url: URL_OK }));
    await expect(byStream.downloadFile(URL_OK, { size: 4096 })).rejects.toMatchObject({ detail: 'file_mismatch' });
    expect(pulled).toBeLessThan(10);
  });

  it('bounds the download with a timeout and reports a body cut off midway as a network failure', async () => {
    let signal: AbortSignal | null | undefined;
    const stalled = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(1));
        controller.error(new DOMException('The operation timed out.', 'TimeoutError'));
      },
    });
    const client = server(async (_url, init) => {
      signal = init.signal;
      return respond(stalled, { url: URL_OK });
    });

    await expect(client.downloadFile(URL_OK, { size: 10 })).rejects.toMatchObject({ failure: { kind: 'network' } });
    expect(signal).toBeInstanceOf(AbortSignal);
  });

  it('reports an error status and a network failure as server failures', async () => {
    await expect(
      server(async () => respond('no', { status: 403, url: URL_OK })).downloadFile(URL_OK, { size: 2 })
    ).rejects.toMatchObject({ failure: { kind: 'http', status: 403 } });
    await expect(
      server(async () => {
        throw new Error('ECONNRESET');
      }).downloadFile(URL_OK, { size: 2 })
    ).rejects.toMatchObject({ failure: { kind: 'network' } });
  });
});

describe('installApp', () => {
  it('posts the request and carries the server sentence of a refusal', async () => {
    const post = vi.fn(async () => {
      throw Object.assign(new Error('Request failed with status code 409'), {
        isAxiosError: true,
        response: { status: 409, data: { error: 'Already installed' } },
      });
    });
    const client = createHttpInstalledAppsServer({
      getApiClient: () => ({ post }) as unknown as AuthenticatedApiClient,
      fetch: vi.fn(),
    });
    const request = { artifact_id: 'a', artifact_version: 1, grants: [] };

    await expect(client.installApp(request)).rejects.toMatchObject({
      failure: { kind: 'http', status: 409, serverMessage: 'Already installed' },
    });
    expect(post).toHaveBeenCalledWith('/api/v1/installed-apps', request, expect.anything());
  });
});

describe('fetchAvailability', () => {
  it('asks the availability route about one artifact', async () => {
    const get = vi.fn(async () => ({ available: true }));
    const client = createHttpInstalledAppsServer({
      getApiClient: () => ({ get }) as unknown as AuthenticatedApiClient,
      fetch: vi.fn(),
    });
    expect(await client.fetchAvailability('art-1')).toEqual({ available: true });
    expect(get).toHaveBeenCalledWith(
      '/api/v1/installed-apps/availability',
      expect.objectContaining({ params: { artifact_id: 'art-1' } })
    );
  });
});
