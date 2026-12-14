import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Octokit } from '@octokit/rest';
import { createOctokitTimeoutFetch } from './octokitTimeout';

const quietLog = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
const okResponse = () =>
  new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });

/** A fetch that never answers on its own, only rejecting when its signal aborts: a hung GitHub call. */
const stalledFetch: typeof fetch = (_input, init) =>
  new Promise((_, reject) => {
    const signal = init?.signal;
    if (!signal) return; // no signal: hangs forever, as Octokit did with `request.timeout`
    if (signal.aborted) return reject(signal.reason); // as fetch does for an already-aborted signal
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });

describe('createOctokitTimeoutFetch', () => {
  let server: http.Server | undefined;

  afterEach(async () => {
    if (server) {
      server.closeAllConnections();
      await new Promise(resolve => server!.close(resolve));
      server = undefined;
    }
  });

  it('stops a request to a server that accepts the connection and never answers, near the timeout', async () => {
    server = http.createServer(() => {});
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const octokit = new Octokit({
      baseUrl: `http://127.0.0.1:${port}`,
      log: quietLog,
      request: { fetch: createOctokitTimeoutFetch(200) },
    });

    const started = Date.now();
    await expect(octokit.request('GET /rate_limit')).rejects.toMatchObject({ status: 500 });
    const elapsed = Date.now() - started;

    expect(elapsed).toBeGreaterThanOrEqual(150);
    expect(elapsed).toBeLessThan(2000);
  });

  it('returns the whole body when the headers arrive in time and the body takes longer than the timeout', async () => {
    // Headers at once, the body after the timeout: an abort here would be swallowed by Octokit's
    // body read and resolve as a 200 with empty data.
    const tree = { sha: 'abc', truncated: false, tree: [{ path: 'README.md', type: 'blob' }] };
    server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.flushHeaders();
      setTimeout(() => res.end(JSON.stringify(tree)), 400);
    });
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const octokit = new Octokit({
      baseUrl: `http://127.0.0.1:${port}`,
      log: quietLog,
      request: { fetch: createOctokitTimeoutFetch(100) },
    });

    const response = await octokit.request('GET /repos/{owner}/{repo}/git/trees/{tree_sha}', {
      owner: 'acme',
      repo: 'widgets',
      tree_sha: 'abc',
    });

    expect(response.status).toBe(200);
    expect(response.data).toEqual(tree);
  });

  it('does not abort the request once the response has arrived', async () => {
    const baseFetch = vi.fn<typeof fetch>(async () => okResponse());
    const timeoutFetch = createOctokitTimeoutFetch(50, baseFetch);

    await timeoutFetch('https://api.github.com/rate_limit', { method: 'GET' });
    await new Promise(resolve => setTimeout(resolve, 100));

    expect(baseFetch.mock.calls[0]![1]!.signal!.aborted).toBe(false);
  });

  it('rejects a stalled request with a timeout error', async () => {
    const octokit = new Octokit({ log: quietLog, request: { fetch: createOctokitTimeoutFetch(50, stalledFetch) } });

    await expect(octokit.request('GET /rate_limit')).rejects.toMatchObject({
      status: 500,
      message: expect.stringMatching(/timeout/i),
    });
  });

  it('makes a fresh timeout per request, so a long-lived client keeps working after the first timeout elapses', async () => {
    const baseFetch = vi.fn<typeof fetch>(async () => okResponse());
    const octokit = new Octokit({ log: quietLog, request: { fetch: createOctokitTimeoutFetch(50, baseFetch) } });

    await octokit.request('GET /rate_limit');
    await new Promise(resolve => setTimeout(resolve, 100));
    await expect(octokit.request('GET /rate_limit')).resolves.toMatchObject({ status: 200 });

    const [first, second] = baseFetch.mock.calls.map(([, init]) => init?.signal);
    expect(first).toBeInstanceOf(AbortSignal);
    expect(second).toBeInstanceOf(AbortSignal);
    expect(second).not.toBe(first);
    expect(second!.aborted).toBe(false);
  });

  it("still aborts on the caller's own signal, well before the timeout", async () => {
    const octokit = new Octokit({
      log: quietLog,
      request: { fetch: createOctokitTimeoutFetch(60_000, stalledFetch) },
    });
    const controller = new AbortController();

    const pending = octokit.request('GET /rate_limit', { request: { signal: controller.signal } });
    controller.abort();

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('returns the response of a request that answers in time, with the request it was given', async () => {
    const baseFetch = vi.fn<typeof fetch>(async () => okResponse());
    const octokit = new Octokit({ log: quietLog, request: { fetch: createOctokitTimeoutFetch(1_000, baseFetch) } });

    const response = await octokit.request('GET /repos/{owner}/{repo}', { owner: 'acme', repo: 'widgets' });

    expect(response.data).toEqual({ ok: true });
    expect(baseFetch).toHaveBeenCalledWith(
      'https://api.github.com/repos/acme/widgets',
      expect.objectContaining({ method: 'GET', signal: expect.any(AbortSignal) })
    );
  });

  it('uses the global fetch at call time when no base fetch is given', async () => {
    const globalFetch = vi.fn<typeof fetch>(async () => okResponse());
    const timeoutFetch = createOctokitTimeoutFetch(1_000);
    vi.stubGlobal('fetch', globalFetch);
    try {
      await timeoutFetch('https://api.github.com/rate_limit', { method: 'GET' });
    } finally {
      vi.unstubAllGlobals();
    }

    expect(globalFetch).toHaveBeenCalledWith(
      'https://api.github.com/rate_limit',
      expect.objectContaining({ method: 'GET', signal: expect.any(AbortSignal) })
    );
  });
});
