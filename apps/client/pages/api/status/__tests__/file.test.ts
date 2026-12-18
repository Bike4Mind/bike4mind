import { JSDOM } from 'jsdom';
import type { NextApiRequest, NextApiResponse } from 'next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ALLOWED_NAMES, INCIDENT_ID, call, snapshotDoc, stored, summaryBody, type Reply } from './harness';

const mocks = vi.hoisted(() => ({
  docs: new Map<string, { key: string; body: string; etag: string }>(),
  findOne: vi.fn(),
  connectDB: vi.fn(),
  getSettingsMap: vi.fn(),
  warn: vi.fn(),
}));

vi.mock('@bike4mind/database', () => ({
  StatusSnapshot: {
    findOne: (query: { key: string }) => ({ select: () => ({ lean: async () => mocks.findOne(query.key) }) }),
  },
  adminSettingsRepository: {},
}));
vi.mock('@bike4mind/database/connect', () => ({ connectDB: mocks.connectDB }));
vi.mock('@bike4mind/utils', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/utils')>()),
  getSettingsMap: mocks.getSettingsMap,
}));
vi.mock('@bike4mind/observability', () => ({
  Logger: class {
    warn = mocks.warn;
  },
}));
vi.mock('@bike4mind/server-utils/utils/config', () => ({
  Config: { MONGODB_URI: 'mongodb://db.invalid/%STAGE%', STAGE: 'test' },
}));

type Handler = Parameters<typeof call>[0];
let handler: Handler;

const seed = (overrides: Record<string, unknown> = {}) => {
  mocks.docs.clear();
  for (const [key, body] of Object.entries({ ...stored(), ...overrides })) {
    if (body !== undefined) mocks.docs.set(key, snapshotDoc(key, body));
  }
};

const setEnabled = (value: boolean) =>
  mocks.getSettingsMap.mockResolvedValue({ statusPagePublicEnabled: value ? 'true' : 'false' });

const fixedBody = (reply: Reply, error: string) => {
  expect(reply.text).toBe(JSON.stringify({ error }));
  expect(reply.headers['cache-control']).toBe('no-store');
};

beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-23T19:40:07Z'));
  vi.stubEnv('APP_URL', 'https://app.example.com');
  vi.stubEnv('STATUS_PAGE_URL', '');
  vi.stubEnv('B4M_SELF_HOST', 'true');
  mocks.findOne.mockReset().mockImplementation(async (key: string) => mocks.docs.get(key) ?? null);
  mocks.connectDB.mockReset().mockResolvedValue(undefined);
  mocks.getSettingsMap.mockReset();
  mocks.warn.mockReset();
  seed();
  setEnabled(true);
  vi.resetModules();
  handler = (await import('../[file]')).default as Handler;
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('GET /api/status/<file>', () => {
  it.each(ALLOWED_NAMES)('serves %s with the right type and cache policy', async (name, key) => {
    const reply = await call(handler, name);
    expect(reply.status).toBe(200);
    expect(reply.headers['x-content-type-options']).toBe('nosniff');
    expect(reply.headers.etag).toMatch(/^"[^"]+"$/);
    if (name === 'feed.atom') expect(reply.headers['content-type']).toBe('application/atom+xml; charset=utf-8');
    else if (name === 'feed.rss') expect(reply.headers['content-type']).toBe('application/rss+xml; charset=utf-8');
    else {
      expect(reply.headers['content-type']).toBe('application/json; charset=utf-8');
      expect(JSON.parse(reply.text)).toBeTypeOf('object');
      expect(reply.headers.etag).toBe(`"etag-${key}"`);
    }
  });

  it.each([
    ['summary.json', 'public, max-age=15, stale-if-error=86400'],
    ['status.json', 'public, max-age=15'],
    ['incidents.json', 'public, max-age=60, stale-if-error=86400'],
    [`incident-${INCIDENT_ID}.json`, 'public, max-age=60, stale-if-error=86400'],
    ['uptime.json', 'public, max-age=60, stale-if-error=86400'],
    ['archive-2025.json', 'public, max-age=300'],
    ['feed.atom', 'public, max-age=60'],
    ['feed.rss', 'public, max-age=60'],
  ])('sets Cache-Control on %s', async (name, expected) => {
    expect((await call(handler, name)).headers['cache-control']).toBe(expected);
  });

  it.each([
    'breakglass.json',
    'external.json',
    'probe-keys.json',
    'summary.json.bak',
    'Summary.json',
    'incident-short.json',
    'incident-K3V9Q2M7XA.json',
    `incident-${INCIDENT_ID}x.json`,
    'incidents.json/extra',
    'archive-20x6.json',
    'archive-202.json',
    '../summary.json',
    'constructor',
    '__proto__',
    'toString',
    '',
    'a'.repeat(200),
  ])('answers 404 with a fixed body for the name %j and never reads the database', async name => {
    const reply = await call(handler, name);
    expect(reply.status).toBe(404);
    fixedBody(reply, 'not_found');
    expect(mocks.connectDB).not.toHaveBeenCalled();
    expect(mocks.findOne).not.toHaveBeenCalled();
  });

  it('answers 404 for a repeated or missing file parameter', async () => {
    expect((await call(handler, ['summary.json', 'status.json'])).status).toBe(404);
    expect((await call(handler, undefined)).status).toBe(404);
  });

  it('answers 404 where a status site is configured, before any database read', async () => {
    vi.stubEnv('STATUS_PAGE_URL', 'https://status.example.com');
    for (const [name] of ALLOWED_NAMES) {
      const reply = await call(handler, name);
      expect(reply.status).toBe(404);
      fixedBody(reply, 'not_found');
    }
    expect(mocks.connectDB).not.toHaveBeenCalled();
    expect(mocks.getSettingsMap).not.toHaveBeenCalled();
  });

  it('serves normally when STATUS_PAGE_URL is not a valid status site origin', async () => {
    vi.stubEnv('STATUS_PAGE_URL', 'https://app.example.com');
    expect((await call(handler, 'summary.json')).status).toBe(200);
  });

  it('answers 404 while the public page is disabled, without reading any file', async () => {
    setEnabled(false);
    const reply = await call(handler, 'summary.json');
    expect(reply.status).toBe(404);
    fixedBody(reply, 'not_found');
    expect(mocks.findOne).not.toHaveBeenCalled();
  });

  it('answers 404 for a file that was never published', async () => {
    mocks.docs.delete('summary.json');
    const reply = await call(handler, 'summary.json');
    expect(reply.status).toBe(404);
    fixedBody(reply, 'not_found');
  });

  it('rejects methods other than GET and HEAD', async () => {
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH'] as const) {
      const reply = await call(handler, 'summary.json', { method });
      expect(reply.status).toBe(405);
      expect(reply.headers.allow).toBe('GET, HEAD');
      fixedBody(reply, 'method_not_allowed');
    }
    expect(mocks.findOne).not.toHaveBeenCalled();
  });

  it('answers HEAD with the headers and no body', async () => {
    const reply = await call(handler, 'summary.json', { method: 'HEAD' });
    expect(reply.status).toBe(200);
    expect(reply.text).toBe('');
    expect(reply.headers.etag).toBe('"etag-summary.json"');
  });
});

