import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Logger } from '@bike4mind/observability';
import { incidentDoc, PAGE, projectionInput } from '../__fixtures__/projectionInput';
import { buildSnapshot } from '../snapshot';
import { CACHE_CONTROL, CONTENT_TYPE, createS3Publisher } from './s3Publisher';
import { EMPTY_SYNC_STATE, type S3SyncState, type S3SyncStateStore } from './s3SyncState';
import { PublishDeadlineError, type PublicFile, type PublishBatch, type PublishContext } from './types';

const sent: { name: string; input: Record<string, unknown> }[] = [];
let failOn: ((key: string) => Error | undefined) | undefined;
type SentCommand = { constructor: { name: string }; input: Record<string, unknown> };
const send = vi.fn();
const recordSend = async (command: SentCommand) => {
  const error = failOn?.(String(command.input.Key));
  if (error) throw error;
  sent.push({ name: command.constructor.name, input: command.input });
  return {};
};
const createS3Client = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/fab-pipeline', () => ({ createS3Client }));

const BUCKET = 'sentinel-bucket';
const REGION = 'test-region-1';
const PREFIX = 'data/v1/';

const batch = (retracted: string[] = []): PublishBatch =>
  buildSnapshot(
    projectionInput({ incidents: [incidentDoc(), incidentDoc({ publicId: 'bcdefghijk', title: 'Another issue' })] }),
    retracted,
    PAGE
  ).batch;

const ctxOf = (extra: Partial<PublishContext> = {}): PublishContext => ({
  seq: 5,
  now: new Date('2026-03-10T12:00:00Z'),
  probesAsOf: new Date('2026-03-10T12:00:00Z'),
  deadlineAt: Number.MAX_SAFE_INTEGER,
  nowMs: () => 0,
  ...extra,
});

const memoryState = (): S3SyncStateStore & {
  saved: S3SyncState;
  bucket: string | null;
  saves: number;
  failSave: boolean;
} => {
  const store = {
    saved: EMPTY_SYNC_STATE,
    bucket: null as string | null,
    saves: 0,
    failSave: false,
    read: async (bucket: string) => (store.bucket === bucket ? store.saved : EMPTY_SYNC_STATE),
    save: async (bucket: string, state: S3SyncState) => {
      if (store.failSave) throw new Error('mongo down');
      store.saved = state;
      store.bucket = bucket;
      store.saves += 1;
    },
  };
  return store;
};

const publisher = (state: S3SyncStateStore = memoryState(), bucket = BUCKET) =>
  createS3Publisher({ bucket, region: REGION, state });
const keys = (name?: string) => sent.filter(item => !name || item.name === name).map(item => String(item.input.Key));

