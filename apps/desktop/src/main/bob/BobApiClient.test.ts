import { SessionRevokedError, type AuthenticatedApiClient } from '@bike4mind/client-auth';
import { AxiosError, AxiosHeaders } from 'axios';
import { describe, expect, it, vi } from 'vitest';
import { BobApiClient, BobApiError, nextHistoryCursor } from './BobApiClient';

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

const PANEL_ID = 'cpanel-0123456789abcdef01234567';
const READER_ID = 'custom-0123456789abcdef01234567';
const panel = { id: PANEL_ID, name: 'Mine', basedOn: 'panel-v2', readers: ['dex', 'raj', READER_ID] };
const reader = { id: READER_ID, copiedFrom: 'esi', name: 'Ezra', role: 'Nurse', extra: 1 };

function clientWith(api: {
  get?: unknown;
  post?: unknown;
  put?: unknown;
  delete?: unknown;
  getAxiosInstance?: unknown;
}) {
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

  it('reads the full run without a view', async () => {
    const full = { _id: RUN_ID, url: 'https://acme.io', status: 'failed', error: 'The site did not answer.', extra: 1 };
    const get = vi.fn().mockResolvedValue({ ok: true, run: full });
    const read = await clientWith({ get }).getFullRun(RUN_ID);
    expect(get.mock.calls[0][1].params).toEqual({ id: RUN_ID });
    expect(read).toMatchObject({ _id: RUN_ID, status: 'failed' });
    expect(read).not.toHaveProperty('extra');
  });

  it("lists a run's re-checks", async () => {
    const recheck = { checkId: 't1.robots', at: 'now', was: 'fail', state: 'pass', value: 'ok', evidence: 'e' };
    const get = vi.fn().mockResolvedValue({ ok: true, rechecks: [recheck] });
    expect(await clientWith({ get }).getRechecks(RUN_ID)).toEqual([recheck]);
    expect(get.mock.calls[0][0]).toBe('/api/premium-bob/bob-recheck');
    expect(get.mock.calls[0][1].params).toEqual({ runId: RUN_ID });
  });

  it('posts a re-check, with the batch id only when one is given', async () => {
    const recheck = { checkId: 't1.robots', at: 'now', was: 'fail', state: 'pass', value: 'ok', evidence: 'e' };
    const post = vi.fn().mockResolvedValue({ ok: true, recheck });
    const client = clientWith({ post });
    expect(await client.recheck({ runId: RUN_ID, checkId: 't1.robots' })).toEqual(recheck);
    await client.recheck({ runId: RUN_ID, checkId: 't1.robots', batchId: RUN_ID });
    expect(post.mock.calls[0][0]).toBe('/api/premium-bob/bob-recheck');
    expect(post.mock.calls[0][1]).toEqual({ runId: RUN_ID, checkId: 't1.robots' });
    expect(post.mock.calls[1][1]).toEqual({ runId: RUN_ID, checkId: 't1.robots', batchId: RUN_ID });
  });

  it("keeps a re-check's 409 and 429 refusals in Bob's words, with their limit and wait", async () => {
    const crawl = vi.fn().mockRejectedValue(
      httpError(409, {
        ok: false,
        error: 'This site asks Bob to wait 30 seconds.',
        limit: 'crawl-delay',
        retryAfterMs: 30_000,
      })
    );
    expect((await failureOf(clientWith({ post: crawl }).recheck({ runId: RUN_ID, checkId: 'x' }))).toFailure()).toEqual(
      {
        ok: false,
        kind: 'refused',
        error: 'This site asks Bob to wait 30 seconds.',
        retryAfterMs: 30_000,
        limit: 'crawl-delay',
      }
    );
    const notRecheckable = vi
      .fn()
      .mockRejectedValue(httpError(409, { ok: false, error: 'Security checks cannot be re-checked.' }));
    expect(
      (await failureOf(clientWith({ post: notRecheckable }).recheck({ runId: RUN_ID, checkId: 'x' }))).toFailure()
    ).toEqual({ ok: false, kind: 'refused', error: 'Security checks cannot be re-checked.' });
    const busy = vi.fn().mockRejectedValue(
      httpError(429, {
        ok: false,
        error: 'A re-check on this run is already running.',
        limit: 'busy',
        retryAfterMs: 2_000,
      })
    );
    expect(await failureOf(clientWith({ post: busy }).recheck({ runId: RUN_ID, checkId: 'x' }))).toMatchObject({
      kind: 'refused',
      limit: 'busy',
      retryAfterMs: 2_000,
    });
    const unknownLimit = vi.fn().mockRejectedValue(httpError(429, { ok: false, error: 'Slow down.', limit: 'other' }));
    expect((await failureOf(clientWith({ post: unknownLimit }).recheck({ runId: RUN_ID, checkId: 'x' }))).limit).toBe(
      undefined
    );
    const signedOut = vi.fn().mockRejectedValue(httpError(401, { ok: false, error: 'Authentication required.' }));
    expect((await failureOf(clientWith({ post: signedOut }).recheck({ runId: RUN_ID, checkId: 'x' }))).kind).toBe(
      'signed-out'
    );
  });

  it('extends the start body with the panel, its source and custom readers only when given', async () => {
    const post = vi.fn().mockResolvedValue({ ok: true, runId: RUN_ID });
    const client = clientWith({ post });
    await client.startRun({ url: 'acme.io', runId: RUN_ID, packId: PANEL_ID, packSource: 'user' });
    await client.startRun({
      url: 'acme.io',
      runId: RUN_ID,
      packId: 'panel-v2',
      packSource: 'router',
      customPersonaIds: [READER_ID],
    });
    await client.startRun({ url: 'acme.io', runId: RUN_ID, customPersonaIds: [] });
    expect(post.mock.calls[0][1]).toEqual({ url: 'acme.io', runId: RUN_ID, packId: PANEL_ID, packSource: 'user' });
    expect(post.mock.calls[1][1]).toEqual({
      url: 'acme.io',
      runId: RUN_ID,
      packId: 'panel-v2',
      packSource: 'router',
      customPersonaIds: [READER_ID],
    });
    expect(post.mock.calls[2][1]).toEqual({ url: 'acme.io', runId: RUN_ID });
  });

  it('prices custom readers on the quota call', async () => {
    const get = vi.fn().mockResolvedValue({ ok: true, quota: { limit: 10, left: 7, nextSlotAt: null } });
    await clientWith({ get }).getQuota(null, { customReaders: true });
    expect(get.mock.calls[0][1].params).toEqual({ quota: '', organizationId: '', customReaders: '' });
  });

  it('lists panels for the selected account, personal as an empty string', async () => {
    const get = vi.fn().mockResolvedValue({ ok: true, panels: [{ ...panel, own: { visitors: 'x' } }] });
    const client = clientWith({ get });
    expect(await client.listPanels('org1')).toEqual([panel]);
    await client.listPanels(null);
    await client.listPanels(undefined);
    expect(get.mock.calls[0][0]).toBe('/api/premium-bob/bob-panels');
    expect(get.mock.calls.map(call => call[1].params)).toEqual([
      { organizationId: 'org1' },
      { organizationId: '' },
      {},
    ]);
  });

  it('creates a panel with POST and edits one with PATCH, the account in the body', async () => {
    const post = vi.fn().mockResolvedValue({ ok: true, panel });
    const patch = vi.fn().mockResolvedValue({ data: { ok: true, panel } });
    const client = clientWith({ post, getAxiosInstance: () => ({ patch }) });
    const fields = { name: 'Mine', basedOn: 'panel-v2', readers: panel.readers };
    expect(await client.savePanel(fields, null)).toEqual(panel);
    await client.savePanel({ id: PANEL_ID, ...fields }, 'org1');
    expect(post.mock.calls[0]).toEqual([
      '/api/premium-bob/bob-panels',
      { ...fields, organizationId: null },
      expect.anything(),
    ]);
    expect(patch.mock.calls[0][0]).toBe('/api/premium-bob/bob-panels');
    expect(patch.mock.calls[0][1]).toEqual({ id: PANEL_ID, ...fields, organizationId: 'org1' });
  });

  it("keeps a refused save's field problems in Bob's words", async () => {
    const post = vi.fn().mockRejectedValue(
      httpError(400, {
        ok: false,
        error: 'The panel has fields to fix.',
        errors: [{ field: 'readers', message: 'must be a list of 3 to 6 readers' }],
      })
    );
    const error = await failureOf(clientWith({ post }).savePanel({ name: 'x', basedOn: 'panel-v2', readers: [] }));
    expect(error.toFailure()).toEqual({
      ok: false,
      kind: 'failed',
      error: 'The panel has fields to fix.',
      fieldErrors: [{ field: 'readers', message: 'must be a list of 3 to 6 readers' }],
    });
  });

  it('deletes a panel with its id and account in the body, and keeps a missing one as Bob said', async () => {
    const del = vi.fn().mockResolvedValue({ ok: true, id: PANEL_ID });
    await clientWith({ delete: del }).deletePanel(PANEL_ID, null);
    expect(del.mock.calls[0][0]).toBe('/api/premium-bob/bob-panels');
    expect(del.mock.calls[0][1].data).toEqual({ id: PANEL_ID, organizationId: null });
    const missing = vi.fn().mockRejectedValue(httpError(404, { ok: false, error: 'Panel not found.' }));
    expect(await failureOf(clientWith({ delete: missing }).deletePanel(PANEL_ID))).toMatchObject({
      kind: 'failed',
      message: 'Panel not found.',
    });
  });

  it('lists readers and strips unknown fields', async () => {
    const get = vi.fn().mockResolvedValue({ ok: true, personas: [reader] });
    const [read] = await clientWith({ get }).listReaders('org1');
    expect(get.mock.calls[0][0]).toBe('/api/premium-bob/bob-personas');
    expect(get.mock.calls[0][1].params).toEqual({ organizationId: 'org1' });
    expect(read).toMatchObject({ id: READER_ID, name: 'Ezra' });
    expect(read).not.toHaveProperty('extra');
  });

  it('copies a shipped reader with POST and edits one with PATCH, never sending copiedFrom on an edit', async () => {
    const post = vi.fn().mockResolvedValue({ ok: true, persona: reader });
    const patch = vi.fn().mockResolvedValue({ data: { ok: true, persona: reader } });
    const client = clientWith({ post, getAxiosInstance: () => ({ patch }) });
    await client.saveReader({ copiedFrom: 'esi', fields: { name: 'Ezra' } }, null);
    await client.saveReader({ id: READER_ID, fields: { age: 40 } });
    expect(post.mock.calls[0][0]).toBe('/api/premium-bob/bob-personas');
    expect(post.mock.calls[0][1]).toEqual({ name: 'Ezra', copiedFrom: 'esi', organizationId: null });
    expect(patch.mock.calls[0][1]).toEqual({ age: 40, id: READER_ID });
  });

  it('deletes a reader and answers the panels it was taken out of', async () => {
    const del = vi.fn().mockResolvedValue({ ok: true, id: READER_ID, panels: [{ id: PANEL_ID, name: 'Mine' }] });
    expect(await clientWith({ delete: del }).deleteReader(READER_ID, 'org1')).toEqual([{ id: PANEL_ID, name: 'Mine' }]);
    expect(del.mock.calls[0][0]).toBe('/api/premium-bob/bob-personas');
    expect(del.mock.calls[0][1].data).toEqual({ id: READER_ID, organizationId: 'org1' });
  });

  it('asks for a panel suggestion, and reads a no-answer as none', async () => {
    const post = vi.fn().mockResolvedValue({
      ok: true,
      archetype: 'b2b-saas',
      suggestedPackId: 'panel-v2',
      confidence: 'high',
      signals: ['pricing page'],
    });
    expect(await clientWith({ post }).classify('acme.io')).toEqual({
      archetype: 'b2b-saas',
      suggestedPackId: 'panel-v2',
      confidence: 'high',
    });
    expect(post.mock.calls[0][0]).toBe('/api/premium-bob/bob-classify');
    expect(post.mock.calls[0][1]).toEqual({ url: 'acme.io' });
    const none = vi.fn().mockResolvedValue({ ok: false, reason: 'blocked' });
    expect(await clientWith({ post: none }).classify('acme.io')).toBeNull();
    const limited = vi.fn().mockRejectedValue(httpError(429, { ok: false, error: 'Too many suggestions.' }));
    expect((await failureOf(clientWith({ post: limited }).classify('acme.io'))).message).toBe('Too many suggestions.');
  });

  describe('history', () => {
    const OTHER_ID = '1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f';
    const single = (runId: string, createdAt: string, favorite = false) => ({
      kind: 'run',
      runId,
      url: 'https://acme.io',
      createdAt,
      favorite,
    });
    const comparison = {
      kind: 'comparison',
      comparisonId: OTHER_ID,
      you: 'https://acme.io',
      them: 'https://rival.io',
      youRunId: RUN_ID,
      themRunId: OTHER_ID,
      createdAt: '2026-12-17T00:00:00.000Z',
      favorite: false,
    };

    it('lists the recent page with favorites and builds the cursor past its oldest single', async () => {
      const get = vi.fn().mockResolvedValue({
        ok: true,
        runs: [
          single(OTHER_ID, '2026-12-01T00:00:00.000Z', true),
          { ...single(RUN_ID, '2026-12-10T00:00:00.000Z'), secret: 'x' },
          comparison,
          { kind: 'mystery' },
        ],
        more: true,
      });
      const page = await clientWith({ get }).listHistory('recent');
      expect(get.mock.calls[0][1].params).toEqual({ list: 'recent', limit: 20, favorites: 1 });
      expect(page.rows.map(row => row.kind)).toEqual(['run', 'run', 'comparison']);
      expect(page.rows[1]).not.toHaveProperty('secret');
      expect(page.cursor).toEqual({ before: '2026-12-10T00:00:00.001Z', exclude: [RUN_ID] });
    });

    it('sends the cursor for an older page, and none once the server says no more', async () => {
      const get = vi.fn().mockResolvedValue({ ok: true, runs: [], more: false });
      const page = await clientWith({ get }).listHistory('recent', {
        before: '2026-12-10T00:00:00.001Z',
        exclude: [RUN_ID],
      });
      expect(get.mock.calls[0][1].params).toMatchObject({ before: '2026-12-10T00:00:00.001Z', exclude: RUN_ID });
      expect(page.cursor).toBeNull();
    });

    it('reads the archived list whole, without favorites or a cursor', async () => {
      const get = vi.fn().mockResolvedValue({ ok: true, runs: [single(RUN_ID, '2026-12-10T00:00:00.000Z')] });
      const page = await clientWith({ get }).listHistory('archived');
      expect(get.mock.calls[0][1].params).toEqual({ list: 'archived', limit: 200 });
      expect(page.cursor).toBeNull();
    });

    it('fails a list answered in another shape', async () => {
      const get = vi.fn().mockResolvedValue({ ok: true, items: [] });
      expect((await failureOf(clientWith({ get }).listHistory('recent'))).kind).toBe('failed');
    });

    it('carries the excluded ids on when two pages share an edge', () => {
      const prev = { before: '2026-12-10T00:00:00.001Z', exclude: [RUN_ID] };
      const rows = [single(OTHER_ID, '2026-12-10T00:00:00.000Z')] as Parameters<typeof nextHistoryCursor>[1];
      expect(nextHistoryCursor(prev, rows, true)).toEqual({ before: prev.before, exclude: [RUN_ID, OTHER_ID] });
      expect(nextHistoryCursor(prev, [], true)).toBeNull();
    });
  });

  it('patches a run and keeps a full Favorites as a refusal', async () => {
    const patch = vi.fn().mockResolvedValue({ data: { ok: true, favorite: true } });
    await clientWith({ getAxiosInstance: () => ({ patch }) }).updateRun(RUN_ID, { favorite: true });
    expect(patch.mock.calls[0][0]).toBe('/api/premium-bob/bob-run');
    expect(patch.mock.calls[0][1]).toEqual({ favorite: true });
    expect(patch.mock.calls[0][2].params).toEqual({ id: RUN_ID });

    const line = 'Favorites holds 50 reports and comparisons, archived ones included.';
    const full = vi.fn().mockRejectedValue(httpError(409, { ok: false, error: line }));
    const error = await failureOf(
      clientWith({ getAxiosInstance: () => ({ patch: full }) }).updateRun(RUN_ID, { favorite: true })
    );
    expect(error.toFailure()).toEqual({ ok: false, kind: 'refused', error: line });
  });

  it('deletes a run, treats one already gone as done, and refuses one still reading', async () => {
    const del = vi.fn().mockResolvedValue({ ok: true });
    await clientWith({ delete: del }).deleteRun(RUN_ID);
    expect(del.mock.calls[0][0]).toBe('/api/premium-bob/bob-run');
    expect(del.mock.calls[0][1].params).toEqual({ id: RUN_ID });

    const gone = vi.fn().mockRejectedValue(httpError(404, { ok: false, error: 'Run not found.' }));
    await expect(clientWith({ delete: gone }).deleteRun(RUN_ID)).resolves.toBeUndefined();

    const line = 'This report is still being read. Delete it once it is finished.';
    const reading = vi.fn().mockRejectedValue(httpError(409, { ok: false, error: line }));
    expect((await failureOf(clientWith({ delete: reading }).deleteRun(RUN_ID))).toFailure()).toEqual({
      ok: false,
      kind: 'refused',
      error: line,
    });
    const absent = vi.fn().mockRejectedValue(hostUnmatchedRoute());
    expect((await failureOf(clientWith({ delete: absent }).deleteRun(RUN_ID))).kind).toBe('unavailable');
  });

  it('publishes a report copy with a PUT to bob-republish, reading private for an unknown visibility', async () => {
    const put = vi.fn().mockResolvedValue({
      ok: true,
      fullId: 'c1',
      fullPath: '/p/u/u1/bob-report-c1',
      fullVisibility: 'organization',
      republished: true,
    });
    expect(await clientWith({ put }).publishReport(RUN_ID)).toEqual({
      fullId: 'c1',
      fullPath: '/p/u/u1/bob-report-c1',
      fullVisibility: 'organization',
      republished: true,
    });
    expect(put.mock.calls[0][0]).toBe('/api/premium-bob/bob-republish');
    expect(put.mock.calls[0][1]).toBeUndefined();
    expect(put.mock.calls[0][2].params).toEqual({ id: RUN_ID });
    const odd = vi.fn().mockResolvedValue({ ok: true, fullId: 'c1', fullPath: '/p/x', fullVisibility: 'public' });
    expect((await clientWith({ put: odd }).publishReport(RUN_ID)).fullVisibility).toBe('private');
  });

  it("keeps a report publish refusal in Bob's words, and fails an unreadable answer", async () => {
    const line = 'This report has no published copy to publish again.';
    const put = vi.fn().mockRejectedValue(httpError(409, { ok: false, error: line }));
    expect((await failureOf(clientWith({ put }).publishReport(RUN_ID))).toFailure()).toEqual({
      ok: false,
      kind: 'refused',
      error: line,
    });
    const limited = vi
      .fn()
      .mockRejectedValue(httpError(429, { ok: false, error: 'Slow down.' }, { 'retry-after': '30' }));
    expect(await failureOf(clientWith({ put: limited }).publishReport(RUN_ID))).toMatchObject({
      kind: 'refused',
      retryAfterMs: 30_000,
    });
    const signedOut = vi.fn().mockRejectedValue(httpError(401, { ok: false, error: 'Authentication required.' }));
    expect((await failureOf(clientWith({ put: signedOut }).publishReport(RUN_ID))).kind).toBe('signed-out');
    const shapeless = vi.fn().mockResolvedValue({ ok: true, fullId: 'c1' });
    expect((await failureOf(clientWith({ put: shapeless }).publishReport(RUN_ID))).kind).toBe('failed');
  });

  it("keeps the server's signed-in refusals for publish and re-check", async () => {
    const publishMessage = 'Reports read signed in cannot be published again.';
    const recheckMessage = 'Reports read signed in cannot be re-checked.';
    const put = vi.fn().mockRejectedValue(httpError(403, { ok: false, code: 'signed_in', error: publishMessage }));
    const post = vi.fn().mockRejectedValue(httpError(403, { ok: false, code: 'signed_in', error: recheckMessage }));
    const client = clientWith({ put, post });

    expect(await failureOf(client.publishReport(RUN_ID))).toMatchObject({ status: 403, message: publishMessage });
    expect(await failureOf(client.recheck({ runId: RUN_ID, checkId: 'example' }))).toMatchObject({
      status: 403,
      message: recheckMessage,
    });
  });

  it('publishes a comparison with a PUT to bob-compare, and refuses one that has not finished', async () => {
    const put = vi.fn().mockResolvedValue({ ok: true, publicId: 'p1', path: '/p/u/u1/bob-compare-x' });
    expect(await clientWith({ put }).publishComparison(RUN_ID)).toEqual({
      publicId: 'p1',
      path: '/p/u/u1/bob-compare-x',
    });
    expect(put.mock.calls[0][0]).toBe('/api/premium-bob/bob-compare');
    expect(put.mock.calls[0][2].params).toEqual({ id: RUN_ID });
    const line = 'This comparison is not finished yet. Share it once both sides are done.';
    const unfinished = vi.fn().mockRejectedValue(httpError(409, { ok: false, error: line }));
    expect((await failureOf(clientWith({ put: unfinished }).publishComparison(RUN_ID))).toFailure()).toEqual({
      ok: false,
      kind: 'refused',
      error: line,
    });
    const missing = vi.fn().mockRejectedValue(httpError(404, { ok: false, error: 'Comparison not found.' }));
    expect(await failureOf(clientWith({ put: missing }).publishComparison(RUN_ID))).toMatchObject({
      kind: 'failed',
      message: 'Comparison not found.',
    });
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

  describe('comparisons', () => {
    const THEM_ID = '1c9e3c1a-4f7d-4c2e-9a1b-2d3e4f5a6b7c';
    const COMPARISON_ID = '2d9e3c1a-4f7d-4c2e-9a1b-2d3e4f5a6b7c';
    const ids = {
      comparisonId: COMPARISON_ID,
      you: { url: 'acme.io', runId: RUN_ID },
      them: { url: 'rival.io', runId: THEM_ID },
    };

    it('starts a comparison with all three ids and the selected org', async () => {
      const post = vi.fn().mockResolvedValue({ ok: true, comparisonId: COMPARISON_ID });
      await clientWith({ post }).startComparison({ ...ids, organizationId: 'org1' });
      await clientWith({ post }).startComparison({ ...ids, organizationId: null });
      await clientWith({ post }).startComparison(ids);
      expect(post.mock.calls[0][0]).toBe('/api/premium-bob/bob-compare');
      expect(post.mock.calls[0][1]).toEqual({ ...ids, organizationId: 'org1' });
      expect(post.mock.calls[1][1]).toEqual({ ...ids, organizationId: null });
      expect(post.mock.calls[2][1]).toEqual(ids);
    });

    it('requires a positive comparison start acknowledgement', async () => {
      const post = vi.fn().mockResolvedValue({ comparisonId: COMPARISON_ID });
      await expect(clientWith({ post }).startComparison(ids)).rejects.toThrow('did not confirm the comparison start');
    });

    it("throws a refused start in Bob's words, and keeps the side a 400 names", async () => {
      const post = vi.fn().mockResolvedValue({ ok: false, error: 'You have used your runs today.' });
      expect((await failureOf(clientWith({ post }).startComparison(ids))).toFailure()).toEqual({
        ok: false,
        kind: 'refused',
        error: 'You have used your runs today.',
      });
      const missing = vi
        .fn()
        .mockRejectedValue(httpError(400, { ok: false, error: "Bob couldn't find rival.invalid.", field: 'them' }));
      expect((await failureOf(clientWith({ post: missing }).startComparison(ids))).toFailure()).toEqual({
        ok: false,
        kind: 'failed',
        error: "Bob couldn't find rival.invalid.",
        field: 'them',
      });
    });

    it('reads a comparison through the agent view', async () => {
      const comparison = {
        comparisonId: COMPARISON_ID,
        status: 'reading',
        you: run,
        them: null,
        summaryMarkdown: null,
        appPath: `/bob?compare=${COMPARISON_ID}`,
        internal: 'x',
      };
      const get = vi.fn().mockResolvedValue({ ok: true, comparison });
      const read = await clientWith({ get }).getComparison(COMPARISON_ID);
      expect(get.mock.calls[0][0]).toBe('/api/premium-bob/bob-compare');
      expect(get.mock.calls[0][1].params).toEqual({ id: COMPARISON_ID, view: 'agent' });
      expect(read.comparisonId).toBe(COMPARISON_ID);
      expect(read.them).toBeNull();
      expect(read).not.toHaveProperty('internal');
    });

    it('fails a comparison answered in a shape it does not read', async () => {
      const get = vi.fn().mockResolvedValue({ ok: true, comparison: { nope: 1 } });
      expect((await failureOf(clientWith({ get }).getComparison(COMPARISON_ID))).kind).toBe('failed');
    });

    it('lists compare candidates for a run', async () => {
      const candidate = {
        runId: THEM_ID,
        url: 'https://rival.io',
        createdAt: '2026-12-17T00:00:00.000Z',
        panel: true,
        machineRead: true,
      };
      const get = vi.fn().mockResolvedValue({ ok: true, anchor: { createdAt: null }, candidates: [candidate] });
      expect(await clientWith({ get }).getCompareCandidates(RUN_ID)).toEqual([candidate]);
      expect(get.mock.calls[0][0]).toBe('/api/premium-bob/bob-run');
      expect(get.mock.calls[0][1].params).toEqual({ compare: RUN_ID });

      const bad = vi.fn().mockResolvedValue({ ok: true, candidates: [{ runId: 1 }] });
      expect((await failureOf(clientWith({ get: bad }).getCompareCandidates(RUN_ID))).kind).toBe('failed');
    });

    it('lists recent rows with the limit, dropping rows of an unknown kind', async () => {
      const get = vi.fn().mockResolvedValue({
        ok: true,
        runs: [
          { runId: RUN_ID, url: 'https://acme.io', createdAt: '2026-12-17T00:00:00.000Z' },
          { kind: 'comparison', comparisonId: COMPARISON_ID, you: 'acme.io', them: 'rival.io' },
          { kind: 'mystery', id: 'x' },
        ],
      });
      const rows = await clientWith({ get }).listRecent(5);
      expect(get.mock.calls[0][1].params).toEqual({ list: 'recent', limit: 5 });
      expect(rows).toHaveLength(2);
      expect(rows[1]).toMatchObject({ kind: 'comparison', comparisonId: COMPARISON_ID });
    });

    it('omits the limit when none is given', async () => {
      const get = vi.fn().mockResolvedValue({ ok: true, runs: [] });
      await clientWith({ get }).listRecent();
      expect(get.mock.calls[0][1].params).toEqual({ list: 'recent' });
    });
  });
});
