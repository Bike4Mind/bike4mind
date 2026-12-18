import { SessionRevokedError, type AuthenticatedApiClient } from '@bike4mind/client-auth';
import { AxiosError, AxiosHeaders } from 'axios';
import { describe, expect, it, vi } from 'vitest';
import { BobApiClient, BobApiError } from './BobApiClient';

const RUN_ID = '0b9e3c1a-4f7d-4c2e-9a1b-2d3e4f5a6b7c';

const run = {
  runId: RUN_ID,
  url: 'https://acme.io',
  status: 'reading',
  progress: { done: 1, total: 5 },
  createdAt: '2026-12-17T00:00:00.000Z',
  settledAt: null,
  error: null,
  scanOnly: null,
  reportMarkdown: null,
  appPath: `/bob/run/${RUN_ID}`,
  publishedPath: null,
  visibility: null,
};

function clientWith(api: { get?: unknown; post?: unknown; getAxiosInstance?: unknown }) {
  return new BobApiClient(api as unknown as AuthenticatedApiClient);
}

function httpError(status: number, data?: unknown, headers: Record<string, string> = {}) {
  return new AxiosError(String(status), 'ERR_BAD_REQUEST', undefined, undefined, {
    status,
    statusText: '',
    data,
    headers: new AxiosHeaders(headers),
    config: { headers: new AxiosHeaders() },
  });
}

/** The host's shared error envelope for an /api path no route serves. */
function hostUnmatchedRoute() {
  return httpError(404, { error: 'No API route matches this path', request_id: 'r' });
}

async function failureOf(promise: Promise<unknown>): Promise<BobApiError> {
  const error = await promise.catch((caught: unknown) => caught);
  if (!(error instanceof BobApiError)) throw new Error(`expected a BobApiError, got ${String(error)}`);
  return error;
}

