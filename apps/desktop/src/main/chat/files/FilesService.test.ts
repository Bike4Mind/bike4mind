import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readdir, readFile, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { AxiosError, type AxiosInstance } from 'axios';
import { MAX_FILE_IDS_PER_REQUEST } from '@bike4mind/common';
import {
  MAX_ACCOUNT_FILE_IDS,
  MAX_ACCOUNT_FILE_UPLOAD_BYTES,
  type AccountFileUploadProgress,
} from '@shared/accountFiles';
import type { WebUploadOptions, WebUploadResult } from '../webFileUpload';
import { FILES_BUCKET, FilesService, canOpenFile, sanitizeFileName, type FilesDeps } from './FilesService';

const CDN = 'https://cdn.example';

const fileBody = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  file_name: `${id}.pdf`,
  mime_type: 'application/pdf',
  file_size: 10,
  moderation_status: 'clean',
  download_url: `${CDN}/${id}?sig=1`,
  download_url_expires_at: '2099-01-01T00:00:00.000Z',
  created_at: '2026-01-02T00:00:00.000Z',
  ...overrides,
});

function makeAxios(files: Record<string, Record<string, unknown>>) {
  return {
    get: vi.fn(async (url: string, config?: { params?: Record<string, unknown> }) => {
      if (url === '/api/v1/files') {
        const data = Object.values(files).map(({ download_url: _u, download_url_expires_at: _e, ...rest }) => rest);
        return { data: { data, next_cursor: config?.params?.cursor ? null : 'next' } };
      }
      const id = decodeURIComponent(url.split('/').pop() ?? '');
      if (!files[id]) throw new AxiosError('nf', 'ERR_BAD_REQUEST', undefined, undefined, { status: 404 } as never);
      return { data: files[id] };
    }),
    patch: vi.fn(async (url: string, body: { file_name: string }) => ({
      data: { ...files[decodeURIComponent(url.split('/').pop() ?? '')], file_name: body.file_name },
    })),
    delete: vi.fn(async () => ({ data: {} })),
    post: vi.fn(async () => ({
      data: { deleted: ['a'], unshared: [], not_found: ['b'], failed: [{ id: 'c', error: 'boom' }] },
    })),
  };
}

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'files-service-'));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function setup(options: { files?: Record<string, Record<string, unknown>>; now?: number } = {}) {
  const files = options.files ?? { f1: fileBody('f1') };
  const axios = makeAxios(files);
  let scope: string | null = 'user-1';
  const progress: AccountFileUploadProgress[] = [];
  const fetch = vi.fn(async (_url: string) => new Response('hello', { status: 200 }));
  const media = {
    save: vi.fn(),
    saveStream: vi.fn(async (_bucket: string, stream: Readable, mimeType: string) => {
      await stream.toArray();
      return { name: 'x', url: 'b4m-media://media/files-cache/x', mimeType, byteLength: 5 };
    }),
    clearReusableBucket: vi.fn(async () => {}),
  };
  const deps: FilesDeps = {
    connection: () => (scope ? { scope, axios: axios as unknown as AxiosInstance } : null),
    media: media as unknown as FilesDeps['media'],
    openDirectory: join(root, 'files-open'),
    fetch,
    openPath: vi.fn(async () => ''),
    showInFolder: vi.fn(),
    emitProgress: p => progress.push(p),
    now: () => options.now ?? Date.parse('2026-06-01T00:00:00.000Z'),
    markDownloaded: vi.fn(async () => {}),
  };
  const service = new FilesService(deps);
  return { service, deps, axios, fetch, media, progress, files, setScope: (next: string | null) => (scope = next) };
}

const getCalls = (axios: ReturnType<typeof makeAxios>, id: string) =>
  axios.get.mock.calls.filter(([url]) => url === `/api/v1/files/${id}`).length;

