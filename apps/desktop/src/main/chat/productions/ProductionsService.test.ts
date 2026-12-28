import type { ClipVariants } from '@shared/clipVariants';
import { Readable } from 'node:stream';
import { AxiosError, AxiosHeaders } from 'axios';
import { describe, expect, it, vi } from 'vitest';
import type { AuthenticatedApiClient } from '@bike4mind/client-auth';
import type { BillingPayer } from '@shared/account';
import { PERSONAL_PAYER } from '../../account/billingPayer';
import type { MediaApiClient } from '../media/MediaApiClient';
import { NOT_ENABLED_MESSAGE, ProductionsClient, toProductionsError } from './ProductionsClient';
import {
  LIBRARY_IMAGES_LIMIT,
  posterFileId,
  PRODUCTIONS_BUCKET,
  PRODUCTIONS_PAGE_SIZE,
  ProductionsService,
  toDetail,
} from './ProductionsService';
import { defaultStudioTimeline, StudioCompositionResponseSchema } from '@bike4mind/common';

const ID = 'c'.repeat(24);
const FILE = 'f'.repeat(24);
const NOW = '2026-11-20T10:00:00.000Z';

function axiosError(status: number, data: unknown): AxiosError {
  const headers = new AxiosHeaders();
  return new AxiosError('Request failed', 'ERR', undefined, undefined, {
    status,
    statusText: '',
    headers,
    config: { headers },
    data,
  });
}