describe('GET /api/status/ecosystem/<path>', () => {
  const GENERATED = '2026-11-23T19:40:00Z';
  const indexBody = {
    schemaVersion: 1,
    seq: 1,
    generatedAt: GENERATED,
    products: [{ slug: 'example-app', name: 'Example App', order: 1, state: 'operational', url: null, siteCount: 0 }],
  };
  const productBody = {
    schemaVersion: 1,
    seq: 1,
    generatedAt: GENERATED,
    product: {
      slug: 'example-app',
      name: 'Example App',
      description: null,
      url: null,
      order: 1,
      state: 'operational',
      dependsOn: ['chat'],
      sites: [],
      checks: [],
    },
  };

  const callEcosystem = async (path: string[]) => {
    const { createMocks } = await import('node-mocks-http');
    const { req, res } = createMocks<NextApiRequest, NextApiResponse>({ method: 'GET', query: { path } });
    const ecosystem = (await import('../ecosystem/[...path]')).default;
    await ecosystem(req, res);
    return { status: res._getStatusCode(), text: res._getData() as string, headers: res.getHeaders() };
  };

  beforeEach(() => {
    mocks.docs.set('ecosystem/index.json', snapshotDoc('ecosystem/index.json', { ...indexBody, extra: 1 }));
    mocks.docs.set(
      'ecosystem/products/example-app.json',
      snapshotDoc('ecosystem/products/example-app.json', productBody)
    );
  });

  it('serves the index, stripping unknown keys', async () => {
    const reply = await callEcosystem(['index.json']);
    expect(reply.status).toBe(200);
    expect(JSON.parse(reply.text)).toEqual(indexBody);
    expect(reply.headers['cache-control']).toBe('public, max-age=60, stale-if-error=86400');
  });

  it('serves a product summary', async () => {
    const reply = await callEcosystem(['products', 'example-app.json']);
    expect(reply.status).toBe(200);
    expect(JSON.parse(reply.text)).toEqual(productBody);
  });

  it.each([
    [['summary.json']],
    [['index.json', 'extra']],
    [['products', 'x.json']],
    [['products', 'Example-App.json']],
    [['products', 'Example-App.atom']],
    [['products', 'example-app.xml']],
    [['products', '..', 'summary.json']],
    [[]],
  ])('answers 404 for %j without reading the database', async path => {
    const reply = await callEcosystem(path);
    expect(reply.status).toBe(404);
    expect(mocks.findOne).not.toHaveBeenCalled();
  });

  const callFeed = async (file: string, options: { method?: 'GET' | 'HEAD'; etag?: string } = {}) => {
    const { createMocks } = await import('node-mocks-http');
    const { req, res } = createMocks<NextApiRequest, NextApiResponse>({
      method: options.method ?? 'GET',
      query: { path: ['products', file] },
      headers: options.etag ? { 'if-none-match': options.etag } : {},
    });
    const ecosystem = (await import('../ecosystem/[...path]')).default;
    await ecosystem(req, res);
    return { status: res._getStatusCode(), text: res._getData() as string, headers: res.getHeaders() };
  };

  it.each([
    ['example-app.atom', 'application/atom+xml; charset=utf-8', '<entry>'],
    ['example-app.rss', 'application/rss+xml; charset=utf-8', '<item>'],
  ])('serves the product feed %s with incidents on its dependencies', async (file, type, entryTag) => {
    const reply = await callFeed(file);
    expect(reply.status).toBe(200);
    expect(reply.headers['content-type']).toBe(type);
    expect(reply.headers['cache-control']).toBe('public, max-age=60');
    expect(reply.text).toContain('<title>Example App status</title>');
    expect(reply.text).toContain(`https://app.example.com/status/incidents/${INCIDENT_ID}`);
    expect(reply.text).toContain(`https://app.example.com/api/status/ecosystem/products/${file}`);
    expect(reply.text).toContain(entryTag);
  });

  it('leaves out incidents on components the product does not depend on', async () => {
    mocks.docs.set(
      'ecosystem/products/example-app.json',
      snapshotDoc('ecosystem/products/example-app.json', {
        ...productBody,
        product: { ...productBody.product, dependsOn: ['sign-in'] },
      })
    );
    const reply = await callFeed('example-app.atom');
    expect(reply.status).toBe(200);
    expect(reply.text).toContain('<title>Example App status</title>');
    expect(reply.text).not.toContain('<entry>');
  });

  it('answers 404 for a feed of a product that is not published', async () => {
    expect((await callFeed('other-app.atom')).status).toBe(404);
    expect((await callFeed('other-app.rss')).status).toBe(404);
  });

  it('answers 404 for a product feed when a status site serves the files', async () => {
    vi.stubEnv('STATUS_PAGE_URL', 'https://status.example.com');
    expect((await callFeed('example-app.atom')).status).toBe(404);
  });

  it('answers HEAD without a body and 304 on a matching etag', async () => {
    const head = await callFeed('example-app.rss', { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(head.text).toBe('');
    const first = await callFeed('example-app.rss');
    const second = await callFeed('example-app.rss', { etag: String(first.headers.etag) });
    expect(second.status).toBe(304);
  });

  const callBadge = (file: string, options: { method?: 'GET' | 'HEAD'; etag?: string } = {}) =>
    (async () => {
      const { createMocks } = await import('node-mocks-http');
      const { req, res } = createMocks<NextApiRequest, NextApiResponse>({
        method: options.method ?? 'GET',
        query: { path: ['badges', file] },
        headers: options.etag ? { 'if-none-match': options.etag } : {},
      });
      const ecosystem = (await import('../ecosystem/[...path]')).default;
      await ecosystem(req, res);
      return { status: res._getStatusCode(), text: res._getData() as string, headers: res.getHeaders() };
    })();

  it('serves a product badge as locked-down SVG with the product state', async () => {
    const reply = await callBadge('example-app.svg');
    expect(reply.status).toBe(200);
    expect(reply.headers['content-type']).toBe('image/svg+xml');
    expect(reply.headers['cache-control']).toBe('public, max-age=60');
    expect(reply.headers['content-security-policy']).toBe("default-src 'none'; style-src 'unsafe-inline'");
    expect(reply.headers['x-content-type-options']).toBe('nosniff');
    expect(reply.text).toContain('<title>Example App: operational</title>');
  });

  it('reads unknown once the product file is past its hard-stale threshold', async () => {
    vi.setSystemTime(Date.parse(GENERATED) + 900_000);
    expect((await callBadge('example-app.svg')).text).toContain('Example App: operational');
    vi.setSystemTime(Date.parse(GENERATED) + 901_000 + 11_000);
    expect((await callBadge('example-app.svg')).text).toContain('Example App: unknown');
  });

  it('serves the unknown badge uncached when the product cannot be read', async () => {
    mocks.findOne.mockRejectedValueOnce(new Error('down'));
    const reply = await callBadge('example-app.svg');
    expect(reply.status).toBe(200);
    expect(reply.headers['cache-control']).toBe('no-store');
    expect(reply.text).toContain('<title>status: unknown</title>');
  });

  it.each(['other-app.svg', 'Example-App.svg', '_unknown.svg', 'example-app.png'])(
    'answers 404 for badge %s',
    async file => {
      expect((await callBadge(file)).status).toBe(404);
    }
  );

  it('answers 404 for a badge when a status site serves the files', async () => {
    vi.stubEnv('STATUS_PAGE_URL', 'https://status.example.com');
    expect((await callBadge('example-app.svg')).status).toBe(404);
  });

  it('answers a badge HEAD without a body and 304 on a matching etag', async () => {
    const head = await callBadge('example-app.svg', { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(head.text).toBe('');
    const first = await callBadge('example-app.svg');
    expect((await callBadge('example-app.svg', { etag: String(first.headers.etag) })).status).toBe(304);
  });

  it('answers 404 before anything is published', async () => {
    mocks.docs.delete('ecosystem/index.json');
    expect((await callEcosystem(['index.json'])).status).toBe(404);
  });
});

describe('conditional requests', () => {
  it.each([
    ['the exact tag', '"etag-summary.json"'],
    ['a weak tag', 'W/"etag-summary.json"'],
    ['a list', '"other", "etag-summary.json"'],
    ['a wildcard', '*'],
  ])('answers 304 for %s', async (_name, header) => {
    const reply = await call(handler, 'summary.json', { headers: { 'if-none-match': header } });
    expect(reply.status).toBe(304);
    expect(reply.text).toBe('');
    expect(reply.headers.etag).toBe('"etag-summary.json"');
    expect(reply.headers['cache-control']).toBe('public, max-age=15, stale-if-error=86400');
  });

  it('answers 200 for a different tag and again once the file changes', async () => {
    expect((await call(handler, 'summary.json', { headers: { 'if-none-match': '"other"' } })).status).toBe(200);
    mocks.docs.set('summary.json', snapshotDoc('summary.json', summaryBody(), 'etag-two'));
    vi.setSystemTime(Date.now() + 11_000);
    const reply = await call(handler, 'summary.json', { headers: { 'if-none-match': '"etag-summary.json"' } });
    expect(reply.status).toBe(200);
    expect(reply.headers.etag).toBe('"etag-two"');
  });

  it('keeps feed tags stable while the data is unchanged', async () => {
    const first = await call(handler, 'feed.atom');
    const second = await call(handler, 'feed.atom', { headers: { 'if-none-match': String(first.headers.etag) } });
    expect(second.status).toBe(304);
  });
});

describe('memory copy and database errors', () => {
  it('reads a file at most once every 10 seconds', async () => {
    await call(handler, 'summary.json');
    await call(handler, 'summary.json');
    expect(mocks.findOne).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 10_001);
    await call(handler, 'summary.json');
    expect(mocks.findOne).toHaveBeenCalledTimes(2);
  });

  it('shares one read between concurrent requests', async () => {
    await Promise.all(Array.from({ length: 5 }, () => call(handler, 'incidents.json')));
    expect(mocks.findOne).toHaveBeenCalledTimes(1);
  });

  it('does not read a missing file again within 10 seconds', async () => {
    const name = 'incident-aaaaaaaaaa.json';
    expect((await call(handler, name)).status).toBe(404);
    expect((await call(handler, name)).status).toBe(404);
    expect(mocks.findOne).toHaveBeenCalledTimes(1);
  });

  it('serves the last good copy when the database fails, so the page shows stale', async () => {
    const first = await call(handler, 'summary.json');
    mocks.findOne.mockRejectedValue(new Error('mongodb://user:secret@db.internal:27017 refused'));
    mocks.connectDB.mockRejectedValue(new Error('connect failed'));
    vi.setSystemTime(Date.now() + 11_000);
    const reply = await call(handler, 'summary.json');
    expect(reply.status).toBe(200);
    expect(reply.text).toBe(first.text);
    expect(JSON.parse(reply.text).probesAsOf).toBe('2026-11-23T19:40:00Z');
  });

  it('does not retry the database on every request while it is down', async () => {
    await call(handler, 'summary.json');
    mocks.findOne.mockRejectedValue(new Error('down'));
    vi.setSystemTime(Date.now() + 11_000);
    await call(handler, 'summary.json');
    await call(handler, 'summary.json');
    await call(handler, 'summary.json');
    expect(mocks.findOne).toHaveBeenCalledTimes(2);
  });

  it('answers a fixed 503 with no error text when there is no copy', async () => {
    const message = 'mongodb://admin:hunter2@db.internal:27017 ECONNREFUSED';
    mocks.findOne.mockRejectedValue(new Error(message));
    const reply = await call(handler, 'summary.json');
    expect(reply.status).toBe(503);
    fixedBody(reply, 'unavailable');
    expect(JSON.stringify(reply)).not.toMatch(/hunter2|mongodb|ECONNREFUSED|internal/);
    expect(JSON.stringify(mocks.warn.mock.calls)).not.toMatch(/hunter2|mongodb:/);
  });

  it('answers a fixed 503 when the connection fails and there is no copy', async () => {
    mocks.connectDB.mockRejectedValue(new Error('no route to host db.internal'));
    const reply = await call(handler, 'uptime.json');
    expect(reply.status).toBe(503);
    fixedBody(reply, 'unavailable');
  });

  it('answers 503 when the setting cannot be read and was never known', async () => {
    mocks.getSettingsMap.mockRejectedValue(new Error('settings down'));
    const reply = await call(handler, 'summary.json');
    expect(reply.status).toBe(503);
    fixedBody(reply, 'unavailable');
    expect(mocks.findOne).not.toHaveBeenCalled();
  });

  it('keeps serving on the last known setting when the setting read fails', async () => {
    expect((await call(handler, 'summary.json')).status).toBe(200);
    mocks.getSettingsMap.mockRejectedValue(new Error('settings down'));
    vi.setSystemTime(Date.now() + 11_000);
    expect((await call(handler, 'summary.json')).status).toBe(200);
  });

  it('picks up a disable within 10 seconds', async () => {
    expect((await call(handler, 'summary.json')).status).toBe(200);
    setEnabled(false);
    vi.setSystemTime(Date.now() + 10_001);
    expect((await call(handler, 'summary.json')).status).toBe(404);
  });

  it('answers 503 for a stored file that no longer parses', async () => {
    mocks.docs.set('summary.json', { key: 'summary.json', body: '{"schemaVersion":1}', etag: 'bad' });
    const reply = await call(handler, 'summary.json');
    expect(reply.status).toBe(503);
    fixedBody(reply, 'unavailable');
  });

  it('answers 503 for a stored file that is not JSON', async () => {
    mocks.docs.set('summary.json', { key: 'summary.json', body: '<html>', etag: 'bad' });
    expect((await call(handler, 'summary.json')).status).toBe(503);
  });

  it('keeps the fixed files through a flood of distinct incident and archive names', async () => {
    const fixedNames = ['summary.json', 'status.json', 'incidents.json', 'uptime.json'];
    for (const name of fixedNames) expect((await call(handler, name)).status).toBe(200);
    for (let n = 0; n < 400; n += 1) {
      const id = n.toString(36).padStart(10, '0');
      mocks.docs.set(
        `incidents/${id}.json`,
        snapshotDoc(`incidents/${id}.json`, stored()[`incidents/${INCIDENT_ID}.json`])
      );
      await call(handler, `incident-${id}.json`);
      await call(handler, `incident-z${n.toString(36).padStart(9, '0')}.json`);
      await call(handler, `archive-${String(1000 + (n % 9000))}.json`);
    }
    mocks.findOne.mockRejectedValue(new Error('down'));
    vi.setSystemTime(Date.now() + 11_000);
    for (const name of fixedNames) expect((await call(handler, name)).status, name).toBe(200);
  });

  it('keeps the incident cache bounded', async () => {
    for (let n = 0; n < 400; n += 1) {
      const id = n.toString(36).padStart(10, '0');
      mocks.docs.set(
        `incidents/${id}.json`,
        snapshotDoc(`incidents/${id}.json`, stored()[`incidents/${INCIDENT_ID}.json`])
      );
      await call(handler, `incident-${id}.json`);
    }
    const reads = mocks.findOne.mock.calls.length;
    await call(handler, `incident-${(0).toString(36).padStart(10, '0')}.json`);
    expect(mocks.findOne.mock.calls.length).toBe(reads + 1);
  });

  it('forgets a miss after a few seconds', async () => {
    const name = 'incident-bbbbbbbbbb.json';
    expect((await call(handler, name)).status).toBe(404);
    vi.setSystemTime(Date.now() + 6_000);
    mocks.docs.set(
      'incidents/bbbbbbbbbb.json',
      snapshotDoc('incidents/bbbbbbbbbb.json', stored()[`incidents/${INCIDENT_ID}.json`])
    );
    expect((await call(handler, name)).status).toBe(200);
  });

  describe('deadlines and the age cap', () => {
    const hang = () => new Promise<never>(() => {});
    const settle = async <T>(work: Promise<T>) => {
      await vi.advanceTimersByTimeAsync(2_600);
      return work;
    };

    it('shares one setting read between concurrent requests', async () => {
      mocks.getSettingsMap.mockClear();
      await Promise.all(Array.from({ length: 5 }, () => call(handler, 'summary.json')));
      expect(mocks.getSettingsMap).toHaveBeenCalledTimes(1);
    });

    it('answers 503 when the setting read hangs and no value is known', async () => {
      mocks.getSettingsMap.mockImplementation(hang);
      const reply = await settle(call(handler, 'summary.json'));
      expect(reply.status).toBe(503);
      fixedBody(reply, 'unavailable');
    });

    it('retries a timed-out setting read and ignores its late value', async () => {
      const delayed = Promise.withResolvers<{ statusPagePublicEnabled: string }>();
      mocks.getSettingsMap.mockReturnValueOnce(delayed.promise);
      try {
        expect((await settle(call(handler, 'summary.json'))).status).toBe(503);
        expect((await settle(call(handler, 'summary.json'))).status).toBe(200);
        expect(mocks.getSettingsMap).toHaveBeenCalledTimes(2);
        delayed.resolve({ statusPagePublicEnabled: 'false' });
        await vi.advanceTimersByTimeAsync(0);
        expect((await call(handler, 'summary.json')).status).toBe(200);
        expect(mocks.getSettingsMap).toHaveBeenCalledTimes(2);
      } finally {
        delayed.resolve({ statusPagePublicEnabled: 'false' });
      }
    });

    it('retries a timed-out file read and ignores its late content', async () => {
      const delayed = Promise.withResolvers<ReturnType<typeof snapshotDoc> | null>();
      mocks.findOne.mockReturnValueOnce(delayed.promise);
      const current = snapshotDoc('summary.json', summaryBody(), 'current');
      mocks.docs.set('summary.json', current);
      try {
        expect((await settle(call(handler, 'summary.json'))).status).toBe(503);
        const recovered = await settle(call(handler, 'summary.json'));
        expect(recovered.status).toBe(200);
        expect(recovered.headers.etag).toBe('"current"');
        expect(mocks.findOne).toHaveBeenCalledTimes(2);
        delayed.resolve(snapshotDoc('summary.json', summaryBody(), 'expired-read'));
        await vi.advanceTimersByTimeAsync(0);
        const afterLateRead = await call(handler, 'summary.json');
        expect(afterLateRead.headers.etag).toBe('"current"');
        expect(mocks.findOne).toHaveBeenCalledTimes(2);
      } finally {
        delayed.resolve(null);
      }
    });

    it('keeps serving on the last known setting when the setting read hangs', async () => {
      expect((await call(handler, 'summary.json')).status).toBe(200);
      mocks.getSettingsMap.mockImplementation(hang);
      vi.setSystemTime(Date.now() + 11_000);
      expect((await settle(call(handler, 'summary.json'))).status).toBe(200);
    });

    it('serves the last copy when a file read hangs', async () => {
      const first = await call(handler, 'summary.json');
      mocks.findOne.mockImplementation(hang);
      vi.setSystemTime(Date.now() + 11_000);
      const reply = await settle(call(handler, 'summary.json'));
      expect(reply.status).toBe(200);
      expect(reply.text).toBe(first.text);
    });

    it('answers a fixed 503 when a file read hangs and there is no copy', async () => {
      mocks.findOne.mockImplementation(hang);
      const reply = await settle(call(handler, 'uptime.json'));
      expect(reply.status).toBe(503);
      fixedBody(reply, 'unavailable');
    });

    it('serves the copy while it is young and answers 503 once it passes the hard-stale age', async () => {
      expect((await call(handler, 'summary.json')).status).toBe(200);
      mocks.findOne.mockRejectedValue(new Error('down'));
      for (const seconds of [60, 400, 800, 890]) {
        vi.setSystemTime(new Date('2026-11-23T19:40:07Z').getTime() + seconds * 1000);
        expect((await call(handler, 'summary.json')).status, `${seconds}s`).toBe(200);
      }
      vi.setSystemTime(new Date('2026-11-23T19:40:07Z').getTime() + 901_000);
      const reply = await call(handler, 'summary.json');
      expect(reply.status).toBe(503);
      fixedBody(reply, 'unavailable');
    });

    it('recovers once the database answers again', async () => {
      await call(handler, 'summary.json');
      mocks.findOne.mockRejectedValue(new Error('down'));
      vi.setSystemTime(Date.now() + 901_000);
      expect((await call(handler, 'summary.json')).status).toBe(503);
      mocks.findOne.mockImplementation(async (key: string) => mocks.docs.get(key) ?? null);
      vi.setSystemTime(Date.now() + 11_000);
      expect((await call(handler, 'summary.json')).status).toBe(200);
    });
  });
});

describe('what is served', () => {
  it('drops a field the public schema does not name', async () => {
    const body = {
      ...summaryBody(),
      internalNote: 'SENTINEL_leak',
      page: { ...summaryBody().page, ownerEmail: 'SENTINEL_x' },
    };
    mocks.docs.set('summary.json', snapshotDoc('summary.json', body));
    const reply = await call(handler, 'summary.json');
    expect(reply.status).toBe(200);
    expect(reply.text).not.toContain('SENTINEL');
    expect(JSON.parse(reply.text).page.title).toBe('Example Status');
  });

  it('builds Atom and RSS feeds with one entry per update, keyed by incident and update id', async () => {
    for (const [name, root] of [
      ['feed.atom', 'feed'],
      ['feed.rss', 'rss'],
    ] as const) {
      const reply = await call(handler, name);
      const doc = new JSDOM(reply.text, { contentType: 'application/xml' }).window.document;
      expect(doc.documentElement.localName).toBe(root);
      expect(reply.text).toContain(`https://app.example.com/status/incidents/${INCIDENT_ID}`);
      expect(reply.text).toContain('https://app.example.com/api/status/' + name);
      const entry = doc.getElementsByTagName(root === 'feed' ? 'entry' : 'item')[0];
      const id = entry.getElementsByTagName(root === 'feed' ? 'id' : 'guid')[0].textContent;
      expect(id).toBe(`https://app.example.com/status/incidents/${INCIDENT_ID}#u_one`);
      expect(reply.text).toContain('[major] Chat responses are slow: Resolved (2026-11-23 19:40 UTC)');
    }
  });

  it('adds an entry for a new update after the data changes, and reuses the build when nothing did', async () => {
    const first = await call(handler, 'feed.atom');
    const reads = mocks.findOne.mock.calls.length;
    expect((await call(handler, 'feed.atom')).text).toBe(first.text);
    expect(mocks.findOne.mock.calls.length).toBe(reads);

    const key = `incidents/${INCIDENT_ID}.json`;
    const body = stored()[key] as { incident: { updates: unknown[] } };
    body.incident.updates.push({
      id: 'u_two',
      at: '2026-11-23T19:50:00Z',
      status: 'resolved',
      body: 'More <b>detail</b>.',
      edited: false,
      truncated: false,
    });
    mocks.docs.set(key, snapshotDoc(key, body, 'etag-changed'));
    vi.setSystemTime(Date.now() + 11_000);
    const second = await call(handler, 'feed.rss');
    expect(second.text).toContain(`${INCIDENT_ID}#u_two`);
    expect(second.text).toContain(`${INCIDENT_ID}#u_one`);
    expect(second.text).not.toContain('<b>');
  });

  it('answers 404 for a feed when the index is missing, and 503 when it cannot be read', async () => {
    mocks.docs.delete('incidents.json');
    expect((await call(handler, 'feed.atom')).status).toBe(404);
    mocks.findOne.mockRejectedValue(new Error('down'));
    vi.setSystemTime(Date.now() + 11_000);
    seed();
    vi.resetModules();
    handler = (await import('../[file]')).default as Handler;
    expect((await call(handler, 'feed.rss')).status).toBe(503);
  });

  it('takes feed links from the stored app address, never from the request', async () => {
    const reply = await call(handler, 'feed.atom', {
      headers: { host: 'evil.example.net', 'x-forwarded-host': 'evil.example.net' },
    });
    expect(reply.text).not.toContain('evil.example.net');
  });
});