describe('FilesService', () => {
  it('pages with the cursor and search it is given', async () => {
    const { service, axios } = setup();
    const first = await service.list({ search: 'report' });
    expect(first).toMatchObject({ ok: true, nextCursor: 'next', files: [{ id: 'f1', name: 'f1.pdf' }] });
    await service.list({ search: 'report', cursor: 'next' });
    expect(axios.get.mock.calls.map(([, config]) => config?.params)).toEqual([
      { limit: 30, search: 'report' },
      { limit: 30, cursor: 'next', search: 'report' },
    ]);
  });

  it('answers signed-out and offline as values', async () => {
    const { service, axios, setScope } = setup();
    axios.get.mockRejectedValueOnce(new AxiosError('down', 'ERR_NETWORK'));
    expect(await service.list({})).toEqual({ ok: false, reason: 'offline' });
    expect(await service.get('missing')).toEqual({ ok: false, reason: 'not-found' });
    setScope(null);
    expect(await service.list({})).toEqual({ ok: false, reason: 'signed-out' });
  });

  it('never hands a download URL back to the renderer', async () => {
    const { service } = setup();
    const target = join(root, 'out.pdf');
    const results = [
      await service.list({}),
      await service.get('f1'),
      await service.rename({ id: 'f1', fileName: 'renamed.pdf' }),
      await service.download('f1', async () => target),
      await service.preview('f1'),
      await service.bulkDelete(['a', 'b', 'c']),
    ];
    const text = JSON.stringify(results);
    expect(text).not.toMatch(/download_?url/i);
    expect(text).not.toContain(CDN);
  });

  it('re-reads a URL near expiry before fetching it', async () => {
    const now = Date.parse('2026-06-01T00:00:00.000Z');
    const { service, axios, fetch } = setup({
      files: { f1: fileBody('f1', { download_url_expires_at: new Date(now + 10_000).toISOString() }) },
      now,
    });
    await service.download('f1', async () => join(root, 'a.pdf'));
    await service.download('f1', async () => join(root, 'b.pdf'));
    // download() reads the file for its name, then freshUrl() re-reads the near-expiry URL.
    expect(getCalls(axios, 'f1')).toBe(4);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('retries a 403 once with a re-read URL, then gives up', async () => {
    const { service, axios, fetch } = setup();
    fetch.mockResolvedValueOnce(new Response('', { status: 403 }));
    expect(await service.download('f1', async () => join(root, 'ok.pdf'))).toEqual({
      ok: true,
      path: join(root, 'ok.pdf'),
    });
    expect(await readFile(join(root, 'ok.pdf'), 'utf8')).toBe('hello');
    expect(getCalls(axios, 'f1')).toBe(2);

    fetch.mockResolvedValueOnce(new Response('', { status: 403 }));
    fetch.mockResolvedValueOnce(new Response('', { status: 403 }));
    expect(await service.download('f1', async () => join(root, 'no.pdf'))).toEqual({ ok: false, reason: 'failed' });
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it('reports a file that is not downloadable yet', async () => {
    const { service, fetch } = setup({
      files: {
        f1: fileBody('f1', { moderation_status: 'scanning', download_url: null, download_url_expires_at: null }),
      },
    });
    expect(await service.download('f1', async () => join(root, 'x.pdf'))).toEqual({ ok: false, reason: 'not-ready' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('maps a partial bulk delete', async () => {
    const { service, axios } = setup();
    expect(await service.bulkDelete(['a', 'b', 'c'])).toEqual({
      ok: true,
      deleted: ['a'],
      unshared: [],
      notFound: ['b'],
      failed: ['c'],
    });
    expect(axios.post).toHaveBeenCalledWith('/api/v1/files/bulk-delete', { file_ids: ['a', 'b', 'c'] });
  });

  it('opens only when extension and media type agree on an allowed kind', async () => {
    const { service, deps } = setup({
      files: {
        bad: fileBody('bad', { file_name: 'invoice.exe' }),
        good: fileBody('good', { file_name: 'notes.pdf' }),
      },
    });
    expect(await service.open('bad')).toEqual({ ok: false, reason: 'unsupported' });
    expect(deps.openPath).not.toHaveBeenCalled();
    expect(await service.open('good')).toEqual({ ok: true });
    expect(deps.openPath).toHaveBeenCalledWith(join(root, 'files-open', 'good', 'notes.pdf'));
    expect(canOpenFile('photo.png', 'image/png')).toBe(true);
    expect(canOpenFile('photo.svg', 'image/svg+xml')).toBe(false);
    expect(canOpenFile('script.pdf', 'text/html')).toBe(false);
  });

  it('keeps a server name from escaping the chosen folder', async () => {
    expect(sanitizeFileName('../../etc/passwd')).toBe('passwd');
    expect(sanitizeFileName('..\\..\\evil.txt')).toBe('evil.txt');
    expect(sanitizeFileName('a\u0000b:c.txt')).toBe('a_b_c.txt');
    expect(sanitizeFileName('..')).toBe('file');
    expect(sanitizeFileName('notes.txt. .')).toBe('notes.txt');
    const started = performance.now();
    expect(sanitizeFileName(`a${'.'.repeat(50_000)}b`)).toHaveLength(200);
    expect(performance.now() - started).toBeLessThan(100);
    const { service } = setup({
      files: {
        x: fileBody('x', { file_name: '../escape.pdf' }),
        y: fileBody('y', { file_name: 'escape.pdf' }),
      },
    });
    const folder = join(root, 'picked');
    await mkdir(folder);
    expect(await service.downloadMany(['x', 'y'], async () => folder)).toEqual({
      ok: true,
      folder,
      saved: 2,
      failed: [],
    });
    expect((await readdir(folder)).sort()).toEqual(['escape (2).pdf', 'escape.pdf']);
    expect(await readdir(root)).not.toContain('escape.pdf');
  });

  it('numbers names in one batch that differ only by case', async () => {
    const { service } = setup({
      files: { x: fileBody('x', { file_name: 'Report.pdf' }), y: fileBody('y', { file_name: 'report.pdf' }) },
    });
    const folder = join(root, 'cased');
    await mkdir(folder);
    expect(await service.downloadMany(['x', 'y'], async () => folder)).toMatchObject({ saved: 2, failed: [] });
    expect((await readdir(folder)).map(name => name.toLowerCase()).sort()).toEqual(['report (2).pdf', 'report.pdf']);
  });

  it('drops the previous account caches when the sign-in changes, before any Files call', async () => {
    const { service, media, setScope } = setup();
    await service.list({});
    setScope(null);
    service.syncScope();
    await vi.waitFor(() => expect(media.clearReusableBucket).toHaveBeenCalledTimes(2));
  });

  it('reveals only paths it saved', async () => {
    const { service, deps } = setup();
    const target = join(root, 'saved.pdf');
    await service.download('f1', async () => target);
    expect(await service.reveal(target)).toBe(true);
    expect(await service.reveal('/etc/passwd')).toBe(false);
    expect(deps.showInFolder).toHaveBeenCalledTimes(1);
  });

  it('resets URLs, previews, the cache bucket and uploads on an account change', async () => {
    const { service, axios, media, progress, setScope, deps } = setup();
    let seenSignal: AbortSignal | undefined;
    deps.upload = (_axios, _file, opts: WebUploadOptions) =>
      new Promise<WebUploadResult>(resolve => {
        seenSignal = opts.signal;
        opts.signal.addEventListener('abort', () =>
          resolve({ ok: false, refusal: 'cancelled', detail: 'The upload was cancelled.' })
        );
      });
    await service.download('f1', async () => join(root, 'one.pdf'));
    await service.preview('f1');
    await service.preview('f1');
    await service.upload([{ source: 'bytes', name: 'a.txt', data: new Uint8Array([1]) }]);
    await vi.waitFor(() => expect(seenSignal).toBeDefined());
    const readsBefore = getCalls(axios, 'f1');

    setScope('user-2');
    await service.list({});
    expect(seenSignal?.aborted).toBe(true);
    await vi.waitFor(() => expect(progress.at(-1)).toMatchObject({ state: 'failed', refusal: 'cancelled' }));
    await vi.waitFor(() => expect(media.clearReusableBucket).toHaveBeenCalledTimes(2));
    expect(media.clearReusableBucket).toHaveBeenCalledWith(FILES_BUCKET);
    expect(await service.reveal(join(root, 'one.pdf'))).toBe(false);
    await service.preview('f1');
    // The preview cached under user-1 is gone, so it is read again.
    expect(getCalls(axios, 'f1') - readsBefore).toBe(1);
  });

  it('runs three uploads at a time and reports each outcome', async () => {
    const { service, progress, deps } = setup();
    const folder = join(root, 'a-folder');
    await mkdir(folder);
    const pending: ((result: WebUploadResult) => void)[] = [];
    deps.upload = () => new Promise<WebUploadResult>(resolve => pending.push(resolve));
    const result = await service.upload([
      { source: 'path', path: folder },
      { source: 'bytes', name: 'one.txt', data: new Uint8Array([1]) },
      { source: 'bytes', name: 'two.txt', data: new Uint8Array([1]) },
      { source: 'bytes', name: 'three.txt', data: new Uint8Array([1]) },
      { source: 'bytes', name: 'four.txt', data: new Uint8Array([1]) },
    ]);
    expect(result.ok && result.uploads).toHaveLength(5);
    await vi.waitFor(() =>
      expect(progress).toContainEqual(expect.objectContaining({ name: 'a-folder', refusal: 'folder' }))
    );
    await vi.waitFor(() => expect(pending).toHaveLength(3));
    pending[0]({ ok: true, id: 'new-1' });
    pending[1]({ ok: false, refusal: 'timeout', detail: 'slow', id: 'new-2' });
    await vi.waitFor(() => expect(pending).toHaveLength(4));
    pending[2]({ ok: false, refusal: 'quota', detail: 'full' });
    pending[3]({ ok: true, id: 'new-4' });
    await vi.waitFor(() =>
      expect(
        progress
          .filter(p => p.state === 'done' || p.state === 'failed')
          .map(p => [p.name, p.state, p.refusal ?? p.stillChecking ?? null])
      ).toEqual([
        ['a-folder', 'failed', 'folder'],
        ['one.txt', 'done', null],
        ['two.txt', 'done', true],
        ['three.txt', 'failed', 'quota'],
        ['four.txt', 'done', null],
      ])
    );
  });

  it('cancels a queued upload before it starts', async () => {
    const { service, progress, deps } = setup();
    deps.upload = () => new Promise<WebUploadResult>(() => {});
    const result = await service.upload(
      ['1', '2', '3', '4'].map(n => ({ source: 'bytes' as const, name: `${n}.txt`, data: new Uint8Array([1]) }))
    );
    if (!result.ok) throw new Error('upload refused');
    await service.cancelUpload(result.uploads[3].uploadId);
    expect(progress.at(-1)).toMatchObject({ name: '4.txt', state: 'failed', refusal: 'cancelled' });
  });

  it('refuses a path that is not a regular file or is over the upload cap, without reading it', async () => {
    const { service, progress, deps } = setup();
    const upload = vi.fn(async (): Promise<WebUploadResult> => ({ ok: true, id: 'x' }));
    deps.upload = upload;
    const big = join(root, 'big.bin');
    await writeFile(big, '');
    await truncate(big, MAX_ACCOUNT_FILE_UPLOAD_BYTES + 1);
    await service.upload([
      { source: 'path', path: big },
      { source: 'path', path: '/dev/null' },
    ]);
    await vi.waitFor(() =>
      expect(progress.filter(p => p.state === 'failed').map(p => [p.name, p.refusal])).toEqual(
        expect.arrayContaining([
          ['big.bin', 'too-large'],
          ['null', 'unreadable'],
        ])
      )
    );
    expect(upload).not.toHaveBeenCalled();
  });

  it('fetches only https download URLs', async () => {
    const { service, fetch } = setup({ files: { f1: fileBody('f1', { download_url: 'file:///etc/passwd' }) } });
    expect(await service.download('f1', async () => join(root, 'x.pdf'))).toEqual({ ok: false, reason: 'failed' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('refuses bytes a download URL redirected to a disallowed scheme', async () => {
    const { service, fetch } = setup();
    const redirected = new Response('hello', { status: 200 });
    Object.defineProperty(redirected, 'redirected', { value: true });
    Object.defineProperty(redirected, 'url', { value: 'http://downgraded.example/f1' });
    fetch.mockResolvedValueOnce(redirected);
    expect(await service.download('f1', async () => join(root, 'r.pdf'))).toEqual({ ok: false, reason: 'failed' });
  });

  it('tags what it saves as downloaded', async () => {
    const { service, deps } = setup();
    await service.download('f1', async () => join(root, 'saved.pdf'));
    await service.open('f1');
    expect(deps.markDownloaded).toHaveBeenCalledWith(join(root, 'saved.pdf'));
    expect(deps.markDownloaded).toHaveBeenCalledWith(join(root, 'files-open', 'f1', 'f1.pdf'));
  });

  it('holds a download slot until the body is read, and cancels a 403 body', async () => {
    const ids = ['f1', 'f2', 'f3', 'f4', 'f5'];
    const { service, fetch } = setup({ files: Object.fromEntries(ids.map(id => [id, fileBody(id)])) });
    const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
    const cancelled = vi.fn();
    fetch.mockResolvedValueOnce(new Response(new ReadableStream({ cancel: cancelled }), { status: 403 }));
    fetch.mockImplementation(
      async () => new Response(new ReadableStream<Uint8Array>({ start: c => void streams.push(c) }), { status: 200 })
    );
    const saves = ids.map(id => service.download(id, async () => join(root, `${id}.pdf`)));
    await vi.waitFor(() => expect(streams).toHaveLength(4));
    expect(cancelled).toHaveBeenCalled();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(streams).toHaveLength(4);
    streams[0].close();
    await vi.waitFor(() => expect(streams).toHaveLength(5));
    for (const stream of streams.slice(1)) stream.close();
    expect((await Promise.all(saves)).every(result => result.ok)).toBe(true);
  });

  it('keeps the bulk-delete cap in step with the server', () => {
    expect(MAX_ACCOUNT_FILE_IDS).toBe(MAX_FILE_IDS_PER_REQUEST);
  });
});