function composition(overrides: Record<string, unknown> = {}) {
  return {
    id: ID,
    title: 'Launch',
    template: 'ad_campaign',
    brief: {},
    brandKit: { colors: [], productFileIds: [] },
    shots: [{ id: 's1', title: 'Hero shot', fileIds: [FILE], chosenFileId: FILE }],
    timeline: {
      version: 1,
      durationMs: 15_000,
      fps: 30,
      backgroundColor: '#000000',
      outputs: [{ id: 'o1', aspectRatio: '16:9', width: 1920, height: 1080 }],
      tracks: [
        {
          id: 'v1',
          kind: 'video',
          enabled: true,
          clips: [
            { id: 'b', startMs: 4_000, durationMs: 2_000, fileId: 'e'.repeat(24) },
            { id: 'a', startMs: 0, durationMs: 4_000, fileId: FILE },
          ],
        },
        { id: 'cap', kind: 'captions', enabled: true, clips: [{ id: 'k', startMs: 0, durationMs: 1_000, text: 'Hi' }] },
      ],
    },
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function renderJob(overrides: Record<string, unknown> = {}) {
  return {
    id: 'j1',
    groupId: 'g1',
    compositionId: ID,
    state: 'running',
    progress: 0.4,
    output: { id: 'o1', aspectRatio: '16:9', width: 1920, height: 1080 },
    heldCredits: 10,
    settledCredits: null,
    error: null,
    file: null,
    createdAt: NOW,
    ...overrides,
  };
}

function setup(
  options: {
    connected?: boolean;
    payer?: BillingPayer;
    productionMedia?: ReturnType<NonNullable<ConstructorParameters<typeof ProductionsService>[0]['productionMedia']>>;
    localExports?: ConstructorParameters<typeof ProductionsService>[0]['localExports'];
  } = {}
) {
  const account = { scope: 'acct' };
  const patch = vi.fn(async (_url: string, body: unknown) => ({
    data: { composition: composition(body as Record<string, unknown>) },
  }));
  const api = {
    get: vi.fn(async (url: string): Promise<unknown> => {
      if (url.endsWith('/renders')) return { data: [renderJob()] };
      if (url.endsWith(ID)) return { composition: composition() };
      return { data: [composition()] };
    }),
    post: vi.fn(async (url: string, body: unknown): Promise<unknown> =>
      url.endsWith('/renders')
        ? { groupId: 'g2', jobs: [renderJob({ id: 'j2', groupId: 'g2', state: 'pending', progress: null })] }
        : { composition: composition(body as Record<string, unknown>) }
    ),
    delete: vi.fn(async (): Promise<unknown> => undefined),
    getAxiosInstance: () => ({ patch }),
  };
  const files = {
    getFile: vi.fn(async (): Promise<{ download_url: string | null } & Record<string, unknown>> => ({
      id: FILE,
      file_name: 'out.mp4',
      mime_type: 'video/mp4',
      file_size: 10,
      moderation_status: 'clean',
      download_url: 'https://cdn.example.test/out.mp4',
      download_url_expires_at: NOW,
      created_at: NOW,
    })),
    openVideoDownload: vi.fn(async (_url: string, _signal: AbortSignal) => ({
      stream: Readable.from([]),
      contentType: 'video/mp4',
    })),
  };
  const media = {
    saveStream: vi.fn(async () => ({ url: 'b4m-media://productions-cache/x.mp4', mimeType: 'video/mp4' })),
    clearReusableBucket: vi.fn(async () => {}),
    locate: vi.fn(async () => ({ path: '/cache/x.mp4', size: 10, mimeType: 'video/mp4' })),
  };
  const reveal = vi.fn();
  const { productionMedia } = options;
  const service = new ProductionsService({
    reveal,
    connection: () =>
      options.connected === false
        ? null
        : {
            scope: account.scope,
            productions: new ProductionsClient(
              api as unknown as AuthenticatedApiClient,
              async () => options.payer ?? PERSONAL_PAYER
            ),
            files: files as unknown as MediaApiClient,
          },
    media: media as never,
    productionMedia: productionMedia ? () => productionMedia : undefined,
    productionMediaScope: () => account.scope,
    localExports: options.localExports,
  });
  return { service, api, patch, files, media, account, reveal };
}

describe('ProductionsClient.get', () => {
  it.each([true, undefined])('reads a production when local-media support is %s', async supportsLocalMedia => {
    const { api } = setup();
    api.get.mockResolvedValue({ composition: composition(), supportsLocalMedia });
    const client = new ProductionsClient(api as unknown as AuthenticatedApiClient);
    await expect(client.get(ID)).resolves.toMatchObject({ id: ID });
    expect((await client.get(ID)).supportsLocalMedia).toBe(supportsLocalMedia);
  });
});

describe('toProductionsError', () => {
  it('reads the rollout gate as not-enabled on any route', () => {
    const error = toProductionsError(
      axiosError(403, { error: 'Feature not available', code: 'FEATURE_DISABLED' }),
      'x',
      'item'
    );
    expect(error).toMatchObject({ kind: 'not-enabled', message: NOT_ENABLED_MESSAGE });
  });

  it('reads a 404 on the list route as not-enabled and on an item as not-found', () => {
    expect(toProductionsError(axiosError(404, {}), 'x', 'list').kind).toBe('not-enabled');
    expect(toProductionsError(axiosError(404, { error: 'not_found' }), 'x', 'item').kind).toBe('not-found');
  });

  it('keeps any other 403 a failure with the server message (the paid-plan export refusal)', () => {
    const error = toProductionsError(
      axiosError(403, { error: 'Video export needs a paid plan' }),
      'Starting the export',
      'item'
    );
    expect(error).toMatchObject({
      kind: 'failed',
      message: 'Starting the export failed: Video export needs a paid plan',
    });
  });

  it('reads a 401 as signed-out, a bare 5xx by status, and a plain error by its message', () => {
    expect(toProductionsError(axiosError(401, {}), 'x', 'item').kind).toBe('signed-out');
    expect(toProductionsError(axiosError(503, null), 'Loading', 'item').message).toBe('Loading failed with HTTP 503.');
    expect(toProductionsError(new Error('boom'), 'Loading', 'item').message).toBe('Loading failed: boom');
  });

  it('prefers a refusal message over its code', () => {
    const error = toProductionsError(
      axiosError(422, { error: 'empty_timeline', message: 'Add a clip first.' }),
      'Export',
      'item'
    );
    expect(error.message).toBe('Export failed: Add a clip first.');
  });
});

describe('ProductionsService', () => {
  it('lists summaries and pages by skip until a short page', async () => {
    const { service, api } = setup();
    const result = await service.list({});
    expect(api.get).toHaveBeenCalledWith(
      '/api/studio/compositions',
      expect.objectContaining({ params: { limit: PRODUCTIONS_PAGE_SIZE, skip: 0 } })
    );
    expect(result).toEqual({
      ok: true,
      value: { items: [{ id: ID, title: 'Launch', template: 'ad_campaign', updatedAt: NOW }], nextSkip: null },
    });
  });

  it('answers signed-out without a connection', async () => {
    const { service } = setup({ connected: false });
    expect(await service.list({})).toMatchObject({ ok: false, error: { kind: 'signed-out' } });
  });

  it('surfaces the rollout gate as a result, not a throw', async () => {
    const { service, api } = setup();
    api.get.mockRejectedValueOnce(axiosError(403, { code: 'FEATURE_DISABLED' }));
    expect(await service.list({})).toMatchObject({ ok: false, error: { kind: 'not-enabled' } });
  });

  it('rejects a reply that does not match the shared schema', async () => {
    const { service, api } = setup();
    api.get.mockResolvedValueOnce({ data: [{ id: ID }] });
    expect(await service.list({})).toMatchObject({
      ok: false,
      error: { kind: 'failed', message: expect.stringContaining('unexpected reply') },
    });
  });

  it('opens a production with video clips sorted by start and labelled by their shot', async () => {
    const { service } = setup();
    const result = await service.get({ id: ID });
    if (!result.ok) throw new Error(result.error.message);
    expect(result.value.videoTracks[0].clips.map(clip => [clip.id, clip.label])).toEqual([
      ['a', 'Hero shot'],
      ['b', 'Clip 2'],
    ]);
    expect(result.value.otherClipCount).toBe(1);
    expect(result.value.outputs).toEqual([{ id: 'o1', aspectRatio: '16:9', width: 1920, height: 1080 }]);
  });

  it('keeps a fallback clip label with its clip when the order changes', async () => {
    const { service, api } = setup();
    const swapped = composition();
    const track = swapped.timeline.tracks[0] as { clips: Array<{ id: string; startMs: number }> };
    track.clips[0].startMs = 0;
    track.clips[1].startMs = 4_000;
    api.get.mockResolvedValueOnce({ composition: swapped });
    const result = await service.get({ id: ID });
    if (!result.ok) throw new Error(result.error.message);
    expect(result.value.videoTracks[0].clips.map(clip => [clip.id, clip.label])).toEqual([
      ['b', 'Clip 2'],
      ['a', 'Hero shot'],
    ]);
  });

  it('renames with a title-only PATCH', async () => {
    const { service, patch } = setup();
    const result = await service.rename({ id: ID, title: 'Spring launch' });
    expect(patch).toHaveBeenCalledWith(`/api/studio/compositions/${ID}`, { title: 'Spring launch' }, expect.anything());
    expect(result).toMatchObject({ ok: true, value: { title: 'Spring launch' } });
  });

  it('reorders from a fresh read and PATCHes only the timeline', async () => {
    const { service, api, patch } = setup();
    const result = await service.reorder({ id: ID, trackId: 'v1', clipIds: ['b', 'a'] });
    expect(api.get).toHaveBeenCalledWith(`/api/studio/compositions/${ID}`, expect.anything());
    const body = patch.mock.calls[0][1] as { timeline: { tracks: { clips: { id: string; startMs: number }[] }[] } };
    expect(Object.keys(body)).toEqual(['timeline']);
    expect(body.timeline.tracks[0].clips.map(clip => [clip.id, clip.startMs])).toEqual([
      ['b', 0],
      ['a', 2_000],
    ]);
    expect(result.ok).toBe(true);
  });

  it('refuses a reorder against a changed timeline without saving', async () => {
    const { service, patch } = setup();
    const result = await service.reorder({ id: ID, trackId: 'v1', clipIds: ['a'] });
    expect(result).toMatchObject({ ok: false, error: { kind: 'failed' } });
    expect(patch).not.toHaveBeenCalled();
  });

  it('starts a render with the output ids, states a Personal payer as null and maps the jobs', async () => {
    const { service, api } = setup();
    const result = await service.render({ id: ID, outputIds: ['o1'] });
    expect(api.post).toHaveBeenCalledWith(
      `/api/studio/compositions/${ID}/renders`,
      { outputIds: ['o1'], organization_id: null },
      expect.anything()
    );
    expect(result).toMatchObject({ ok: true, value: [{ id: 'j2', state: 'pending', fileId: null }] });
  });

  it('bills a render to the organization picked as payer', async () => {
    const { service, api } = setup({ payer: { organization_id: 'org-1' } });
    await service.render({ id: ID, outputIds: ['o1'] });
    expect(api.post).toHaveBeenCalledWith(
      `/api/studio/compositions/${ID}/renders`,
      { outputIds: ['o1'], organization_id: 'org-1' },
      expect.anything()
    );
  });

  it('shows a finished render in the file manager', async () => {
    const { service, media, reveal } = setup();
    media.saveStream.mockResolvedValue({ url: 'b4m-media://media/productions-cache/x.mp4', mimeType: 'video/mp4' });
    expect(await service.reveal({ fileId: FILE })).toEqual({ ok: true, value: null });
    expect(media.locate).toHaveBeenCalledWith('productions-cache', 'x.mp4');
    expect(reveal).toHaveBeenCalledWith('/cache/x.mp4');
  });

  it('downloads a finished render once into its bucket', async () => {
    const { service, files, media } = setup();
    const first = await service.media({ fileId: FILE });
    const second = await service.media({ fileId: FILE });
    expect(first).toEqual({ ok: true, value: { url: 'b4m-media://productions-cache/x.mp4', mimeType: 'video/mp4' } });
    expect(second).toEqual(first);
    expect(files.getFile).toHaveBeenCalledTimes(1);
    expect(media.saveStream).toHaveBeenCalledWith(
      PRODUCTIONS_BUCKET,
      expect.anything(),
      'video/mp4',
      expect.any(Number)
    );
  });

  it('drops its downloads and the bucket when the account changes', async () => {
    const { service, files, media, account } = setup();
    await service.media({ fileId: FILE });
    media.clearReusableBucket.mockClear();
    account.scope = 'other';
    await service.media({ fileId: FILE });
    expect(files.getFile).toHaveBeenCalledTimes(2);
    expect(media.clearReusableBucket).toHaveBeenCalledWith(PRODUCTIONS_BUCKET);
  });

  it('creates a production with a title and template', async () => {
    const { service, api } = setup();
    const result = await service.create({ title: 'New ad', template: 'social_pack' });
    expect(api.post).toHaveBeenCalledWith(
      '/api/studio/compositions',
      { title: 'New ad', template: 'social_pack' },
      expect.anything()
    );
    expect(result).toMatchObject({ ok: true, value: { title: 'New ad', template: 'social_pack' } });
  });

  it('deletes a production and reads a missing one as not-found', async () => {
    const { service, api } = setup();
    expect(await service.remove({ id: ID })).toEqual({ ok: true, value: { id: ID } });
    expect(api.delete).toHaveBeenCalledWith(`/api/studio/compositions/${ID}`, expect.anything());
    api.delete.mockRejectedValueOnce(axiosError(404, { error: 'not_found' }));
    expect(await service.remove({ id: ID })).toMatchObject({ ok: false, error: { kind: 'not-found' } });
  });

  it('downloads the poster take once and caches it', async () => {
    const { service, files, media } = setup();
    files.getFile.mockResolvedValue({ ...(await files.getFile()), mime_type: 'image/png' });
    files.openVideoDownload.mockResolvedValue({ stream: Readable.from([]), contentType: 'image/png' });
    files.getFile.mockClear();
    media.saveStream.mockResolvedValue({ url: 'b4m-media://productions-cache/p.png', mimeType: 'image/png' });
    const first = await service.poster({ id: ID });
    const second = await service.poster({ id: ID });
    expect(first).toEqual({ ok: true, value: { url: 'b4m-media://productions-cache/p.png', mimeType: 'image/png' } });
    expect(second).toEqual(first);
    expect(files.getFile).toHaveBeenCalledTimes(1);
    expect(files.getFile).toHaveBeenCalledWith(FILE);
  });

  it('reads the poster again after a reorder', async () => {
    const { service, api } = setup();
    await service.poster({ id: ID });
    await service.reorder({ id: ID, trackId: 'v1', clipIds: ['b', 'a'] });
    api.get.mockClear();
    await service.poster({ id: ID });
    expect(api.get).toHaveBeenCalledWith(`/api/studio/compositions/${ID}`, expect.anything());
  });

  it('answers a null poster when the take is not an image', async () => {
    const { service, media } = setup();
    expect(await service.poster({ id: ID })).toEqual({ ok: true, value: null });
    expect(media.saveStream).not.toHaveBeenCalled();
  });

  it('keeps fallback labels with their clips through a reorder', async () => {
    const { service } = setup();
    const before = await service.get({ id: ID });
    const after = await service.reorder({ id: ID, trackId: 'v1', clipIds: ['b', 'a'] });
    if (!before.ok || !after.ok) throw new Error('failed');
    const labels = (detail: typeof before.value) =>
      Object.fromEntries(detail.videoTracks[0].clips.map(clip => [clip.id, clip.label]));
    expect(after.value.videoTracks[0].clips.map(clip => clip.id)).toEqual(['b', 'a']);
    expect(labels(after.value)).toEqual(labels(before.value));
  });

  it('creates a short film with a timeline built from the sizing, and leaves sizing out of the body', async () => {
    const { service, api } = setup();
    await service.create({ title: 'Film', template: 'short_film', sizing: { durationMs: 60_000, aspects: ['9:16'] } });
    const body = api.post.mock.calls[0][1] as Record<string, unknown>;
    expect(body).not.toHaveProperty('sizing');
    expect(body.timeline).toEqual(defaultStudioTimeline('short_film', { durationMs: 60_000, aspects: ['9:16'] }));
  });

  it('lists only Library images that are not blocked', async () => {
    const { service, api } = setup();
    const file = (id: string, mime_type: string, moderation_status: string | null) => ({
      id,
      file_name: `${id}.bin`,
      mime_type,
      file_size: 10,
      moderation_status,
      download_url: null,
      download_url_expires_at: null,
      created_at: NOW,
    });
    api.get.mockResolvedValueOnce({
      files: [
        file('keep', 'image/png', 'clean'),
        file('pending', 'image/jpeg', 'pending'),
        file('blocked', 'image/png', 'blocked'),
        file('video', 'video/mp4', 'clean'),
      ],
    });
    const result = await service.libraryImages({ query: 'logo' });
    expect(api.get).toHaveBeenCalledWith(
      '/api/v1/files/search',
      expect.objectContaining({ params: { type: 'image', limit: LIBRARY_IMAGES_LIMIT, q: 'logo' } })
    );
    expect(result).toEqual({
      ok: true,
      value: [
        { id: 'keep', fileName: 'keep.bin', createdAt: NOW },
        { id: 'pending', fileName: 'pending.bin', createdAt: NOW },
      ],
    });
  });

  it('downloads a Library image once, asks again after a null, and forgets it on an account change', async () => {
    const { service, files, account } = setup();
    const image = { ...(await files.getFile()), mime_type: 'image/png' };
    files.getFile.mockClear();
    files.getFile.mockResolvedValueOnce({ ...image, download_url: null }).mockResolvedValue(image);
    files.openVideoDownload.mockResolvedValue({ stream: Readable.from([]), contentType: 'image/png' });
    expect(await service.image({ fileId: FILE })).toEqual({ ok: true, value: null });
    const ready = await service.image({ fileId: FILE });
    expect(ready).toMatchObject({ ok: true, value: { url: expect.any(String) } });
    expect(await service.image({ fileId: FILE })).toEqual(ready);
    expect(files.getFile).toHaveBeenCalledTimes(2);
    account.scope = 'other';
    await service.image({ fileId: FILE });
    expect(files.getFile).toHaveBeenCalledTimes(3);
  });

  it('answers not-ready while the file has no URL, and retries on the next ask', async () => {
    const { service, files } = setup();
    files.getFile.mockResolvedValueOnce({ ...(await files.getFile()), download_url: null });
    files.getFile.mockClear();
    expect(await service.media({ fileId: FILE })).toMatchObject({ ok: false, error: { kind: 'not-ready' } });
    expect(await service.media({ fileId: FILE })).toMatchObject({ ok: true });
  });

  it('answers an oversized Library file with no URL, without downloading it, and caches that', async () => {
    const { service, files, media } = setup();
    files.getFile.mockResolvedValue({
      ...(await files.getFile()),
      mime_type: 'image/png',
      file_size: 60 * 1024 * 1024,
    });
    files.getFile.mockClear();
    const first = await service.asset({ fileId: FILE });
    expect(first).toMatchObject({ ok: true, value: { id: FILE, mediaKind: 'image', url: null } });
    expect(await service.asset({ fileId: FILE })).toEqual(first);
    expect(files.getFile).toHaveBeenCalledTimes(1);
    expect(files.openVideoDownload).not.toHaveBeenCalled();
    expect(media.saveStream).not.toHaveBeenCalled();
  });
});

describe('local media', () => {
  const LOCAL = `local_${'1'.repeat(32)}.mp4`;
  const store = (located: boolean) => ({
    locate: vi.fn(async () => (located ? { path: '/p/x.mp4', size: 1, mimeType: 'video/mp4' } : null)),
    url: vi.fn((productionId: string, fileId: string) => `b4m-production-media://media/${productionId}/${fileId}`),
    variants: vi.fn(async (): Promise<ClipVariants> => ({})),
    removeProduction: vi.fn(async () => undefined),
    copy: vi.fn(async () => undefined),
  });

  it('plays a kept local file from its own scheme without asking the server', async () => {
    const productionMedia = store(true);
    const { service, files } = setup({ productionMedia });
    const result = await service.asset({ fileId: LOCAL, productionId: ID });
    expect(result).toEqual({
      ok: true,
      value: expect.objectContaining({
        mediaKind: 'video',
        localOnly: true,
        url: `b4m-production-media://media/${ID}/${LOCAL}`,
      }),
    });
    expect(files.getFile).not.toHaveBeenCalled();
  });

  it('gives the URL of the clip made for each aspect ratio', async () => {
    const tall = `local_${'5'.repeat(32)}.mp4`;
    const productionMedia = store(true);
    productionMedia.variants.mockResolvedValue({ '16:9': LOCAL, '9:16': tall });
    const { service } = setup({ productionMedia });
    expect(await service.asset({ fileId: LOCAL, productionId: ID })).toMatchObject({
      ok: true,
      value: {
        variants: {
          '16:9': `b4m-production-media://media/${ID}/${LOCAL}`,
          '9:16': `b4m-production-media://media/${ID}/${tall}`,
        },
      },
    });
  });

  it('answers a local file that is not on this computer with no url, so the views fall back', async () => {
    const { service } = setup({ productionMedia: store(false) });
    const result = await service.asset({ fileId: LOCAL, productionId: ID });
    expect(result).toEqual({ ok: true, value: expect.objectContaining({ url: null, localOnly: true }) });
  });

  it('removes the kept files when the production is deleted', async () => {
    const productionMedia = store(true);
    const { service } = setup({ productionMedia });
    expect(await service.remove({ id: ID })).toEqual({ ok: true, value: { id: ID } });
    expect(productionMedia.removeProduction).toHaveBeenCalledWith(ID);
  });

  it('retains the bytes when a shots save no longer references a local file', async () => {
    const productionMedia = store(true);
    const { service } = setup({ productionMedia });
    const saved = await service.saveShots({ id: ID, shots: [{ id: 's1', title: 'Hero', fileIds: [] }] });
    expect(saved.ok).toBe(true);
    expect(productionMedia.removeProduction).not.toHaveBeenCalled();
    expect(await service.asset({ fileId: LOCAL, productionId: ID })).toMatchObject({
      ok: true,
      value: { url: expect.stringContaining(LOCAL) },
    });
  });

  const localJob = {
    id: `export_${'3'.repeat(32)}`,
    groupId: `export_${'4'.repeat(32)}`,
    state: 'succeeded' as const,
    progress: 1,
    output: { id: 'o1', aspectRatio: '16:9' as const, width: 1920, height: 1080 },
    errorMessage: null,
    local: { url: 'b4m-production-media://media/x' },
    fileId: null,
    durationSeconds: 15,
    createdAt: '2026-11-21T10:00:00.000Z',
  };
  const exporter = () => ({
    start: vi.fn(async () => [localJob]),
    list: vi.fn(async () => [localJob]),
    cancel: vi.fn(),
    stop: vi.fn(async () => undefined),
    locate: vi.fn(async () => ({ path: '/p/export.mp4', size: 10, fileName: 'Launch 16x9.mp4' })),
    saveCopy: vi.fn(async () => true),
  });
  const mixedComposition = () => {
    const mixed = composition();
    (mixed.timeline.tracks[0].clips[0] as { fileId: string }).fileId = LOCAL;
    return mixed;
  };

  it('exports here, with no server render to charge, when any clip is kept on this computer', async () => {
    const localExports = exporter();
    const { service, api } = setup({ localExports });
    api.get.mockResolvedValue({ composition: mixedComposition() });
    expect(await service.render({ id: ID, outputIds: ['o1'], local: true })).toEqual({ ok: true, value: [localJob] });
    expect(localExports.start).toHaveBeenCalledWith(
      expect.objectContaining({ scope: 'acct', outputIds: ['o1'], composition: expect.objectContaining({ id: ID }) })
    );
    expect(api.post).not.toHaveBeenCalled();
  });

  it('finishes export admission before deletion drains the production', async () => {
    const localExports = exporter();
    const { service, api } = setup({ localExports });
    const saved = Promise.withResolvers<unknown>();
    api.get.mockReturnValueOnce(saved.promise);

    const rendering = service.render({ id: ID, outputIds: ['o1'], local: true });
    await vi.waitFor(() => expect(api.get).toHaveBeenCalled());
    const removing = service.remove({ id: ID });
    expect(api.delete).not.toHaveBeenCalled();

    saved.resolve({ composition: mixedComposition() });
    expect(await rendering).toMatchObject({ ok: true });
    expect(await removing).toMatchObject({ ok: true });
    expect(localExports.start).toHaveBeenCalledBefore(localExports.stop);
    expect(localExports.stop).toHaveBeenCalledWith('acct', ID);
  });

  it('exports a Library-only timeline on the server', async () => {
    const localExports = exporter();
    const { service, api } = setup({ localExports });
    expect(await service.render({ id: ID, outputIds: ['o1'] })).toMatchObject({ ok: true, value: [{ id: 'j2' }] });
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(localExports.start).not.toHaveBeenCalled();
  });

  it('refuses to bill an export the user was told is free', async () => {
    const { service, api } = setup({ localExports: exporter() });
    expect(await service.render({ id: ID, outputIds: ['o1'], local: true })).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining('would be billed') },
    });
    expect(api.post).not.toHaveBeenCalled();
  });

  it('lists local and server exports together, newest first, and local ones alone while the server fails', async () => {
    const { service, api } = setup({ localExports: exporter() });
    const both = await service.renders({ id: ID });
    expect(both.ok && both.value.map(job => job.id)).toEqual([localJob.id, 'j1']);
    api.get.mockRejectedValueOnce(axiosError(503, null));
    expect(await service.renders({ id: ID })).toEqual({ ok: true, value: [localJob] });
  });

  it('names the local clips that are not on this computer', async () => {
    const { service, api } = setup({ productionMedia: store(false) });
    api.get.mockResolvedValue({ composition: mixedComposition() });
    expect(await service.get({ id: ID })).toMatchObject({ ok: true, value: { missingLocalClips: ['Video clip'] } });
  });

  it('shows a local export in the file manager from its id alone', async () => {
    const localExports = exporter();
    const { service, reveal } = setup({ localExports });
    await service.revealLocalExport({ id: ID, exportId: localJob.id });
    expect(localExports.locate).toHaveBeenCalledWith('acct', ID, localJob.id);
    expect(reveal).toHaveBeenCalledWith('/p/export.mp4');
  });

  it('refuses to reveal an export after the account changes during lookup', async () => {
    const localExports = exporter();
    const { service, account, reveal } = setup({ localExports });
    localExports.locate.mockImplementation(async () => {
      account.scope = 'other';
      return { path: '/p/export.mp4', size: 10, fileName: 'Launch 16x9.mp4' };
    });

    expect(await service.revealLocalExport({ id: ID, exportId: localJob.id })).toMatchObject({ ok: false });
    expect(reveal).not.toHaveBeenCalled();
  });

  it('shows a local key frame as the list poster from its own scheme', async () => {
    const take = `local_${'2'.repeat(32)}.png`;
    const productionMedia = store(true);
    const { service, api, files } = setup({ productionMedia });
    api.get.mockResolvedValue({
      composition: composition({ shots: [{ id: 's1', title: 'Hero', fileIds: [take], chosenFileId: take }] }),
    });
    const result = await service.poster({ id: ID });
    expect(result).toEqual({
      ok: true,
      value: { url: `b4m-production-media://media/${ID}/${take}`, mimeType: 'image/png' },
    });
    expect(files.getFile).not.toHaveBeenCalled();
  });

  it('lists the enabled local-only clips by shot title', () => {
    const detail = toDetail(
      StudioCompositionResponseSchema.parse(
        composition({
          shots: [{ id: 's1', title: 'Hero shot', fileIds: [LOCAL], clipFileId: LOCAL }],
          timeline: {
            ...defaultStudioTimeline('blank'),
            tracks: [
              {
                id: 'v1',
                kind: 'video',
                enabled: true,
                clips: [{ id: 'a', startMs: 0, durationMs: 1000, fileId: LOCAL }],
              },
            ],
          },
        })
      )
    );
    expect(detail.localOnlyClips).toEqual(['Hero shot']);
  });
});

