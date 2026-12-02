import type { AuthenticatedApiClient } from '@bike4mind/client-auth';
import { AxiosError } from 'axios';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ArtifactLibrary } from './ArtifactLibrary';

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
  let apiClient: AuthenticatedApiClient | null;
  let library: ArtifactLibrary;

  beforeEach(() => {
    get = vi.fn();
    apiClient = { getAxiosInstance: () => ({ get }) } as unknown as AuthenticatedApiClient;
    library = new ArtifactLibrary(() => apiClient, { debug: vi.fn() });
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

  describe('counts', () => {
    it('reads the unfiltered and desktop totals and derives Web from them', async () => {
      get.mockImplementation((_endpoint: string, config: { params: Record<string, unknown> }) =>
        Promise.resolve({ data: { artifacts: [], pagination: { total: config.params.tags ? 131 : 214 } } })
      );

      expect(await library.counts()).toEqual({ all: 214, desktop: 131, web: 83 });
      expect(get.mock.calls.map(call => call[1].params)).toEqual([{ limit: 1 }, { limit: 1, tags: ['desktop'] }]);
    });

    it('reports a signed-out read', async () => {
      apiClient = null;

      expect(await library.counts()).toEqual({ all: 0, desktop: 0, web: 0, error: 'Sign in to see your artifacts.' });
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