beforeEach(() => {
  sent.length = 0;
  failOn = undefined;
  send.mockReset();
  send.mockImplementation(recordSend);
  createS3Client.mockReset();
  createS3Client.mockImplementation(() => ({ send }));
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('createS3Publisher', () => {
  it('writes every file under the data prefix with its content type and cache control', async () => {
    const files = batch();
    await publisher().publish(files, ctxOf());

    expect(keys('PutObjectCommand').sort()).toEqual(files.files.map(file => `${PREFIX}${file.key}`).sort());
    const kindOf = new Map(files.files.map(file => [`${PREFIX}${file.key}`, file.kind]));
    for (const { input } of sent) {
      expect(input.Bucket).toBe(BUCKET);
      expect(input.ContentType).toBe(CONTENT_TYPE[kindOf.get(String(input.Key))!]);
      expect(input.CacheControl).toBe(CACHE_CONTROL[kindOf.get(String(input.Key))!]);
      expect(input).not.toHaveProperty('ACL');
    }
    expect(CACHE_CONTROL).toMatchObject({
      summary: 'public, max-age=15, stale-if-error=86400',
      statusJson: 'public, max-age=15',
      incidents: 'public, max-age=60, stale-if-error=86400',
      incident: 'public, max-age=60, stale-if-error=86400',
      archive: 'public, max-age=300',
      uptime: 'public, max-age=60, stale-if-error=86400',
      feedAtom: 'public, max-age=60, stale-if-error=86400',
      feedRss: 'public, max-age=60, stale-if-error=86400',
    });
    expect(CONTENT_TYPE).toMatchObject({
      summary: 'application/json; charset=utf-8',
      feedAtom: 'application/atom+xml; charset=utf-8',
      feedRss: 'application/rss+xml; charset=utf-8',
    });
    const atom = sent.find(item => item.input.Key === `${PREFIX}feed.atom`);
    expect(String(atom?.input.Body)).toMatch(/^<\?xml/);
  });

  it('skips an unchanged feed on the next publish', async () => {
    const instance = publisher();
    await instance.publish(batch(), ctxOf());
    sent.length = 0;
    await instance.publish(batch(), ctxOf({ seq: 6 }));
    expect(keys('PutObjectCommand')).not.toContain(`${PREFIX}feed.atom`);
    expect(keys('PutObjectCommand')).not.toContain(`${PREFIX}feed.rss`);
  });

  it('builds its client once from createS3Client with the snapshot region', async () => {
    const instance = publisher();
    await instance.publish(batch(), ctxOf());
    await instance.publish(batch(), ctxOf({ seq: 6 }));
    expect(createS3Client).toHaveBeenCalledTimes(1);
    expect(createS3Client).toHaveBeenCalledWith({ region: REGION });
  });

  it('writes incidents, archive, index, feeds and uptime before the summary and status files, whatever the input order', async () => {
    const shuffled: PublishBatch = { files: [...batch().files].reverse(), deleteKeys: [] };
    await publisher().publish(shuffled, ctxOf());
    expect(keys().map(key => key.slice(PREFIX.length))).toEqual([
      'incidents/abcdefghij.json',
      'incidents/bcdefghijk.json',
      expect.stringMatching(/^archive\/\d{4}\.json$/),
      'incidents.json',
      'feed.atom',
      'feed.rss',
      'uptime.json',
      'summary.json',
      'status.json',
    ]);
  });

  it('deletes the objects of retracted incidents before any write, and keeps going when they are already gone', async () => {
    const files = batch();
    await publisher().publish({ ...files, deleteKeys: ['incidents/zzzzzzzzzz.json', 'archive/2020.json'] }, ctxOf());
    const names = sent.map(item => item.name);
    expect(names.slice(0, 2)).toEqual(['DeleteObjectCommand', 'DeleteObjectCommand']);
    expect(names.slice(2).every(name => name === 'PutObjectCommand')).toBe(true);
    expect(keys('DeleteObjectCommand')).toEqual([`${PREFIX}archive/2020.json`, `${PREFIX}incidents/zzzzzzzzzz.json`]);
  });

  it('checks the deadline before each write and each delete', async () => {
    const files = batch();
    const ctx = ctxOf({ deadlineAt: 1000, nowMs: () => (send.mock.calls.length >= 3 ? 1000 : 0) });
    await expect(
      publisher().publish({ ...files, deleteKeys: ['incidents/zzzzzzzzzz.json'] }, ctx)
    ).rejects.toBeInstanceOf(PublishDeadlineError);
    expect(send).toHaveBeenCalledTimes(3);
  });

  it('writes nothing once the deadline has passed', async () => {
    await expect(publisher().publish(batch(), ctxOf({ deadlineAt: 10, nowMs: () => 10 }))).rejects.toBeInstanceOf(
      PublishDeadlineError
    );
    await expect(
      publisher().publish(
        { files: [], deleteKeys: ['incidents/zzzzzzzzzz.json'] },
        ctxOf({ deadlineAt: 10, nowMs: () => 11 })
      )
    ).rejects.toBeInstanceOf(PublishDeadlineError);
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    ['an unknown kind', { kind: 'feed', key: 'feed.atom', data: {} }],
    ['a key outside the set', { kind: 'incident', key: 'incidents/../summary.json', data: {} }],
    ['a leading slash', { kind: 'summary', key: '/summary.json', data: {} }],
    ['an empty segment', { kind: 'incident', key: 'incidents//abcdefghij.json', data: {} }],
    ['a key of the wrong kind', { kind: 'summary', key: 'uptime.json', data: {} }],
    ['an unpublished prefix', { kind: 'archive', key: 'pages/incidents/abcdefghij.html', data: {} }],
    ['a product feed traversal', { kind: 'ecosystemFeedAtom', key: 'ecosystem/products/../x.atom', data: '<feed/>' }],
    [
      'a product feed of the wrong format',
      { kind: 'ecosystemFeedRss', key: 'ecosystem/products/x.atom', data: '<rss/>' },
    ],
  ])('refuses %s before writing anything', async (_label, file) => {
    const files = batch();
    await expect(
      publisher().publish({ files: [...files.files, file as unknown as PublicFile], deleteKeys: [] }, ctxOf())
    ).rejects.toThrow('outside the published set');
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    '../summary.json',
    '/summary.json',
    'incidents//abcdefghij.json',
    'breakglass.json',
    'ecosystem/products/../x.atom',
    'ecosystem/products/x.xml',
    'ecosystem/badges/../x.svg',
    'ecosystem/badges/_unknown.svg',
    'ecosystem/unfurl/../x.html',
    'ecosystem/unfurl/x.htm',
    '',
  ])('refuses to delete %j', async key => {
    await expect(publisher().publish({ files: [], deleteKeys: [key] }, ctxOf())).rejects.toThrow(
      'outside the published set'
    );
    expect(send).not.toHaveBeenCalled();
  });

  it('writes badges as SVG with no stale-if-error, the product badge stamped with its tick, unknown first', async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"></svg>';
    await publisher().publish(
      {
        files: [
          {
            kind: 'ecosystemBadge',
            key: 'ecosystem/badges/example-app.svg',
            data: { svg, generatedAt: '2026-07-01T12:00:00.000Z', hardStaleAfterSeconds: 600 },
          },
          { kind: 'ecosystemBadgeUnknown', key: 'ecosystem/badges/_unknown.svg', data: svg },
        ],
        deleteKeys: ['ecosystem/badges/old-app.svg'],
      },
      ctxOf()
    );
    const puts = sent.filter(item => item.name === 'PutObjectCommand').map(item => item.input);
    expect(puts.map(input => input.Key)).toEqual([
      `${PREFIX}ecosystem/badges/_unknown.svg`,
      `${PREFIX}ecosystem/badges/example-app.svg`,
    ]);
    expect(puts[1]).toMatchObject({
      ContentType: 'image/svg+xml',
      CacheControl: 'public, max-age=60',
      Metadata: { 'generated-at': '2026-07-01T12:00:00.000Z', 'hard-stale-after-seconds': '600' },
    });
    expect(puts[0]).not.toHaveProperty('Metadata');
    expect(keys('DeleteObjectCommand')).toEqual([`${PREFIX}ecosystem/badges/old-app.svg`]);
  });

  it('writes an unfurl stub as HTML and deletes a stale one', async () => {
    const html = '<!DOCTYPE html>\n<html></html>';
    await publisher().publish(
      {
        files: [{ kind: 'ecosystemUnfurl', key: 'ecosystem/unfurl/example-app.html', data: html }],
        deleteKeys: ['ecosystem/unfurl/old-app.html'],
      },
      ctxOf()
    );
    const puts = sent.filter(item => item.name === 'PutObjectCommand').map(item => item.input);
    expect(puts.map(input => input.Key)).toEqual([`${PREFIX}ecosystem/unfurl/example-app.html`]);
    expect(puts[0]).toMatchObject({ ContentType: 'text/html; charset=utf-8', Body: html });
    expect(puts[0]?.CacheControl).toMatch(/^public, max-age=300, /);
    expect(keys('DeleteObjectCommand')).toEqual([`${PREFIX}ecosystem/unfurl/old-app.html`]);
  });

  it.each([
    ['an unfurl traversal', { kind: 'ecosystemUnfurl', key: 'ecosystem/unfurl/../x.html', data: '<!DOCTYPE html>' }],
    [
      'an unfurl stub that is not a document',
      { kind: 'ecosystemUnfurl', key: 'ecosystem/unfurl/x-app.html', data: '' },
    ],
    [
      'a badge traversal',
      {
        kind: 'ecosystemBadge',
        key: 'ecosystem/badges/../x.svg',
        data: { svg: '<svg x/>', generatedAt: '2026-07-01T12:00:00.000Z', hardStaleAfterSeconds: 900 },
      },
    ],
    [
      'a badge without a tick',
      {
        kind: 'ecosystemBadge',
        key: 'ecosystem/badges/example-app.svg',
        data: { svg: '<svg x/>', generatedAt: 'later', hardStaleAfterSeconds: 900 },
      },
    ],
    [
      'a badge without a hard-stale threshold',
      {
        kind: 'ecosystemBadge',
        key: 'ecosystem/badges/example-app.svg',
        data: { svg: '<svg x/>', generatedAt: '2026-07-01T12:00:00.000Z', hardStaleAfterSeconds: 0 },
      },
    ],
    [
      'a badge that is not SVG',
      { kind: 'ecosystemBadgeUnknown', key: 'ecosystem/badges/_unknown.svg', data: '<html>' },
    ],
  ])('refuses %s before writing anything', async (_label, file) => {
    await expect(
      publisher().publish({ files: [file as unknown as PublicFile], deleteKeys: [] }, ctxOf())
    ).rejects.toThrow();
    expect(send).not.toHaveBeenCalled();
  });

  it('writes and deletes product feeds with their feed content type', async () => {
    await publisher().publish(
      {
        files: [{ kind: 'ecosystemFeedAtom', key: 'ecosystem/products/example-app.atom', data: '<feed/>' }],
        deleteKeys: ['ecosystem/products/old-app.rss'],
      },
      ctxOf()
    );
    const put = sent.find(item => item.name === 'PutObjectCommand');
    expect(put?.input).toMatchObject({
      Key: `${PREFIX}ecosystem/products/example-app.atom`,
      ContentType: 'application/atom+xml; charset=utf-8',
      CacheControl: expect.stringMatching(/^public, max-age=60/),
    });
    expect(keys('DeleteObjectCommand')).toEqual([`${PREFIX}ecosystem/products/old-app.rss`]);
  });

  it('logs the key and the error class only, then rethrows', async () => {
    class SlowDown extends Error {
      name = 'SlowDown';
    }
    failOn = key => (key.endsWith('uptime.json') ? new SlowDown('bucket policy text and request id') : undefined);
    const logged = vi.spyOn(Logger, 'error').mockImplementation(() => undefined);

    await expect(publisher().publish(batch(), ctxOf())).rejects.toThrow('bucket policy text');

    expect(logged).toHaveBeenCalledTimes(1);
    expect(logged).toHaveBeenCalledWith('[status] s3 publish failed', { key: 'uptime.json', errorClass: 'SlowDown' });
    expect(keys()).not.toContain(`${PREFIX}summary.json`);
  });

  it('records its sync time after a full publish, not after a summary-only or failed one', async () => {
    const state = memoryState();
    const instance = publisher(state);
    const full = batch();
    const summaryOnly: PublishBatch = { files: full.files.slice(-2), deleteKeys: [] };

    await instance.publish(summaryOnly, ctxOf());
    expect(state.saves).toBe(0);
    expect(await instance.lastSyncedAt?.()).toBeNull();

    failOn = key => (key.endsWith('summary.json') ? new Error('down') : undefined);
    vi.spyOn(Logger, 'error').mockImplementation(() => undefined);
    await expect(instance.publish(full, ctxOf())).rejects.toThrow('down');
    expect(await instance.lastSyncedAt?.()).toBeNull();
    // Two incidents, the archive and both feeds were written before the summary failed.
    expect(state.saved.etags.size).toBe(5);

    failOn = undefined;
    const now = new Date('2026-03-10T12:05:00Z');
    const result = await instance.publish(full, ctxOf({ now }));
    expect(await instance.lastSyncedAt?.()).toEqual(now);
    expect(result).toMatchObject({ written: 4, skipped: 5 });
  });

  it('finishes the set across publishes that each have time for only a few writes, and advances the time last', async () => {
    const many = buildSnapshot(
      projectionInput({
        incidents: ['abcdefghij', 'bcdefghijk', 'cdefghijkl', 'defghijklm', 'efghijklmn', 'fghijklmno'].map(id =>
          incidentDoc({ publicId: id, title: `Issue ${id}` })
        ),
      }),
      [],
      PAGE
    ).batch;
    const state = memoryState();
    const instance = publisher(state);
    vi.spyOn(Logger, 'error').mockImplementation(() => undefined);
    const perPublish = 4;
    let attempts = 0;
    let done = false;
    while (!done && attempts < 10) {
      attempts += 1;
      const before = send.mock.calls.length;
      const ctx = ctxOf({ deadlineAt: 100, nowMs: () => (send.mock.calls.length - before >= perPublish ? 100 : 0) });
      try {
        await instance.publish(many, ctx);
        done = true;
      } catch (error) {
        expect(error).toBeInstanceOf(PublishDeadlineError);
        expect(await instance.lastSyncedAt?.()).toBeNull();
      }
    }
    expect(done).toBe(true);
    expect(attempts).toBe(4);
    expect(await instance.lastSyncedAt?.()).not.toBeNull();
    expect(keys('PutObjectCommand').filter(key => key.includes('incidents/'))).toHaveLength(6);
    expect(keys().slice(-2)).toEqual([`${PREFIX}summary.json`, `${PREFIX}status.json`]);
  });

  it('does not fail a publish whose state could not be saved, and does not advance the time', async () => {
    const state = memoryState();
    state.failSave = true;
    const logged = vi.spyOn(Logger, 'error').mockImplementation(() => undefined);
    await expect(publisher(state).publish(batch(), ctxOf())).resolves.toMatchObject({ written: 9 });
    expect(logged).toHaveBeenCalledWith('[status] s3 sync state was not saved', { errorClass: 'Error' });
    expect(await publisher(state).lastSyncedAt?.()).toBeNull();
  });

  it('keeps the publish error when the state save fails too', async () => {
    const state = memoryState();
    state.failSave = true;
    vi.spyOn(Logger, 'error').mockImplementation(() => undefined);
    failOn = key => (key.endsWith('uptime.json') ? new Error('s3 down') : undefined);
    await expect(publisher(state).publish(batch(), ctxOf())).rejects.toThrow('s3 down');
  });

  it('forgets everything recorded for another bucket', async () => {
    const state = memoryState();
    await publisher(state).publish(batch(), ctxOf());
    send.mockClear();
    sent.length = 0;
    const other = publisher(state, 'other-sentinel-bucket');
    expect(await other.lastSyncedAt?.()).toBeNull();
    const result = await other.publish(batch(), ctxOf());
    expect(result.skipped).toBe(0);
    expect(keys('PutObjectCommand')).toHaveLength(9);
  });

  it('aborts a request still running at the deadline and reports it as a deadline error', async () => {
    send.mockImplementation(
      (_command: unknown, options?: { abortSignal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          options?.abortSignal?.addEventListener('abort', () => reject(new Error('aborted')));
        })
    );
    const logged = vi.spyOn(Logger, 'error').mockImplementation(() => undefined);
    const ctx = ctxOf({ deadlineAt: Date.now() + 30, nowMs: () => Date.now() });
    await expect(publisher().publish(batch(), ctx)).rejects.toBeInstanceOf(PublishDeadlineError);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][1]).toEqual({ abortSignal: expect.any(AbortSignal) });
    expect(logged).not.toHaveBeenCalled();
  });

  it.each(['summary.json', 'status.json', 'incidents.json', 'uptime.json'])('refuses to delete %s', async key => {
    await expect(publisher().publish({ files: [], deleteKeys: [key] }, ctxOf())).rejects.toThrow(
      'outside the published set'
    );
    expect(send).not.toHaveBeenCalled();
  });
});