describe('BobApiClient', () => {
  it('starts a run with the minted id and the selected org', async () => {
    const post = vi.fn().mockResolvedValue({ ok: true, runId: RUN_ID });
    await clientWith({ post }).startRun({ url: 'acme.io', runId: RUN_ID, organizationId: 'org1' });
    expect(post.mock.calls[0][0]).toBe('/api/premium-bob/bob-run');
    expect(post.mock.calls[0][1]).toEqual({ url: 'acme.io', runId: RUN_ID, organizationId: 'org1' });
  });

  it('sends organizationId null for personal and omits it for the home org', async () => {
    const post = vi.fn().mockResolvedValue({ ok: true });
    await clientWith({ post }).startRun({ url: 'acme.io', runId: RUN_ID, organizationId: null });
    await clientWith({ post }).startRun({ url: 'acme.io', runId: RUN_ID });
    expect(post.mock.calls[0][1]).toEqual({ url: 'acme.io', runId: RUN_ID, organizationId: null });
    expect(post.mock.calls[1][1]).toEqual({ url: 'acme.io', runId: RUN_ID });
  });

  it("throws a 2xx { ok: false } start as a refusal in Bob's words", async () => {
    const post = vi.fn().mockResolvedValue({ ok: false, error: 'You have used your 10 runs today.' });
    const error = await failureOf(clientWith({ post }).startRun({ url: 'acme.io', runId: RUN_ID }));
    expect(error.kind).toBe('refused');
    expect(error.toFailure()).toEqual({ ok: false, kind: 'refused', error: 'You have used your 10 runs today.' });
  });

  it('reads a run through the agent view and strips unknown fields', async () => {
    const get = vi.fn().mockResolvedValue({ ok: true, run: { ...run, internal: 'x' } });
    const read = await clientWith({ get }).getRun(RUN_ID);
    expect(get.mock.calls[0][0]).toBe('/api/premium-bob/bob-run');
    expect(get.mock.calls[0][1].params).toEqual({ id: RUN_ID, view: 'agent' });
    expect(read.status).toBe('reading');
    expect(read).not.toHaveProperty('internal');
  });

  it('fails a run answered without the agent view', async () => {
    const get = vi.fn().mockResolvedValue({ ok: true, run: { _id: RUN_ID, status: 'ok' } });
    expect((await failureOf(clientWith({ get }).getRun(RUN_ID))).kind).toBe('failed');
  });

  it('reads the quota for an org, personal (empty string) and the home org (absent)', async () => {
    const get = vi.fn().mockResolvedValue({ ok: true, quota: { limit: 10, left: 7, nextSlotAt: null } });
    const client = clientWith({ get });
    expect(await client.getQuota('org1')).toEqual({ limit: 10, left: 7, nextSlotAt: null });
    await client.getQuota(null);
    await client.getQuota(undefined);
    expect(get.mock.calls.map(call => call[1].params)).toEqual([
      { quota: '', organizationId: 'org1' },
      { quota: '', organizationId: '' },
      { quota: '' },
    ]);
  });

  it('fetches screenshot bytes with their image type', async () => {
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const axiosGet = vi.fn().mockResolvedValue({ data: bytes.buffer, headers: { 'content-type': 'image/png' } });
    const shot = await clientWith({ getAxiosInstance: () => ({ get: axiosGet }) }).getScreenshot(RUN_ID, 'phone');
    expect(axiosGet.mock.calls[0][1]).toMatchObject({
      params: { id: RUN_ID, screenshot: 'phone' },
      responseType: 'arraybuffer',
    });
    expect(shot.mimeType).toBe('image/png');
    expect([...shot.bytes]).toEqual([...bytes]);
  });

  it('refuses a screenshot answered as anything but an image', async () => {
    const axiosGet = vi.fn().mockResolvedValue({ data: new ArrayBuffer(1), headers: { 'content-type': 'text/html' } });
    const error = await failureOf(
      clientWith({ getAxiosInstance: () => ({ get: axiosGet }) }).getScreenshot(RUN_ID, 'desktop')
    );
    expect(error.kind).toBe('failed');
  });

  it("decodes a screenshot's JSON error body that arrived as bytes", async () => {
    const body = new TextEncoder().encode(JSON.stringify({ ok: false, error: 'Screenshot not found.' })).buffer;
    const axiosGet = vi.fn().mockRejectedValue(httpError(404, body));
    const error = await failureOf(
      clientWith({ getAxiosInstance: () => ({ get: axiosGet }) }).getScreenshot(RUN_ID, 'desktop')
    );
    expect(error).toMatchObject({ kind: 'failed', status: 404, message: 'Screenshot not found.' });
  });

  it('treats a 401 as signed out', async () => {
    const get = vi.fn().mockRejectedValue(httpError(401, { ok: false, error: 'Authentication required.' }));
    expect((await failureOf(clientWith({ get }).getRun(RUN_ID))).kind).toBe('signed-out');
    const revoked = vi.fn().mockRejectedValue(new SessionRevokedError('revoked'));
    expect((await failureOf(clientWith({ get: revoked }).getRun(RUN_ID))).kind).toBe('signed-out');
  });

  it('reads a 404 with no error body as Bob unavailable, and one with a body as a missing run', async () => {
    const bare = vi.fn().mockRejectedValue(httpError(404, '<html>Not Found</html>'));
    expect((await failureOf(clientWith({ get: bare }).getRun(RUN_ID))).kind).toBe('unavailable');
    const hostMiss = vi.fn().mockRejectedValue(hostUnmatchedRoute());
    expect((await failureOf(clientWith({ get: hostMiss }).getRun(RUN_ID))).kind).toBe('unavailable');
    const hostMissPost = vi.fn().mockRejectedValue(hostUnmatchedRoute());
    expect((await failureOf(clientWith({ post: hostMissPost }).startRun({ url: 'acme.io', runId: RUN_ID }))).kind).toBe(
      'unavailable'
    );
    const missing = vi.fn().mockRejectedValue(httpError(404, { ok: false, error: 'Run not found.' }));
    expect(await failureOf(clientWith({ get: missing }).getRun(RUN_ID))).toMatchObject({
      kind: 'failed',
      status: 404,
      message: 'Run not found.',
    });
  });

  it('keeps the wait a busy answer asked for', async () => {
    const get = vi.fn().mockRejectedValue(httpError(503, { ok: false, error: 'Bob is busy.', retryAfterMs: 30_000 }));
    expect(await failureOf(clientWith({ get }).getRun(RUN_ID))).toMatchObject({ retryAfterMs: 30_000 });
  });

  it('keeps the field a start refusal names', async () => {
    const line = "Bob couldn't find a site at acme.invalid. Check the spelling of the address.";
    const post = vi.fn().mockRejectedValue(httpError(400, { ok: false, error: line, field: 'url' }));
    const error = await failureOf(clientWith({ post }).startRun({ url: 'acme.invalid', runId: RUN_ID }));
    expect(error.toFailure()).toEqual({ ok: false, kind: 'failed', error: line, field: 'url' });
  });

  it('never passes the axios error (and its request config) on', async () => {
    const get = vi.fn().mockRejectedValue(httpError(500));
    const error = await failureOf(clientWith({ get }).getRun(RUN_ID));
    expect(error).not.toHaveProperty('config');
    expect(Object.keys(error.toFailure()).sort()).toEqual(['error', 'kind', 'ok']);
  });

  it('probes availability without starting anything', async () => {
    const get = vi.fn().mockResolvedValue({ ok: true, reportCount: 0, fullReportCount: 0 });
    expect(await clientWith({ get }).probe()).toBe('available');
    expect(get.mock.calls[0][1].params).toEqual({ reportCount: '' });
    const absent = vi.fn().mockRejectedValue(httpError(404));
    expect(await clientWith({ get: absent }).probe()).toBe('unavailable');
    const hostMiss = vi.fn().mockRejectedValue(hostUnmatchedRoute());
    expect(await clientWith({ get: hostMiss }).probe()).toBe('unavailable');
    const otherMiss = vi.fn().mockRejectedValue(httpError(404, { error: 'Not found', request_id: 'r' }));
    expect(await clientWith({ get: otherMiss }).probe()).toBe('unavailable');
    const refused = vi.fn().mockRejectedValue(httpError(403, { ok: false, error: 'Bob is not enabled for you.' }));
    expect(await clientWith({ get: refused }).probe()).toBe('available');
  });
});
