import type { AuthenticatedApiClient } from '@bike4mind/client-auth';
import { AxiosError } from 'axios';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArtifactLibrary, downloadFileName } from './ArtifactLibrary';

/** An axios rejection as the library sees it: `isAxiosError` keys on the flag, not the class. */
function httpError(status?: number): AxiosError {
  const error = new AxiosError('request failed');
  if (status) error.response = { status } as AxiosError['response'];
  return error;
}

function row(overrides: Record<string, unknown> = {}) {
  return { id: 'a', type: 'html', title: 'Hello Page', createdAt: '2026-09-29T10:00:00.000Z', ...overrides };
}

describe('ArtifactLibrary', () => {
  let get: ReturnType<typeof vi.fn>;
  let put: ReturnType<typeof vi.fn>;
  let del: ReturnType<typeof vi.fn>;
  let patch: ReturnType<typeof vi.fn>;
  let writeFile: ReturnType<typeof vi.fn<(path: string, content: string) => Promise<void>>>;
  let apiClient: AuthenticatedApiClient | null;
  let library: ArtifactLibrary;
  let scope: string | null;

  beforeEach(() => {
    get = vi.fn();
    put = vi.fn();
    del = vi.fn();
    patch = vi.fn();
    writeFile = vi.fn(async (_path: string, _content: string) => undefined);
    apiClient = {
      getAxiosInstance: () => ({ get, put, patch, delete: del, defaults: { baseURL: 'https://app.example.test' } }),
    } as unknown as AuthenticatedApiClient;
    scope = 'prod-account-a';
    library = new ArtifactLibrary(
      () => apiClient,
      () => scope,
      { debug: vi.fn() },
      { writeFile }
    );
  });

  describe('list', () => {
    it('asks for one page of every origin, most recently updated first, by default', async () => {
      get.mockResolvedValue({ data: { artifacts: [], pagination: { total: 0 } } });

      await library.list();

      const [endpoint, config] = get.mock.calls[0];
      expect(endpoint).toBe('/api/artifacts');
      expect(config.params).toEqual({ limit: 50, offset: 0, sortBy: 'updatedAt', sortOrder: 'desc' });
    });

    it('maps paging, search, type and sort onto the route params', async () => {
      get.mockResolvedValue({ data: { artifacts: [] } });

      await library.list({ offset: 50, limit: 50, search: '  chart ', type: 'svg', sortBy: 'title' });

      expect(get.mock.calls[0][1].params).toEqual({
        limit: 50,
        offset: 50,
        sortBy: 'title',
        sortOrder: 'asc',
        search: 'chart',
        type: 'svg',
      });
    });

    it('narrows the Desktop origin to the desktop tag', async () => {
      get.mockResolvedValue({ data: { artifacts: [] } });

      await library.list({ origin: 'desktop' });

      expect(get.mock.calls[0][1].params).toMatchObject({ tags: ['desktop'] });
      expect(get.mock.calls[0][1].params).not.toHaveProperty('excludeTags');
    });

    it('excludes the desktop tag for the Web origin, and drops desktop rows an older server still returns', async () => {
      get.mockResolvedValue({
        data: {
          artifacts: [row({ id: 'w', tags: ['ai-generated'] }), row({ id: 'd', tags: ['ai-generated', 'desktop'] })],
          pagination: { total: 2, hasMore: false },
        },
      });

      const result = await library.list({ origin: 'web' });

      expect(get.mock.calls[0][1].params).toMatchObject({ excludeTags: ['desktop'] });
      expect(get.mock.calls[0][1].params).not.toHaveProperty('tags');
      expect(result.artifacts.map(a => a.id)).toEqual(['w']);
    });

    it('refuses a malformed query without calling the server', async () => {
      expect((await library.list({ limit: 500 })).error).toBe('Invalid artifact query.');
      expect(get).not.toHaveBeenCalled();
    });

    it('returns the rows, the server total and whether more pages exist', async () => {
      get.mockResolvedValue({
        data: {
          artifacts: [
            row({
              updatedAt: '2026-09-30T10:00:00.000Z',
              version: 3,
              tags: ['desktop'],
              metadata: { desktopSessionId: 's1' },
            }),
            row({ id: 'b', type: 'svg' }),
          ],
          pagination: { total: 9, hasMore: true },
        },
      });

      expect(await library.list()).toEqual({
        artifacts: [
          {
            id: 'a',
            type: 'html',
            title: 'Hello Page',
            createdAt: '2026-09-29T10:00:00.000Z',
            updatedAt: '2026-09-30T10:00:00.000Z',
            origin: 'desktop',
            currentVersion: 3,
            desktopSessionId: 's1',
          },
          {
            id: 'b',
            type: 'svg',
            title: 'Hello Page',
            createdAt: '2026-09-29T10:00:00.000Z',
            updatedAt: '2026-09-29T10:00:00.000Z',
            origin: 'web',
          },
        ],
        total: 9,
        hasMore: true,
      });
    });

    it('drops a row missing an id or type rather than the whole list', async () => {
      get.mockResolvedValue({ data: { artifacts: [row(), { title: 'no id' }, null] } });

      const result = await library.list();

      expect(result.artifacts.map(a => a.id)).toEqual(['a']);
      expect(result.total).toBe(1);
      expect(result.hasMore).toBe(false);
    });

    it('names a signed-out read instead of showing an empty library', async () => {
      apiClient = null;

      expect(await library.list()).toEqual({
        artifacts: [],
        total: 0,
        hasMore: false,
        error: 'Sign in to see your artifacts.',
      });
      expect(get).not.toHaveBeenCalled();
    });

    it('turns a failed request into an error the place can render', async () => {
      get.mockRejectedValue(httpError(401));

      expect(await library.list()).toEqual({
        artifacts: [],
        total: 0,
        hasMore: false,
        error: 'Your session has expired. Sign in again.',
      });
    });

    it('says the server was unreachable when the request never got a status', async () => {
      get.mockRejectedValue(httpError());

      expect((await library.list()).error).toBe('The server could not be reached.');
    });
  });

  describe('live state and facets', () => {
    const live = {
      publicId: 'p1',
      url: '/p/u/user1/q3-launch-plan',
      visibility: 'public',
      gateKind: 'passphrase',
      access: 'passphrase',
      viewCount: 41,
      thumbnailUrl: null,
      publishedAt: '2026-12-01T00:00:00.000Z',
      liveCount: 2,
    };

    it("passes each row's live page through, with an absolute url", async () => {
      get.mockResolvedValue({
        data: { artifacts: [row({ id: 'a', live }), row({ id: 'b', live: null }), row({ id: 'c' })] },
      });

      const { artifacts } = await library.list();

      expect(artifacts[0].live).toEqual({
        publicId: 'p1',
        url: 'https://app.example.test/p/u/user1/q3-launch-plan',
        visibility: 'public',
        gateKind: 'passphrase',
        access: 'passphrase',
        viewCount: 41,
        // A server that predates the 7-day trend: zeros and no last view.
        viewsLast7Days: [0, 0, 0, 0, 0, 0, 0],
        lastViewedAt: null,
        liveCount: 2,
        publishedAt: '2026-12-01T00:00:00.000Z',
      });
      expect(artifacts[1].live).toBeNull();
      expect(artifacts[2]).not.toHaveProperty('live');
    });

    it('passes the 7-day trend and last view through, always seven days long', async () => {
      get.mockResolvedValue({
        data: {
          artifacts: [
            row({
              id: 'a',
              live: { ...live, viewsLast7Days: [1, 2, 3, 4, 5, 6, 7], lastViewedAt: '2026-12-14T09:00:00.000Z' },
            }),
            row({ id: 'b', live: { ...live, viewsLast7Days: [4, 9], lastViewedAt: null } }),
            row({ id: 'c', live: { ...live, viewsLast7Days: 'bad' } }),
          ],
        },
      });

      const { artifacts } = await library.list();

      expect(artifacts[0].live).toMatchObject({
        viewsLast7Days: [1, 2, 3, 4, 5, 6, 7],
        lastViewedAt: '2026-12-14T09:00:00.000Z',
      });
      expect(artifacts[1].live).toMatchObject({ viewsLast7Days: [0, 0, 0, 0, 0, 4, 9], lastViewedAt: null });
      expect(artifacts[2].live?.viewsLast7Days).toEqual([0, 0, 0, 0, 0, 0, 0]);
    });

    it('reads a thumbnail by id from the signed link of the last list, keeping the link in main', async () => {
      const url = 'https://bucket.example.test/t.webp?sig=1';
      get.mockResolvedValue({ data: { artifacts: [row({ id: 'a', live: { ...live, thumbnailUrl: url } })] } });
      const fetchMock = vi.fn(
        async () => new Response(new Uint8Array([1, 2]), { headers: { 'content-type': 'image/webp' } })
      );
      vi.stubGlobal('fetch', fetchMock);
      try {
        const { artifacts } = await library.list();
        expect(artifacts[0].live?.hasThumbnail).toBe(true);
        expect(JSON.stringify(artifacts)).not.toContain('sig=1');

        expect(await library.readThumbnail('a')).toBe('data:image/webp;base64,AQI=');
        expect(await library.readThumbnail('unknown')).toBeNull();
        expect(fetchMock).toHaveBeenCalledTimes(1);

        fetchMock.mockResolvedValueOnce(new Response('<html>', { headers: { 'content-type': 'text/html' } }));
        expect(await library.readThumbnail('a')).toBeNull();
      } finally {
        vi.unstubAllGlobals();
      }
    });

    describe('readThumbnail errors', () => {
      const url = 'https://bucket.example.test/t.webp?sig=secret';
      const MAX = 5 * 1024 * 1024;
      let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;
      let debug: ReturnType<typeof vi.fn<(message: string) => void>>;

      beforeEach(async () => {
        debug = vi.fn();
        library = new ArtifactLibrary(
          () => apiClient,
          () => scope,
          { debug },
          { writeFile }
        );
        get.mockResolvedValue({ data: { artifacts: [row({ id: 'a', live: { ...live, thumbnailUrl: url } })] } });
        fetchMock = vi.fn<typeof fetch>();
        vi.stubGlobal('fetch', fetchMock);
        await library.list();
      });

      afterEach(() => {
        vi.unstubAllGlobals();
      });

      it('refuses a declared length over the cap without reading the body', async () => {
        const response = new Response(new Uint8Array([1]), {
          headers: { 'content-type': 'image/webp', 'content-length': String(MAX + 1) },
        });
        const arrayBuffer = vi.spyOn(response, 'arrayBuffer');
        fetchMock.mockResolvedValue(response);

        expect(await library.readThumbnail('a')).toBeNull();
        expect(arrayBuffer).not.toHaveBeenCalled();
      });

      it('refuses a body over the cap when no length was declared', async () => {
        fetchMock.mockResolvedValue(
          new Response(new Uint8Array(MAX + 1), { headers: { 'content-type': 'image/png' } })
        );

        expect(await library.readThumbnail('a')).toBeNull();
      });

      it('returns null on a non-ok response', async () => {
        fetchMock.mockResolvedValue(new Response('nope', { status: 404, headers: { 'content-type': 'image/webp' } }));

        expect(await library.readThumbnail('a')).toBeNull();
      });

      it('returns null when the fetch rejects, logging the error name and never the signed link', async () => {
        fetchMock.mockRejectedValue(new DOMException('timed out', 'TimeoutError'));

        expect(await library.readThumbnail('a')).toBeNull();
        expect(debug).toHaveBeenCalledWith(expect.stringContaining('TimeoutError'));
        expect(JSON.stringify(debug.mock.calls)).not.toContain('sig=secret');
      });

      it('never fetches for an id that is not a bounded string', async () => {
        expect(await library.readThumbnail(42)).toBeNull();
        expect(await library.readThumbnail('x'.repeat(201))).toBeNull();
        expect(await library.readThumbnail('')).toBeNull();
        expect(fetchMock).not.toHaveBeenCalled();
      });

      it('does not remember a link that is not http(s)', async () => {
        get.mockResolvedValue({
          data: { artifacts: [row({ id: 'f', live: { ...live, thumbnailUrl: 'file:///etc/passwd' } })] },
        });
        await library.list();

        expect(await library.readThumbnail('f')).toBeNull();
        expect(fetchMock).not.toHaveBeenCalled();
      });
    });

    describe('thumbnails across a session change', () => {
      const url = 'https://bucket.example.test/t.webp?sig=1';
      const listed = { data: { artifacts: [row({ id: 'a', live: { ...live, thumbnailUrl: url } })] } };
      const image = () => new Response(new Uint8Array([1, 2]), { headers: { 'content-type': 'image/webp' } });
      let fetchMock: ReturnType<typeof vi.fn<() => Promise<Response>>>;

      beforeEach(() => {
        get.mockResolvedValue(listed);
        fetchMock = vi.fn(async () => image());
        vi.stubGlobal('fetch', fetchMock);
      });
      afterEach(() => vi.unstubAllGlobals());

      it.each([
        ['another account', 'prod-account-b'],
        ['another environment', 'staging-account-a'],
        ['a sign-out', null],
      ])('drops cached links on %s', async (_label, next) => {
        await library.list();
        scope = next;

        expect(await library.readThumbnail('a')).toBeNull();
        expect(fetchMock).not.toHaveBeenCalled();
      });

      it('does not bring cached links back when the same account returns', async () => {
        await library.list();
        scope = null;
        library.syncScope();
        scope = 'prod-account-a';

        expect(await library.readThumbnail('a')).toBeNull();
        await library.list();
        expect(await library.readThumbnail('a')).toBe('data:image/webp;base64,AQI=');
      });

      it('discards an image still loading when the session changes', async () => {
        await library.list();
        let finish = (_response: Response) => {};
        fetchMock.mockImplementationOnce(() => new Promise(resolve => (finish = resolve)));
        const reading = library.readThumbnail('a');
        scope = 'prod-account-b';
        finish(image());

        expect(await reading).toBeNull();
      });

      it.each([
        ['a switch', ['prod-account-b']],
        ['a sign-out and back in', [null, 'prod-account-a']],
      ])('discards a list still loading across %s, rows and links both', async (_label, steps) => {
        let finish = (_response: unknown) => {};
        get.mockImplementationOnce(() => new Promise(resolve => (finish = resolve)));
        const listing = library.list();
        for (const step of steps) {
          scope = step;
          library.syncScope();
        }
        finish(listed);

        expect(await listing).toMatchObject({ artifacts: [], error: expect.stringContaining('account changed') });
        expect(await library.readThumbnail('a')).toBeNull();
        expect(fetchMock).not.toHaveBeenCalled();
      });
    });

    it('sends several types or access levels as a list, and one as a plain value', async () => {
      get.mockResolvedValue({ data: { artifacts: [] } });

      await library.list({ type: ['html', 'react'], access: ['public', 'passphrase'] });
      await library.list({ type: ['html'], access: ['public'] });

      expect(get.mock.calls[0][1].params).toMatchObject({ type: ['html', 'react'], access: ['public', 'passphrase'] });
      expect(get.mock.calls[1][1].params).toMatchObject({ type: 'html', access: 'public' });
    });

    it('maps the status, access and facets params onto the route', async () => {
      get.mockResolvedValue({ data: { artifacts: [] } });

      await library.list({ liveStatus: 'live', access: 'public', facets: true });

      expect(get.mock.calls[0][1].params).toMatchObject({ liveStatus: 'live', access: 'public', facets: true });
    });

    it('returns the facets, filling any access level the server left out with zero', async () => {
      get.mockResolvedValue({
        data: {
          artifacts: [],
          facets: { all: 42, live: 16, notPublished: 26, byAccess: { public: 7, passphrase: 5 } },
        },
      });

      const result = await library.list({ facets: true });

      expect(result.facets).toEqual({
        all: 42,
        live: 16,
        notPublished: 26,
        byAccess: { public: 7, passphrase: 5, organization: 0, project: 0, private: 0, domain: 0 },
      });
    });

    it('rejects a status it does not know', async () => {
      expect((await library.list({ liveStatus: 'gone' })).error).toBe('Invalid artifact query.');
    });
  });

  describe('counts', () => {
    it('reads the unfiltered, desktop and per-type totals and derives Web from them', async () => {
      get.mockImplementation((_endpoint: string, config: { params: Record<string, unknown> }) => {
        const { tags, type } = config.params;
        const total = tags ? 131 : type === 'html' ? 21 : type === 'react' ? 9 : type ? 0 : 214;
        return Promise.resolve({ data: { artifacts: [], pagination: { total } } });
      });

      const counts = await library.counts();

      expect(counts).toMatchObject({ all: 214, desktop: 131, web: 83 });
      expect(counts.types).toMatchObject({ html: 21, react: 9, svg: 0 });
      expect(get.mock.calls.map(call => call[1].params)).toContainEqual({ limit: 1, tags: ['desktop'] });
      // No facets on a count: that would scan every live page once per type.
      expect(get.mock.calls.every(call => !('facets' in call[1].params))).toBe(true);
    });

    it('narrows the type counts to the origin it is asked about', async () => {
      get.mockResolvedValue({ data: { artifacts: [], pagination: { total: 1 } } });

      await library.counts({ origin: 'desktop' });

      const typed = get.mock.calls.map(call => call[1].params).filter(params => params.type);
      expect(typed.length).toBeGreaterThan(0);
      expect(typed.every(params => JSON.stringify(params.tags) === '["desktop"]')).toBe(true);
    });

    it('reports a signed-out read', async () => {
      apiClient = null;

      expect(await library.counts()).toEqual({ all: 0, desktop: 0, web: 0, error: 'Sign in to see your artifacts.' });
    });
  });

  describe('rename', () => {
    it('PUTs the trimmed title to the artifact', async () => {
      put.mockResolvedValue({ data: {} });

      expect(await library.rename('a/1', '  New name ')).toEqual({ ok: true });
      expect(put).toHaveBeenCalledWith('/api/artifacts/a%2F1', { title: 'New name' });
    });

    it('refuses an empty title without a request', async () => {
      expect(await library.rename('a', '   ')).toEqual({ ok: false, error: 'Give the artifact a title.' });
      expect(put).not.toHaveBeenCalled();
    });

    it('returns a failure as a value', async () => {
      put.mockRejectedValue(httpError(404));

      expect(await library.rename('a', 'x')).toEqual({ ok: false, error: 'That artifact is no longer on the server.' });
    });

    it('reports a signed-out request', async () => {
      apiClient = null;

      expect(await library.rename('a', 'x')).toEqual({ ok: false, error: 'Sign in to see your artifacts.' });
    });
  });

  describe('delete', () => {
    it('sends unpublish in the body', async () => {
      del.mockResolvedValue({ data: {} });

      expect(await library.delete('a', true)).toEqual({ ok: true });
      expect(del).toHaveBeenCalledWith('/api/artifacts/a', { data: { unpublish: true } });

      await library.delete('a', false);
      expect(del).toHaveBeenLastCalledWith('/api/artifacts/a', { data: { unpublish: false } });
    });

    it('refuses a request whose unpublish is not a boolean', async () => {
      expect(await library.delete('a', 'yes')).toEqual({ ok: false, error: 'Invalid delete request.' });
      expect(del).not.toHaveBeenCalled();
    });

    it('returns a failure as a value', async () => {
      del.mockRejectedValue(httpError(500));

      expect(await library.delete('a', true)).toEqual({ ok: false, error: 'The server answered 500.' });
    });
  });

  describe('source', () => {
    it('reads where a row came from: a notebook wins over a project, none is the API', async () => {
      get.mockResolvedValue({
        data: {
          artifacts: [
            row({ id: 'a', sessionId: 's1', projectId: 'p1', sourceExists: true, sourceName: 'Q3 plan' }),
            row({ id: 'b', projectId: 'p1', sourceExists: false, sourceName: null }),
            row({ id: 'c', sessionId: null, projectId: null, sourceExists: null, sourceName: null }),
            row({ id: 'd', sessionId: 's2', sourceExists: true, sourceName: null }),
            row({ id: 'e' }),
          ],
        },
      });

      const { artifacts } = await library.list();

      expect(artifacts[0].source).toEqual({ kind: 'notebook', exists: true, name: 'Q3 plan' });
      expect(artifacts[1].source).toEqual({ kind: 'project', exists: false, name: null });
      expect(artifacts[2].source).toBeNull();
      expect(artifacts[3].source).toEqual({ kind: 'notebook', exists: true, name: null });
      expect(artifacts[4]).not.toHaveProperty('source');
    });

    it('sorts by type ascending', async () => {
      get.mockResolvedValue({ data: { artifacts: [] } });

      await library.list({ sortBy: 'type' });

      expect(get).toHaveBeenLastCalledWith(
        '/api/artifacts',
        expect.objectContaining({ params: expect.objectContaining({ sortBy: 'type', sortOrder: 'asc' }) })
      );
    });
  });

  describe('setAccess', () => {
    it('patches the live page by its id, and clears the gate only when asked', async () => {
      patch.mockResolvedValue({ data: {} });

      expect(await library.setAccess({ publicId: 'p1', visibility: 'private', clearGate: false })).toEqual({
        ok: true,
      });
      expect(patch).toHaveBeenLastCalledWith('/api/publish/artifacts/p1', { visibility: 'private' });

      await library.setAccess({ publicId: 'p1', visibility: 'public', clearGate: true });
      expect(patch).toHaveBeenLastCalledWith('/api/publish/artifacts/p1', { visibility: 'public', accessGate: null });
    });

    it('refuses a malformed change without calling the server', async () => {
      expect(await library.setAccess({ publicId: '', visibility: 'private', clearGate: false })).toEqual({
        ok: false,
        error: 'That page could not be found.',
      });
      expect(await library.setAccess({ publicId: 'p1', visibility: 'project', clearGate: false })).toMatchObject({
        ok: false,
      });
      expect(patch).not.toHaveBeenCalled();
    });

    it('returns a failure as a value', async () => {
      patch.mockRejectedValue(httpError(403));

      expect(await library.setAccess({ publicId: 'p1', visibility: 'private', clearGate: false })).toEqual({
        ok: false,
        error: 'The server answered 403.',
      });
    });
  });

  describe('unpublish', () => {
    it('takes every page down with ONE bulk request keyed by sourceArtifactId', async () => {
      del.mockResolvedValue({ data: { unpublished: 250 } });

      expect(await library.unpublish('art-1')).toEqual({ ok: true, unpublished: 250 });

      expect(del).toHaveBeenCalledTimes(1);
      expect(del).toHaveBeenCalledWith('/api/publish/artifacts', { params: { sourceArtifactId: 'art-1' } });
      // Never walks the (200-capped) published-page list.
      expect(get).not.toHaveBeenCalled();
    });

    it('returns a failure as a value', async () => {
      del.mockRejectedValue(httpError(403));

      expect(await library.unpublish('art-1')).toEqual({ ok: false, error: 'The server answered 403.' });
    });
  });

  describe('download', () => {
    const body = { artifact: row({ id: 'a', title: 'Q3: launch/plan' }), content: { content: '<p>hi</p>' } };

    it('writes the body to the path the user picks, named for the artifact and its type', async () => {
      get.mockResolvedValue({ data: body });
      const pick = vi.fn(async () => '/tmp/out.html');

      expect(await library.download('a', pick)).toEqual({ status: 'saved', path: '/tmp/out.html' });

      expect(pick).toHaveBeenCalledWith('Q3- launch-plan.html');
      expect(writeFile).toHaveBeenCalledWith('/tmp/out.html', '<p>hi</p>');
    });

    it('writes nothing when the save dialog is cancelled', async () => {
      get.mockResolvedValue({ data: body });

      expect(await library.download('a', async () => null)).toEqual({ status: 'canceled' });
      expect(writeFile).not.toHaveBeenCalled();
    });

    it('returns a read or write failure as a value', async () => {
      get.mockRejectedValue(httpError(404));
      expect((await library.download('a', async () => '/x')).status).toBe('failed');

      get.mockResolvedValue({ data: body });
      writeFile.mockRejectedValue(new Error('disk full'));
      expect(await library.download('a', async () => '/x')).toEqual({ status: 'failed', error: 'disk full' });
    });
  });

  describe('versions', () => {
    it('lists versions newest first and drops unreadable rows', async () => {
      get.mockResolvedValue({
        data: {
          data: [
            { version: 1, createdAt: '2026-09-01T00:00:00.000Z' },
            { version: 3, createdAt: '2026-09-03T00:00:00.000Z', versionTag: 'final' },
            { nope: true },
            { version: 2, createdAt: '2026-09-02T00:00:00.000Z' },
          ],
        },
      });

      const result = await library.listVersions('a/b');

      expect(get.mock.calls[0][0]).toBe('/api/artifacts/a%2Fb/versions');
      expect(result.versions.map(v => v.version)).toEqual([3, 2, 1]);
      expect(result.versions[0]).toEqual({ version: 3, createdAt: '2026-09-03T00:00:00.000Z', versionTag: 'final' });
    });

    it('reads one version body', async () => {
      get.mockResolvedValue({
        data: { success: true, data: { version: 2, content: '<p>v2</p>', createdAt: '2026-09-02T00:00:00.000Z' } },
      });

      expect(await library.readVersion('a', 2)).toEqual({
        version: { version: 2, content: '<p>v2</p>', createdAt: '2026-09-02T00:00:00.000Z' },
      });
      expect(get.mock.calls[0][0]).toBe('/api/artifacts/a/versions/2');
    });

    it('refuses a version that is not a positive integer', async () => {
      expect(await library.readVersion('a', 0)).toEqual({ error: 'Invalid version number.' });
      expect(await library.readVersion('a', '2')).toEqual({ error: 'Invalid version number.' });
      expect(get).not.toHaveBeenCalled();
    });

    it('reports a signed-out read', async () => {
      apiClient = null;

      expect(await library.listVersions('a')).toEqual({ versions: [], error: 'Sign in to see your artifacts.' });
      expect(await library.readVersion('a', 1)).toEqual({ error: 'Sign in to see your artifacts.' });
    });

    it('turns a failed version read into an error', async () => {
      get.mockRejectedValue(httpError(404));

      expect(await library.readVersion('a', 9)).toEqual({ error: 'That artifact is no longer on the server.' });
    });
  });

  describe('read', () => {
    it('asks for the body alongside the document', async () => {
      get.mockResolvedValue({ data: { artifact: row(), content: { content: '<h1>Hi</h1>' } } });

      const result = await library.read('a');

      const [endpoint, config] = get.mock.calls[0];
      expect(endpoint).toBe('/api/artifacts/a');
      expect(config.params).toEqual({ includeContent: true });
      expect(result).toEqual({
        artifact: { id: 'a', type: 'html', title: 'Hello Page', content: '<h1>Hi</h1>' },
      });
    });

    it('takes the version from the returned content when the artifact metadata differs', async () => {
      get.mockResolvedValue({
        data: { artifact: row({ version: 2 }), content: { content: '<p>Version 3</p>', version: 3 } },
      });

      expect(await library.read('a')).toEqual({
        artifact: { id: 'a', type: 'html', title: 'Hello Page', content: '<p>Version 3</p>', version: 3 },
      });
    });

    it('escapes the id into the path', async () => {
      get.mockResolvedValue({ data: {} });

      await library.read('a/../b');

      expect(get.mock.calls[0][0]).toBe('/api/artifacts/a%2F..%2Fb');
    });

    it('reports a document that came back without a body', async () => {
      get.mockResolvedValue({ data: { artifact: row() } });

      expect(await library.read('a')).toEqual({ error: 'The server returned no content for this artifact.' });
    });

    it('turns a deleted artifact into an error rather than a rejection', async () => {
      get.mockRejectedValue(httpError(404));

      expect(await library.read('a')).toEqual({ error: 'That artifact is no longer on the server.' });
    });
  });
});

describe('downloadFileName', () => {
  it("uses the type's extension, and txt for one it does not name", () => {
    expect(downloadFileName('Plan', 'react')).toBe('Plan.jsx');
    expect(downloadFileName('Plan', 'mermaid')).toBe('Plan.mmd');
    expect(downloadFileName('Plan', 'code')).toBe('Plan.txt');
  });

  it('replaces characters a file name cannot hold and never returns an empty stem', () => {
    expect(downloadFileName('a/b\\c:d', 'html')).toBe('a-b-c-d.html');
    expect(downloadFileName('...', 'html')).toBe('artifact.html');
  });

  it('avoids Windows device names, trailing spaces and bidi controls', () => {
    expect(downloadFileName('CON', 'html')).toBe('CON_.html');
    expect(downloadFileName('com1', 'html')).toBe('com1_.html');
    expect(downloadFileName(`${'a'.repeat(99)} b`, 'html')).toBe(`${'a'.repeat(99)}.html`);
    expect(downloadFileName('a\u202eb', 'html')).toBe('a-b.html');
  });
});