describe('toDetail', () => {
  it('numbers untitled clips by id in numeric order, whatever their position', () => {
    const parsed = StudioCompositionResponseSchema.parse(
      composition({
        shots: [],
        timeline: {
          ...composition().timeline,
          tracks: [
            {
              id: 'v1',
              kind: 'video',
              enabled: true,
              clips: [
                { id: 'clip10', startMs: 0, durationMs: 1_000, fileId: FILE },
                { id: 'clip2', startMs: 1_000, durationMs: 1_000, fileId: FILE },
              ],
            },
          ],
        },
      })
    );
    expect(toDetail(parsed).videoTracks[0].clips.map(clip => [clip.id, clip.label])).toEqual([
      ['clip10', 'Clip 2'],
      ['clip2', 'Clip 1'],
    ]);
  });
});

describe('posterFileId', () => {
  const parse = (overrides: Record<string, unknown>) => StudioCompositionResponseSchema.parse(composition(overrides));

  it('picks the chosen take behind the first video clip', () => {
    expect(posterFileId(parse({}))).toBe(FILE);
  });

  it('falls back to the brief product photo, then null', () => {
    const product = 'd'.repeat(24);
    expect(posterFileId(parse({ shots: [], brief: { productFileId: product } }))).toBe(product);
    expect(posterFileId(parse({ shots: [] }))).toBeNull();
  });
});
