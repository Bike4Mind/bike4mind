import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { Logger } from '@bike4mind/observability';

vi.mock('../../../../apiKeyService', () => ({
  getSerperKey: vi.fn(),
  getSearxngUrl: vi.fn(),
  getWebSearchProviderSetting: vi.fn(),
}));

import { getSerperKey, getSearxngUrl, getWebSearchProviderSetting } from '../../../../apiKeyService';
import {
  WEB_SEARCH_WORST_CASE_MS,
  createSearxngProvider,
  createSerpApiProvider,
  resolveWebSearchProvider,
  resolveWebSearchProviders,
  serpApiSearch,
} from './providers';

const mockGetSerperKey = vi.mocked(getSerperKey);
const mockGetSearxngUrl = vi.mocked(getSearxngUrl);
const mockGetProvider = vi.mocked(getWebSearchProviderSetting);
const adapters = {} as Parameters<typeof resolveWebSearchProvider>[0];

function jsonRes(body: unknown, ok = true, status = 200): Response {
  return {
    ok,
    status,
    statusText: ok ? 'OK' : 'Service Unavailable',
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

const fetchMock = vi.fn();
const realFetch = globalThis.fetch;
vi.stubGlobal('fetch', fetchMock);
afterAll(() => {
  vi.stubGlobal('fetch', realFetch);
});

beforeEach(() => {
  fetchMock.mockReset();
  mockGetSerperKey.mockReset();
  mockGetSearxngUrl.mockReset();
  mockGetProvider.mockReset();
});

describe('createSearxngProvider', () => {
  it('parses results[].{title,url,content} and queries the JSON endpoint', async () => {
    fetchMock.mockResolvedValue(
      jsonRes({
        results: [
          { url: 'https://a.com', title: 'A', content: 'about a' },
          { url: 'https://b.com', title: 'B', content: 'about b' },
        ],
      })
    );

    const results = await createSearxngProvider('http://searxng:8080').search('cats', 5);

    expect(results).toEqual([
      { title: 'A', url: 'https://a.com', snippet: 'about a' },
      { title: 'B', url: 'https://b.com', snippet: 'about b' },
    ]);
    const calledUrl = String(fetchMock.mock.calls[0][0]);
    expect(calledUrl).toContain('http://searxng:8080/search');
    expect(calledUrl).toContain('format=json');
    expect(calledUrl).toContain('q=cats');
  });

  it('maps img_src / thumbnail_src into thumbnail + images', async () => {
    fetchMock.mockResolvedValue(
      jsonRes({
        results: [
          {
            url: 'https://a.com',
            title: 'A',
            content: 'about a',
            img_src: 'https://img/a.jpg',
            thumbnail_src: 'https://img/a-small.jpg',
          },
          { url: 'https://b.com', title: 'B', content: 'about b' },
        ],
      })
    );

    const results = await createSearxngProvider('http://searxng:8080').search('cats', 5);

    expect(results[0]).toMatchObject({
      thumbnail: 'https://img/a.jpg',
      images: ['https://img/a.jpg', 'https://img/a-small.jpg'],
    });
    expect(results[1].thumbnail).toBeUndefined();
  });

  it('trims a trailing slash on the base URL', async () => {
    fetchMock.mockResolvedValue(jsonRes({ results: [] }));
    await createSearxngProvider('http://searxng:8080/').search('q');
    expect(String(fetchMock.mock.calls[0][0])).toContain('http://searxng:8080/search');
  });

  it('returns [] on a malformed body (results missing or not an array)', async () => {
    fetchMock.mockResolvedValue(jsonRes({ nope: true }));
    expect(await createSearxngProvider('http://s').search('q')).toEqual([]);
  });

  it('skips entries without a url and non-object entries', async () => {
    fetchMock.mockResolvedValue(jsonRes({ results: [{ title: 'no url' }, 42, null] }));
    expect(await createSearxngProvider('http://s').search('q')).toEqual([]);
  });

  it('returns [] when the request fails/aborts', async () => {
    fetchMock.mockRejectedValue(new Error('The operation was aborted'));
    expect(await createSearxngProvider('http://s').search('q')).toEqual([]);
  });

  it('returns [] on a non-OK response', async () => {
    fetchMock.mockResolvedValue(jsonRes({}, false, 503));
    expect(await createSearxngProvider('http://s').search('q')).toEqual([]);
  });

  it('caps results to numResults (default 3)', async () => {
    const results = Array.from({ length: 6 }, (_, i) => ({ url: `https://r${i}.com` }));
    fetchMock.mockResolvedValue(jsonRes({ results }));
    expect((await createSearxngProvider('http://s').search('q', 2)).length).toBe(2);
    fetchMock.mockResolvedValue(jsonRes({ results }));
    expect((await createSearxngProvider('http://s').search('q')).length).toBe(3);
  });
});

describe('createSerpApiProvider', () => {
  it('maps organic_results[].{title,link,snippet} and drops entries without a link', async () => {
    mockGetSerperKey.mockResolvedValue('serp-key');
    fetchMock.mockResolvedValue(
      jsonRes({
        organic_results: [{ title: 'T', link: 'https://x.com', snippet: 'snip' }, { title: 'no link' }],
      })
    );

    const results = await createSerpApiProvider(adapters).search('q', 3);

    expect(results).toEqual([{ title: 'T', url: 'https://x.com', snippet: 'snip' }]);
    expect(String(fetchMock.mock.calls[0][0])).toContain('serpapi.com/search');
  });

  describe('Google redirect links', () => {
    const goto = 'https://www.google.com/goto?url=CAESbQHEIkXXfkdQfUOcj3jCcCrbU_Q9Sm6KNCsW3U00gfIe4yo0ZAllFg';

    const searchWith = async (entry: Record<string, unknown>) => {
      mockGetSerperKey.mockResolvedValue('serp-key');
      fetchMock.mockResolvedValue(jsonRes({ organic_results: [{ title: 'T', snippet: 's', ...entry }] }));
      return createSerpApiProvider(adapters).search('q', 3);
    };

    const malformedLabelValues: ReadonlyArray<{ label: string; value: unknown }> = [
      { label: 'a number', value: 42 },
      { label: 'zero', value: 0 },
      { label: 'false', value: false },
      { label: 'true', value: true },
      { label: 'an object', value: {} },
      { label: 'an array', value: [] },
      { label: 'null', value: null },
      { label: 'undefined', value: undefined },
      { label: 'an empty string', value: '' },
    ];

    it.each(malformedLabelValues)('keeps valid hits when optional source is $label', async ({ value }) => {
      const direct = 'https://example.com/healthy?original=1';
      mockGetSerperKey.mockResolvedValue('serp-key');
      fetchMock.mockResolvedValue(
        jsonRes({
          organic_results: [
            { title: 'Redirect', link: goto, displayed_link: '10+ comments', source: value },
            { title: 'Healthy sibling', link: direct },
          ],
        })
      );

      const results = await createSerpApiProvider(adapters).search('q', 3);

      expect(results.map(result => result.url)).toEqual([goto, direct]);
      expect(results[0]).not.toHaveProperty('displayHost');
      expect(results[1].title).toBe('Healthy sibling');
    });

    it.each(malformedLabelValues)(
      'retains the platform fallback when optional breadcrumb is $label',
      async ({ value }) => {
        const results = await searchWith({ link: goto, displayed_link: value, source: 'Reddit \u00b7 r/investing' });

        expect(results[0]).toMatchObject({ url: goto, displayHost: 'Reddit' });
      }
    );

    it('keeps the redirect as url and carries the destination host from the breadcrumb', async () => {
      const results = await searchWith({
        link: goto,
        displayed_link: 'https://massive.com \u203a blog \u203a polygon-is-now-massive',
      });

      expect(results[0]).toMatchObject({ url: goto, displayHost: 'massive.com' });
    });

    it('reads the host of a /url redirect and a bare-host breadcrumb', async () => {
      const redirect = 'https://www.google.com/url?sa=t&url=CAESVQ';
      const results = await searchWith({ link: redirect, displayed_link: 'https://www.massive.com' });

      expect(results[0]).toMatchObject({ url: redirect, displayHost: 'www.massive.com' });
    });

    it('still reads the host when the breadcrumb path is cut short', async () => {
      const results = await searchWith({
        link: goto,
        displayed_link: 'https://www.lambdafin.com \u203a articles \u203a api-for-stock-t\u2026',
      });

      expect(results[0].displayHost).toBe('www.lambdafin.com');
    });

    it('reads the host when the breadcrumb has no spaces around its separator', async () => {
      const results = await searchWith({ link: goto, displayed_link: 'https://massive.com\u203ablog\u203aapi' });

      expect(results[0].displayHost).toBe('massive.com');
    });

    it('reads unspaced ASCII breadcrumbs without a platform fallback and retains sibling URLs', async () => {
      const direct = 'https://example.com/healthy?original=1';
      mockGetSerperKey.mockResolvedValue('serp-key');
      fetchMock.mockResolvedValue(
        jsonRes({
          organic_results: [
            { title: 'Redirect', link: goto, displayed_link: 'https://site.com>section>page' },
            { title: 'Healthy sibling', link: direct },
          ],
        })
      );

      const results = await createSerpApiProvider(adapters).search('q', 3);

      expect(results.map(result => result.url)).toEqual([goto, direct]);
      expect(results[0]).toMatchObject({ title: 'Redirect', displayHost: 'site.com' });
      expect(results[1]).toMatchObject({ title: 'Healthy sibling', url: direct });
    });

    it('strips markdown link characters from a platform name', async () => {
      const results = await searchWith({ link: goto, displayed_link: '5 likes', source: 'Foo](https://x.y) (Bar)' });

      expect(results[0].displayHost).toBe('Foohttps://x.y Bar');
    });

    it('falls back to the platform name in source when the breadcrumb is not a URL', async () => {
      const results = await searchWith({
        link: goto,
        displayed_link: '10+ comments',
        source: 'Reddit \u00b7 r/investing',
      });

      expect(results[0]).toMatchObject({ url: goto, displayHost: 'Reddit' });
    });

    it('uses a source without a separator as the platform name', async () => {
      const results = await searchWith({ link: goto, displayed_link: '5 likes', source: 'DataDrivenInvestor' });

      expect(results[0].displayHost).toBe('DataDrivenInvestor');
    });

    it('caps a long platform name at 40 characters', async () => {
      const source = 'abcdefghij'.repeat(6);
      const results = await searchWith({ link: goto, displayed_link: '10+ comments', source });

      expect(results[0].displayHost).toHaveLength(40);
      expect(results[0].displayHost).toBe(source.slice(0, 40));
    });

    it('prefers the breadcrumb host over source', async () => {
      const results = await searchWith({
        link: goto,
        displayed_link: 'https://medium.datadriveninvestor.com \u203a best-stock-ma...',
        source: 'DataDrivenInvestor',
      });

      expect(results[0].displayHost).toBe('medium.datadriveninvestor.com');
    });

    it.each([
      ['a Google source', 'Google \u00b7 Search'],
      ['an empty source', ''],
      ['a source with no platform name', ' \u00b7 r/investing'],
    ])('sets no displayHost for %s', async (_label, source) => {
      const results = await searchWith({ link: goto, displayed_link: '10+ comments', source });

      expect(results[0]).not.toHaveProperty('displayHost');
    });

    it('does not read source on a direct link', async () => {
      const direct = 'https://www.reddit.com/r/investing/comments/1/best_apis/';
      const results = await searchWith({
        link: direct,
        displayed_link: '10+ comments',
        source: 'Reddit \u00b7 r/investing',
      });

      expect(results[0]).toEqual({ title: 'T', url: direct, snippet: 's' });
    });

    it.each([
      ['a non-URL such as a video view count', '920+ views'],
      ['a breadcrumb that is itself a Google host', 'https://www.google.com \u203a search'],
      ['no displayed_link', undefined],
      ['a breadcrumb with a non-web scheme', 'ftp://example.com \u203a a'],
    ])('sets no displayHost for %s', async (_label, displayed_link) => {
      const results = await searchWith({ link: goto, displayed_link });

      expect(results[0].url).toBe(goto);
      expect(results[0]).not.toHaveProperty('displayHost');
    });

    it('sets no displayHost on a /goto link from a non-Google host', async () => {
      const lookalike = 'https://google.evil.com/goto?url=CAESbQ';
      const results = await searchWith({ link: lookalike, displayed_link: 'https://massive.com' });

      expect(results[0]).toEqual({ title: 'T', url: lookalike, snippet: 's' });
    });

    it('sets no displayHost on a direct link even when displayed_link differs', async () => {
      const results = await searchWith({ link: 'https://x.com/a?b=1', displayed_link: 'https://other.com \u203a a' });

      expect(results[0]).toEqual({ title: 'T', url: 'https://x.com/a?b=1', snippet: 's' });
    });
  });

  it('carries organic thumbnails through as thumbnail + images', async () => {
    mockGetSerperKey.mockResolvedValue('serp-key');
    fetchMock.mockResolvedValue(
      jsonRes({
        organic_results: [{ title: 'T', link: 'https://x.com', snippet: 'snip', thumbnail: 'https://img/x.jpg' }],
      })
    );

    const results = await createSerpApiProvider(adapters).search('q', 3);

    expect(results[0]).toMatchObject({ thumbnail: 'https://img/x.jpg', images: ['https://img/x.jpg'] });
  });

  // `inline_images` names the owning page `source`, NOT `link` - reading `link` here matched
  // nothing against a live SerpAPI response, so every inline image was silently discarded.
  it('attaches inline_images by their `source` page and shopping_results by their `link`', async () => {
    mockGetSerperKey.mockResolvedValue('serp-key');
    fetchMock.mockResolvedValue(
      jsonRes({
        organic_results: [
          { title: 'A', link: 'https://a.com/p', snippet: '' },
          { title: 'B', link: 'https://b.com/p', snippet: '' },
        ],
        inline_images: [{ source: 'https://a.com/p', original: 'https://img/a1.jpg', thumbnail: 'https://tbn/a1.jpg' }],
        shopping_results: [
          { link: 'https://a.com/p', original: 'https://img/a2.jpg' },
          // Same host, different path: must NOT be borrowed by https://b.com/p.
          { link: 'https://b.com/other', thumbnail: 'https://img/wrong.jpg' },
        ],
      })
    );

    const results = await createSerpApiProvider(adapters).search('q', 3);

    expect(results[0].images).toEqual(['https://img/a1.jpg', 'https://img/a2.jpg']);
    expect(results[1].images).toBeUndefined();
    expect(results[1].thumbnail).toBeUndefined();
  });

  // A real shopping_results entry carries BOTH fields - `source` is a merchant display name
  // ("Jomashop"), never a URL, so keying it the same way as inline_images (by `source`) would key
  // this entry by a merchant name that can never match an organic hit's `link`, silently dropping
  // the whole shopping_results half of the pool. Only catchable when `source` is actually present.
  it('keys a shopping_results entry by `link` even when it also carries a `source` merchant name', async () => {
    mockGetSerperKey.mockResolvedValue('serp-key');
    fetchMock.mockResolvedValue(
      jsonRes({
        organic_results: [{ title: 'A', link: 'https://a.com/p', snippet: '' }],
        shopping_results: [{ link: 'https://a.com/p', source: 'Jomashop', original: 'https://img/shop.jpg' }],
      })
    );

    const results = await createSerpApiProvider(adapters).search('q', 3);

    expect(results[0].images).toEqual(['https://img/shop.jpg']);
  });

  // The organic thumbnail is a ~92px preview and becomes the card's HERO tile (the one scaled up
  // the most) if it sorts first, which is exactly backwards.
  it('orders the full-size images ahead of the low-resolution organic thumbnail', async () => {
    mockGetSerperKey.mockResolvedValue('serp-key');
    fetchMock.mockResolvedValue(
      jsonRes({
        organic_results: [{ title: 'A', link: 'https://a.com/p', snippet: '', thumbnail: 'https://tbn/tiny.jpg' }],
        inline_images: [{ source: 'https://a.com/p', original: 'https://img/full.jpg' }],
      })
    );

    const results = await createSerpApiProvider(adapters).search('q', 3);

    expect(results[0].images).toEqual(['https://img/full.jpg', 'https://tbn/tiny.jpg']);
    expect(results[0].thumbnail).toBe('https://img/full.jpg');
  });

  // The gstatic `thumbnail` is ~100px and visibly pixelates once a card tile scales it up.
  it('prefers the full-size `original` over the low-resolution `thumbnail`', async () => {
    mockGetSerperKey.mockResolvedValue('serp-key');
    fetchMock.mockResolvedValue(
      jsonRes({
        organic_results: [{ title: 'A', link: 'https://a.com/p', snippet: '' }],
        inline_images: [
          { source: 'https://a.com/p', original: 'https://img/full.jpg', thumbnail: 'https://tbn/small.jpg' },
          // No usable `original`: the low-res thumbnail is better than dropping the picture.
          { source: 'https://a.com/p', original: 'http://insecure/full.jpg', thumbnail: 'https://tbn/only.jpg' },
        ],
      })
    );

    const results = await createSerpApiProvider(adapters).search('q', 3);

    expect(results[0].images).toEqual(['https://img/full.jpg', 'https://tbn/only.jpg']);
  });

  describe('searchImages (the google_images engine)', () => {
    it('maps each picture to its own page and publisher, preferring the full-size original', async () => {
      mockGetSerperKey.mockResolvedValue('serp-key');
      fetchMock.mockResolvedValue(
        jsonRes({
          images_results: [
            {
              title: 'A Watch',
              link: 'https://a.com/post',
              source: 'Alpha',
              original: 'https://cdn.a.com/full.jpg',
              thumbnail: 'https://tbn/small.jpg',
            },
            // No page: it cannot be linked or attributed, which is the point of a card.
            { title: 'Orphan', source: 'Beta', original: 'https://cdn.b.com/x.jpg' },
            // Duplicate file already taken from the first entry.
            { title: 'Dupe', link: 'https://c.com/p', source: 'Gamma', original: 'https://cdn.a.com/full.jpg' },
          ],
        })
      );

      const images = await createSerpApiProvider(adapters).searchImages!('q');

      expect(images).toEqual([
        { url: 'https://cdn.a.com/full.jpg', pageUrl: 'https://a.com/post', title: 'A Watch', source: 'Alpha' },
      ]);
      expect(fetchMock.mock.calls[0][0]).toContain('engine=google_images');
    });

    it('falls back to the page host when the provider names no publisher', async () => {
      mockGetSerperKey.mockResolvedValue('serp-key');
      fetchMock.mockResolvedValue(
        jsonRes({ images_results: [{ link: 'https://shop.example.com/p', original: 'https://cdn/x.jpg' }] })
      );

      const images = await createSerpApiProvider(adapters).searchImages!('q');

      expect(images[0].source).toBe('shop.example.com');
    });

    // Missing pictures degrade the reply to prose; they must never fail the search itself.
    it('resolves to no images when the provider errors, rather than throwing', async () => {
      mockGetSerperKey.mockResolvedValue('serp-key');
      fetchMock.mockRejectedValue(new Error('network down'));

      await expect(createSerpApiProvider(adapters).searchImages!('q')).resolves.toEqual([]);
    });

    it('returns nothing when no key is configured', async () => {
      mockGetSerperKey.mockResolvedValue(undefined);

      await expect(createSerpApiProvider(adapters).searchImages!('q')).resolves.toEqual([]);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  it('drops non-https image URLs rather than emitting an unrenderable thumbnail', async () => {
    mockGetSerperKey.mockResolvedValue('serp-key');
    fetchMock.mockResolvedValue(
      jsonRes({
        organic_results: [
          { title: 'A', link: 'https://a.com', snippet: '', thumbnail: 'http://img/a.jpg' },
          { title: 'B', link: 'https://b.com', snippet: '', thumbnail: 'data:image/png;base64,AAAA' },
        ],
      })
    );

    const results = await createSerpApiProvider(adapters).search('q', 3);

    expect(results.every(r => r.thumbnail === undefined)).toBe(true);
  });
});

describe('SerpAPI geo-targeting', () => {
  const requestUrl = (call = 0) => new URL(String(fetchMock.mock.calls[call][0]));

  beforeEach(() => {
    mockGetSerperKey.mockResolvedValue('serp-key');
  });

  it('targets the US on an ordinary organic and image search', async () => {
    fetchMock.mockResolvedValue(jsonRes({ organic_results: [], images_results: [] }));
    const provider = createSerpApiProvider(adapters);

    await provider.search('q', 3);
    await provider.searchImages!('q');

    for (const call of [0, 1]) {
      expect(requestUrl(call).searchParams.get('location')).toBe('United States');
      expect(requestUrl(call).searchParams.get('gl')).toBe('us');
    }
  });

  it('sends a query that names its own place unchanged and untargeted', async () => {
    fetchMock.mockResolvedValue(jsonRes({ organic_results: [], images_results: [] }));
    const provider = createSerpApiProvider(adapters);
    const query = 'best coffee shops near Shibuya Crossing Tokyo';

    await provider.search(query, 3, { locationInQuery: true });
    await provider.searchImages!(query, undefined, { locationInQuery: true });

    for (const call of [0, 1]) {
      const params = requestUrl(call).searchParams;
      expect(params.get('q')).toBe(query);
      expect(params.has('location')).toBe(false);
      expect(params.has('gl')).toBe(false);
    }
  });

  it('keeps a recency filter alongside an untargeted place query', async () => {
    fetchMock.mockResolvedValue(jsonRes({ organic_results: [] }));

    await serpApiSearch(adapters, 'q', 3, { locationInQuery: true, recencyDays: 7 });

    expect(requestUrl().searchParams.get('tbs')).toBe('qdr:w');
    expect(requestUrl().searchParams.has('gl')).toBe(false);
  });
});

describe('outgoing search request logging', () => {
  const FAKE_KEY = 'fake-serp-key-1234567890';
  let logSpy: ReturnType<typeof vi.spyOn>;
  let warnSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  const loggedRequest = (spy: ReturnType<typeof vi.spyOn>, message: string) =>
    (
      spy.mock.calls.find(([msg]: readonly unknown[]) => String(msg).includes(message))?.[1] as
        { request?: Record<string, string> } | undefined
    )?.request;
  const allLoggedText = () => JSON.stringify([...logSpy.mock.calls, ...warnSpy.mock.calls, ...errorSpy.mock.calls]);

  beforeEach(() => {
    mockGetSerperKey.mockResolvedValue(FAKE_KEY);
    logSpy = vi.spyOn(Logger.globalInstance, 'log').mockImplementation(() => undefined);
    warnSpy = vi.spyOn(Logger.globalInstance, 'warn').mockImplementation(() => undefined);
    errorSpy = vi.spyOn(Logger.globalInstance, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    logSpy.mockRestore();
    warnSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it('logs the SerpAPI query, result count, recency and geo-targeting, never the key', async () => {
    fetchMock.mockResolvedValue(jsonRes({ organic_results: [] }));

    await serpApiSearch(adapters, 'job shop scheduling', 10, { recencyDays: 30 });

    expect(loggedRequest(logSpy, 'WebSearch Tool: SerpAPI response')).toEqual({
      q: 'job shop scheduling',
      num: '10',
      tbs: 'qdr:m',
      location: 'United States',
      gl: 'us',
    });
    expect(allLoggedText()).not.toContain(FAKE_KEY);
  });

  it('logs no geo-targeting for a query that names its own place', async () => {
    fetchMock.mockResolvedValue(jsonRes({ organic_results: [] }));

    await serpApiSearch(adapters, 'coffee in Tokyo', 3, { locationInQuery: true });

    expect(loggedRequest(logSpy, 'WebSearch Tool: SerpAPI response')).toEqual({ q: 'coffee in Tokyo', num: '3' });
  });

  it('logs the request on a failed SerpAPI attempt, never the key', async () => {
    fetchMock.mockResolvedValue(jsonRes({ error: 'Invalid API key' }, false, 401));

    await expect(serpApiSearch(adapters, 'job shop scheduling', 5, { maxAttempts: 1 })).rejects.toThrow();
    fetchMock.mockRejectedValue(new Error('boom'));
    await expect(serpApiSearch(adapters, 'job shop scheduling', 5, { maxAttempts: 1 })).rejects.toThrow('boom');

    for (const message of ['WebSearch Tool: API error details:', 'WebSearch Tool: SerpAPI request failed:']) {
      expect(loggedRequest(errorSpy, message)).toMatchObject({ q: 'job shop scheduling', num: '5' });
    }
    expect(allLoggedText()).not.toContain(FAKE_KEY);
  });

  it('logs the SearXNG query, recency, limit and hit count on success', async () => {
    fetchMock.mockResolvedValue(
      jsonRes({
        results: [
          { url: 'https://a.com', title: 'A', content: 'a' },
          { url: 'https://b.com', title: 'B', content: 'b' },
        ],
      })
    );

    await createSearxngProvider('http://searxng:8080').search('job shop scheduling', 5, { recencyDays: 30 });

    expect(logSpy).toHaveBeenCalledWith('WebSearch Tool: SearXNG response', {
      status: 200,
      request: { q: 'job shop scheduling', time_range: 'month', limit: 5 },
      hits: 2,
    });
  });

  it('logs an empty SearXNG answer at warn with the engines that did not respond', async () => {
    fetchMock.mockResolvedValue(
      jsonRes({
        results: [],
        unresponsive_engines: [
          ['google', 'Suspended: too many requests'],
          ['duckduckgo', 'CAPTCHA'],
        ],
      })
    );

    await expect(createSearxngProvider('http://searxng:8080').search('job shop scheduling', 5)).resolves.toEqual([]);

    expect(warnSpy).toHaveBeenCalledWith('WebSearch Tool: SearXNG answered with no results', {
      status: 200,
      request: { q: 'job shop scheduling', limit: 5 },
      hits: 0,
      rawResults: 0,
      unresponsiveEngines: [
        { engine: 'google', reason: 'Suspended: too many requests' },
        { engine: 'duckduckgo', reason: 'CAPTCHA' },
      ],
    });
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('tolerates a missing or malformed unresponsive_engines field on an empty SearXNG answer', async () => {
    fetchMock.mockResolvedValue(jsonRes({ results: [{ title: 'no url' }], unresponsive_engines: ['bing', [42]] }));

    await createSearxngProvider('http://searxng:8080').search('q', 5);

    expect(logSpy).toHaveBeenCalledWith(
      'WebSearch Tool: SearXNG answered with no results',
      expect.objectContaining({ hits: 0, rawResults: 1, unresponsiveEngines: [] })
    );
  });

  it('keeps a plain zero-hit answer at log level, so warn means an engine did not answer', async () => {
    fetchMock.mockResolvedValue(jsonRes({ results: [] }));

    await createSearxngProvider('http://searxng:8080').search('no hits', 5);

    expect(logSpy).toHaveBeenCalledWith(
      'WebSearch Tool: SearXNG answered with no results',
      expect.objectContaining({ hits: 0, unresponsiveEngines: [] })
    );
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('keeps an unresponsive engine with a non-string reason, and still warns', async () => {
    fetchMock.mockResolvedValue(jsonRes({ results: [], unresponsive_engines: [['google', 42]] }));

    await createSearxngProvider('http://searxng:8080').search('q', 5);

    expect(warnSpy).toHaveBeenCalledWith(
      'WebSearch Tool: SearXNG answered with no results',
      expect.objectContaining({ unresponsiveEngines: [{ engine: 'google', reason: '' }] })
    );
  });

  it('logs the SearXNG request on a non-OK response', async () => {
    fetchMock.mockResolvedValue(jsonRes({}, false, 500));

    await createSearxngProvider('http://searxng:8080').search('job shop scheduling', 5, { recencyDays: 30 });

    expect(loggedRequest(errorSpy, 'WebSearch Tool: SearXNG error')).toEqual({
      q: 'job shop scheduling',
      time_range: 'month',
      limit: 5,
    });
  });

  it('logs a permanent SearXNG client error at error under a hedge', async () => {
    fetchMock.mockResolvedValue(jsonRes({}, false, 403));

    await expect(
      createSearxngProvider('http://searxng:8080').search('job shop scheduling', 5, { throwOnError: true })
    ).rejects.toThrow('SearXNG error: HTTP 403');

    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('SearXNG error'),
      expect.objectContaining({ status: 403 })
    );
  });

  it('keeps a rate-limited SearXNG attempt at warn under a hedge', async () => {
    fetchMock.mockResolvedValue(jsonRes({}, false, 429));

    await expect(
      createSearxngProvider('http://searxng:8080').search('job shop scheduling', 5, { throwOnError: true })
    ).rejects.toThrow('SearXNG error: HTTP 429');

    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('SearXNG error'),
      expect.objectContaining({ status: 429 })
    );
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('logs the SearXNG request when the fetch throws', async () => {
    fetchMock.mockRejectedValue(new Error('boom'));

    await createSearxngProvider('http://searxng:8080').search('job shop scheduling', 5);

    expect(errorSpy).toHaveBeenCalledWith('❌ WebSearch Tool: SearXNG request failed:', {
      request: { q: 'job shop scheduling', limit: 5 },
      error: 'boom',
    });
  });
});

describe('resolveWebSearchProvider precedence', () => {
  it('forces SearXNG when the admin choice is searxng and a URL is set', async () => {
    mockGetProvider.mockResolvedValue('searxng');
    mockGetSearxngUrl.mockResolvedValue('http://searxng:8080');
    mockGetSerperKey.mockResolvedValue(undefined);
    expect((await resolveWebSearchProvider(adapters))?.name).toBe('searxng');
  });

  it('returns null when searxng is forced but no URL is configured', async () => {
    mockGetProvider.mockResolvedValue('searxng');
    mockGetSearxngUrl.mockResolvedValue(null);
    mockGetSerperKey.mockResolvedValue('serp-key'); // present but must be ignored
    expect(await resolveWebSearchProvider(adapters)).toBeNull();
  });

  it('forces SerpAPI when the admin choice is serpapi and a key is set', async () => {
    mockGetProvider.mockResolvedValue('serpapi');
    mockGetSerperKey.mockResolvedValue('serp-key');
    mockGetSearxngUrl.mockResolvedValue('http://searxng:8080'); // present but must be ignored
    expect((await resolveWebSearchProvider(adapters))?.name).toBe('serpapi');
  });

  it('returns null when serpapi is forced but no key is configured', async () => {
    mockGetProvider.mockResolvedValue('serpapi');
    mockGetSerperKey.mockResolvedValue(undefined);
    mockGetSearxngUrl.mockResolvedValue('http://searxng:8080');
    expect(await resolveWebSearchProvider(adapters)).toBeNull();
  });

  it('auto: keeps SerpAPI as the lead when a SearXNG URL is configured too', async () => {
    mockGetProvider.mockResolvedValue(null); // unset -> auto
    mockGetSearxngUrl.mockResolvedValue('http://searxng:8080');
    mockGetSerperKey.mockResolvedValue('serp-key');
    expect((await resolveWebSearchProvider(adapters))?.name).toBe('serpapi');
  });

  it('auto: falls back to SearXNG when only a URL is configured', async () => {
    mockGetProvider.mockResolvedValue('auto');
    mockGetSearxngUrl.mockResolvedValue('http://searxng:8080');
    mockGetSerperKey.mockResolvedValue(undefined);
    expect((await resolveWebSearchProvider(adapters))?.name).toBe('searxng');
  });

  it('auto: uses SerpAPI when only a Serper key is set', async () => {
    mockGetProvider.mockResolvedValue('auto');
    mockGetSearxngUrl.mockResolvedValue(null);
    mockGetSerperKey.mockResolvedValue('serp-key');
    expect((await resolveWebSearchProvider(adapters))?.name).toBe('serpapi');
  });

  it('auto: returns null when neither is configured', async () => {
    mockGetProvider.mockResolvedValue(null);
    mockGetSearxngUrl.mockResolvedValue(null);
    mockGetSerperKey.mockResolvedValue(undefined);
    expect(await resolveWebSearchProvider(adapters)).toBeNull();
  });
});

describe('searchPlaces', () => {
  const mapsPlace = (overrides: Record<string, unknown> = {}) => ({
    title: 'Barr',
    place_id: 'ChIJbarr',
    gps_coordinates: { latitude: 55.68, longitude: 12.59 },
    rating: 4.6,
    reviews: 1234,
    type: 'Restaurant',
    address: 'Strandgade 93, Copenhagen',
    thumbnail: 'https://lh5.googleusercontent.com/barr.jpg',
    ...overrides,
  });

  it('queries the google_maps engine and keeps the provider coordinates and details', async () => {
    mockGetSerperKey.mockResolvedValue('serp-key');
    fetchMock.mockResolvedValue(jsonRes({ local_results: [mapsPlace()] }));

    const places = await createSerpApiProvider(adapters).searchPlaces!('dinner near citizenM');

    const url = new URL(fetchMock.mock.calls[0][0] as string);
    expect(url.searchParams.get('engine')).toBe('google_maps');
    expect(url.searchParams.get('q')).toBe('dinner near citizenM');
    expect(places).toEqual([
      {
        id: 'ChIJbarr',
        name: 'Barr',
        lat: 55.68,
        lng: 12.59,
        rating: 4.6,
        reviews: 1234,
        category: 'Restaurant',
        address: 'Strandgade 93, Copenhagen',
        thumbnail: 'https://lh5.googleusercontent.com/barr.jpg',
      },
    ]);
  });

  it('reads the single-match place_results a specific place name comes back as', async () => {
    mockGetSerperKey.mockResolvedValue('serp-key');
    fetchMock.mockResolvedValue(jsonRes({ place_results: mapsPlace({ title: 'citizenM', place_id: 'ChIJcm' }) }));

    const places = await createSerpApiProvider(adapters).searchPlaces!('citizenM Copenhagen', 1);

    expect(places.map(p => p.id)).toEqual(['ChIJcm']);
  });

  it('drops entries with missing or out-of-range coordinates and caps at the limit', async () => {
    mockGetSerperKey.mockResolvedValue('serp-key');
    fetchMock.mockResolvedValue(
      jsonRes({
        local_results: [
          mapsPlace({ place_id: 'no-gps', gps_coordinates: undefined }),
          mapsPlace({ place_id: 'bad-lat', gps_coordinates: { latitude: 200, longitude: 1 } }),
          mapsPlace({ place_id: 'a' }),
          mapsPlace({ place_id: 'a' }),
          mapsPlace({ place_id: 'b' }),
          mapsPlace({ place_id: 'c' }),
        ],
      })
    );

    const places = await createSerpApiProvider(adapters).searchPlaces!('q', 2);

    expect(places.map(p => p.id)).toEqual(['a', 'b']);
  });

  it('resolves to [] on a failed request rather than failing the search', async () => {
    mockGetSerperKey.mockResolvedValue('serp-key');
    fetchMock.mockResolvedValue(jsonRes({}, false, 503));
    expect(await createSerpApiProvider(adapters).searchPlaces!('q')).toEqual([]);

    fetchMock.mockRejectedValue(new Error('network'));
    expect(await createSerpApiProvider(adapters).searchPlaces!('q')).toEqual([]);
  });

  it('parses SearXNG map-category results, keyed by their OpenStreetMap id', async () => {
    fetchMock.mockResolvedValue(
      jsonRes({
        results: [
          {
            title: 'Tivoli Gardens',
            url: 'https://openstreetmap.org/way/1',
            latitude: '55.6736',
            longitude: 12.5681,
            osm: { type: 'way', id: 1 },
            address: { road: 'Vesterbrogade 3', locality: 'Copenhagen' },
          },
          { title: 'No coordinates', url: 'https://example.com' },
        ],
      })
    );

    const places = await createSearxngProvider('http://searx.local/').searchPlaces!('tivoli');

    const url = new URL(fetchMock.mock.calls[0][0] as string);
    expect(url.searchParams.get('categories')).toBe('map');
    expect(places).toEqual([
      { id: 'way/1', name: 'Tivoli Gardens', lat: 55.6736, lng: 12.5681, address: 'Vesterbrogade 3, Copenhagen' },
    ]);
  });

  it('logs the response status and resolves to [] on a non-OK SearXNG response', async () => {
    const errorSpy = vi.spyOn(Logger.globalInstance, 'error').mockImplementation(() => undefined);
    fetchMock.mockResolvedValue(jsonRes({}, false, 503));

    const places = await createSearxngProvider('http://searx.local/').searchPlaces!('tivoli');

    expect(places).toEqual([]);
    expect(errorSpy).toHaveBeenCalledWith(
      'WebSearch Tool: SearXNG place search error',
      expect.objectContaining({ status: 503 })
    );
    errorSpy.mockRestore();
  });
});

/** A fetch that never resolves on its own - it only rejects once its own AbortSignal fires. */
function neverSettlingFetch(): (url: string, init?: RequestInit) => Promise<Response> {
  return (_url, init) =>
    new Promise((_, reject) => {
      init?.signal?.addEventListener('abort', () => {
        const abortError = new Error('The operation was aborted');
        abortError.name = 'AbortError';
        reject(abortError);
      });
    });
}

describe('serpApiSearch retry behavior', () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers();
    errorSpy = vi.spyOn(Logger.globalInstance, 'error').mockImplementation(() => undefined);
    warnSpy = vi.spyOn(Logger.globalInstance, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    errorSpy.mockRestore();
    warnSpy.mockRestore();
  });

  it('retries once on a timeout and throws the explicit timeout error after 2 attempts', async () => {
    mockGetSerperKey.mockResolvedValue('serp-key');
    fetchMock.mockImplementation(neverSettlingFetch());

    const pending = expect(serpApiSearch(adapters, 'q')).rejects.toThrow(
      'Web search timed out: SerpAPI did not respond within 10s (tried 2 times)'
    );

    await vi.advanceTimersByTimeAsync(10_000); // first attempt aborts
    await vi.advanceTimersByTimeAsync(500); // fixed retry delay
    await vi.advanceTimersByTimeAsync(10_000); // second attempt aborts

    await pending;
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('returns results when the first attempt times out and the second succeeds, without an error log', async () => {
    mockGetSerperKey.mockResolvedValue('serp-key');
    let calls = 0;
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      calls += 1;
      if (calls === 1) return neverSettlingFetch()(url, init);
      return Promise.resolve(jsonRes({ organic_results: [{ title: 'T', link: 'https://x.com', snippet: 's' }] }));
    });

    const pending = expect(serpApiSearch(adapters, 'q')).resolves.toEqual({
      organic_results: [{ title: 'T', link: 'https://x.com', snippet: 's' }],
    });

    await vi.advanceTimersByTimeAsync(10_000); // first attempt aborts
    await vi.advanceTimersByTimeAsync(500); // fixed retry delay, then second attempt resolves

    await pending;
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // A recovered attempt must not raise an error-level log: those page the production alert channel.
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('SerpAPI request failed'),
      expect.objectContaining({ timedOut: true })
    );
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('retries a 500 and succeeds on the second attempt', async () => {
    mockGetSerperKey.mockResolvedValue('serp-key');
    fetchMock.mockResolvedValueOnce(jsonRes({}, false, 500)).mockResolvedValueOnce(jsonRes({ organic_results: [] }));

    const pending = expect(serpApiSearch(adapters, 'q')).resolves.toEqual({ organic_results: [] });

    await vi.advanceTimersByTimeAsync(500); // fixed retry delay

    await pending;
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('retries a 429 and succeeds on the second attempt', async () => {
    mockGetSerperKey.mockResolvedValue('serp-key');
    fetchMock.mockResolvedValueOnce(jsonRes({}, false, 429)).mockResolvedValueOnce(jsonRes({ organic_results: [] }));

    const pending = expect(serpApiSearch(adapters, 'q')).resolves.toEqual({ organic_results: [] });

    await vi.advanceTimersByTimeAsync(500); // fixed retry delay

    await pending;
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // A retryable attempt a retry recovers must not raise an error-level log.
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('API error details'),
      expect.objectContaining({ status: 429 })
    );
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('retries a network-level TypeError (DNS/connection reset/TLS) and succeeds on the second attempt', async () => {
    mockGetSerperKey.mockResolvedValue('serp-key');
    let calls = 0;
    fetchMock.mockImplementation(() => {
      calls += 1;
      if (calls === 1) return Promise.reject(new TypeError('fetch failed'));
      return Promise.resolve(jsonRes({ organic_results: [] }));
    });

    const pending = expect(serpApiSearch(adapters, 'q')).resolves.toEqual({ organic_results: [] });

    await vi.advanceTimersByTimeAsync(500); // fixed retry delay

    await pending;
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // A network-level failure is transient, so a retry that recovers it must not raise error.
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('SerpAPI request failed'),
      expect.objectContaining({ timedOut: false })
    );
    expect(errorSpy).not.toHaveBeenCalled();
  });

  // Regression: the final error used to read ONLY the last attempt's outcome, so a first
  // attempt that got a concrete HTTP 503 followed by a second attempt that timed out produced
  // "SerpAPI did not respond within 10s" - false, since the first attempt proves SerpAPI DID
  // respond. The message now distinguishes "the last attempt timed out" from "nothing ever
  // responded" and names the earlier attempt's actual failure.
  it('reports the earlier response, not a blanket "did not respond", when only the last attempt times out', async () => {
    mockGetSerperKey.mockResolvedValue('serp-key');
    let calls = 0;
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      calls += 1;
      if (calls === 1) return Promise.resolve(jsonRes({}, false, 503));
      return neverSettlingFetch()(url, init);
    });

    const pending = expect(serpApiSearch(adapters, 'q')).rejects.toThrow(
      "Web search timed out: SerpAPI's last attempt did not respond within 10s (earlier attempt: HTTP 503)"
    );

    await vi.advanceTimersByTimeAsync(500); // fixed retry delay before the second attempt
    await vi.advanceTimersByTimeAsync(10_000); // second attempt aborts

    await pending;
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not retry a 401 and fails after a single attempt', async () => {
    mockGetSerperKey.mockResolvedValue('serp-key');
    fetchMock.mockResolvedValue(jsonRes({}, false, 401));

    await expect(serpApiSearch(adapters, 'q')).rejects.toThrow('SERP API error');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

// An inline chat turn runs in the 60s server Lambda and has already spent time on retrieval and
// the first model call before the tool starts. A search that can only fail near 60s is killed with
// the Lambda instead of erroring back to the model (#3356).
describe('web_search time budget', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('leaves at least half the server Lambda budget for the rest of the turn', () => {
    expect(WEB_SEARCH_WORST_CASE_MS).toBeLessThanOrEqual(30_500);
  });

  it('aborts a hung image search at 10s and resolves to no images', async () => {
    mockGetSerperKey.mockResolvedValue('serp-key');
    fetchMock.mockImplementation(neverSettlingFetch());

    const pending = createSerpApiProvider(adapters).searchImages!('q');
    await vi.advanceTimersByTimeAsync(10_000);

    await expect(pending).resolves.toEqual([]);
  });

  it('aborts a hung place search at 10s and resolves to no places', async () => {
    mockGetSerperKey.mockResolvedValue('serp-key');
    fetchMock.mockImplementation(neverSettlingFetch());

    const pending = createSerpApiProvider(adapters).searchPlaces!('q');
    await vi.advanceTimersByTimeAsync(10_000);

    await expect(pending).resolves.toEqual([]);
  });

  it('aborts a hung SearXNG search at 10s and resolves to no results', async () => {
    fetchMock.mockImplementation(neverSettlingFetch());

    const pending = createSearxngProvider('http://searxng:8080').search('q', 3);
    await vi.advanceTimersByTimeAsync(10_000);

    await expect(pending).resolves.toEqual([]);
  });

  it('throws an explicit timeout from a hung SearXNG search when asked to, so failover can fire', async () => {
    fetchMock.mockImplementation(neverSettlingFetch());

    const pending = expect(
      createSearxngProvider('http://searxng:8080').search('q', 3, { throwOnError: true })
    ).rejects.toThrow('Web search timed out: SearXNG did not respond within 10s');
    await vi.advanceTimersByTimeAsync(10_000);

    await pending;
  });

  it('throws on a SearXNG HTTP error only when asked to', async () => {
    fetchMock.mockResolvedValue(jsonRes({}, false, 502));
    const provider = createSearxngProvider('http://searxng:8080');

    await expect(provider.search('q', 3)).resolves.toEqual([]);
    await expect(provider.search('q', 3, { throwOnError: true })).rejects.toThrow('SearXNG error: HTTP 502');
  });

  // The failover path (SearXNG timeout, then SerpAPI) must fit the same budget as SerpAPI alone.
  it('bounds the SerpAPI fallback to a single attempt with no retry delay', async () => {
    mockGetSerperKey.mockResolvedValue('serp-key');
    fetchMock.mockImplementation(neverSettlingFetch());

    const pending = expect(serpApiSearch(adapters, 'q', 3, { maxAttempts: 1 })).rejects.toThrow('tried 1 times');
    await vi.advanceTimersByTimeAsync(10_000);

    await pending;
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('fails a hung organic SerpAPI search by 20.5s, still inside the Lambda', async () => {
    mockGetSerperKey.mockResolvedValue('serp-key');
    fetchMock.mockImplementation(neverSettlingFetch());

    const pending = expect(serpApiSearch(adapters, 'q')).rejects.toThrow('Web search timed out');
    await vi.advanceTimersByTimeAsync(20_500);

    await pending;
  });
});

describe('resolveWebSearchProviders lead and backup', () => {
  it.each([
    ['auto' as const, ['serpapi', 'searxng']],
    ['serpapi' as const, ['serpapi', 'searxng']],
    ['searxng' as const, ['searxng', 'serpapi']],
  ])('under %s with both configured, leads with the choice and backs it up with the other', async (choice, order) => {
    mockGetProvider.mockResolvedValue(choice);
    mockGetSearxngUrl.mockResolvedValue('http://searxng:8080');
    mockGetSerperKey.mockResolvedValue('serp-key');

    const [lead, backup] = await resolveWebSearchProviders(adapters);

    expect([lead?.name, backup?.name]).toEqual(order);
  });

  it.each([
    ['auto: SearXNG only', undefined, ['searxng', null]],
    ['auto: Serper key only', 'serp-key', ['serpapi', null]],
  ])('%s leads with the configured provider and has no backup', async (_label, serperKey, order) => {
    mockGetProvider.mockResolvedValue('auto');
    mockGetSearxngUrl.mockResolvedValue(serperKey ? null : 'http://searxng:8080');
    mockGetSerperKey.mockResolvedValue(serperKey);

    const [lead, backup] = await resolveWebSearchProviders(adapters);

    expect([lead?.name, backup?.name ?? null]).toEqual(order);
  });

  it('has no backup when only the lead is configured', async () => {
    mockGetProvider.mockResolvedValue('serpapi');
    mockGetSearxngUrl.mockResolvedValue(null);
    mockGetSerperKey.mockResolvedValue('serp-key');

    const [lead, backup] = await resolveWebSearchProviders(adapters);

    expect([lead?.name, backup]).toEqual(['serpapi', null]);
  });

  it('does not substitute the other provider when the explicit choice is unconfigured', async () => {
    mockGetProvider.mockResolvedValue('searxng');
    mockGetSearxngUrl.mockResolvedValue(null);
    mockGetSerperKey.mockResolvedValue('serp-key');

    await expect(resolveWebSearchProviders(adapters)).resolves.toEqual([null, null]);
  });
});

describe('supplementary SerpAPI lookup failure logging', () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    mockGetSerperKey.mockResolvedValue('serp-key');
    errorSpy = vi.spyOn(Logger.globalInstance, 'error').mockImplementation(() => undefined);
    warnSpy = vi.spyOn(Logger.globalInstance, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    errorSpy.mockRestore();
    warnSpy.mockRestore();
  });

  it('warns, not errors, when our own timeout aborts the image search', async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation(neverSettlingFetch());

    const pending = createSerpApiProvider(adapters).searchImages!('q');
    await vi.advanceTimersByTimeAsync(10_000);

    await expect(pending).resolves.toEqual([]);
    expect(warnSpy).toHaveBeenCalledWith(
      'WebSearch Tool: SerpAPI image search request failed:',
      expect.objectContaining({ timedOut: true })
    );
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('warns on a transient image search status (429/5xx)', async () => {
    fetchMock.mockResolvedValue(jsonRes({}, false, 503));

    await expect(createSerpApiProvider(adapters).searchImages!('q')).resolves.toEqual([]);
    expect(warnSpy).toHaveBeenCalledWith('WebSearch Tool: SerpAPI image search failed', { status: 503 });
    expect(errorSpy).not.toHaveBeenCalled();
  });

  // No retry or later request fixes a revoked key, so it keeps paging.
  it('keeps a non-transient image search status at error', async () => {
    fetchMock.mockResolvedValue(jsonRes({}, false, 401));

    await expect(createSerpApiProvider(adapters).searchImages!('q')).resolves.toEqual([]);
    expect(errorSpy).toHaveBeenCalledWith('WebSearch Tool: SerpAPI image search failed', { status: 401 });
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('degrades a null body to no images or places without logging a failure', async () => {
    fetchMock.mockResolvedValue(jsonRes(null));

    await expect(createSerpApiProvider(adapters).searchImages!('q')).resolves.toEqual([]);
    await expect(createSerpApiProvider(adapters).searchPlaces!('tivoli')).resolves.toEqual([]);
    expect(warnSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('warns on a network failure of the place search but keeps an unexpected error at error', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));
    await expect(createSerpApiProvider(adapters).searchPlaces!('tivoli')).resolves.toEqual([]);
    expect(warnSpy).toHaveBeenCalledWith(
      'WebSearch Tool: SerpAPI place search request failed:',
      expect.objectContaining({ timedOut: false, error: 'fetch failed' })
    );
    expect(errorSpy).not.toHaveBeenCalled();

    fetchMock.mockRejectedValueOnce(new Error('unexpected'));
    await expect(createSerpApiProvider(adapters).searchPlaces!('tivoli')).resolves.toEqual([]);
    expect(errorSpy).toHaveBeenCalledWith(
      'WebSearch Tool: SerpAPI place search request failed:',
      expect.objectContaining({ error: 'unexpected' })
    );
  });
});

describe('search page offset', () => {
  const requestUrl = (call = 0) => new URL(String(fetchMock.mock.calls[call][0]));

  beforeEach(() => {
    mockGetSerperKey.mockResolvedValue('serp-key');
  });

  it('maps the offset to SerpAPI start', async () => {
    fetchMock.mockResolvedValue(jsonRes({ organic_results: [] }));

    await serpApiSearch(adapters, 'q', 10, { pageOffset: 20 });

    expect(requestUrl().searchParams.get('start')).toBe('20');
  });

  it('sends the same SerpAPI request without an offset as before', async () => {
    fetchMock.mockResolvedValue(jsonRes({ organic_results: [] }));

    await serpApiSearch(adapters, 'q', 30);
    await serpApiSearch(adapters, 'q', 30, { pageOffset: 0 });

    expect(requestUrl(0).searchParams.has('start')).toBe(false);
    expect(requestUrl(1).toString()).toBe(requestUrl(0).toString());
  });

  it('sends the SearXNG page number as given and omits it on page one', async () => {
    fetchMock.mockResolvedValue(jsonRes({ results: [] }));
    const provider = createSearxngProvider('http://searxng:8080');

    await provider.search('cats', 10);
    await provider.search('cats', 10, { pageIndex: 1 });
    await provider.search('cats', 10, { pageIndex: 2, pageOffset: 25 });

    expect(requestUrl(0).searchParams.has('pageno')).toBe(false);
    expect(requestUrl(1).searchParams.has('pageno')).toBe(false);
    expect(requestUrl(2).searchParams.get('pageno')).toBe('2');
  });

  it('does not truncate a later SearXNG page to ten results', async () => {
    const results = Array.from({ length: 25 }, (_, i) => ({
      url: `https://example.com/${i}`,
      title: 't',
      content: 's',
    }));
    fetchMock.mockResolvedValue(jsonRes({ results }));
    const provider = createSearxngProvider('http://searxng:8080');

    const page = await provider.search('cats', 25, { pageIndex: 2 });

    expect(page).toHaveLength(25);
  });

  it('does not derive a SearXNG page number from the offset', async () => {
    fetchMock.mockResolvedValue(jsonRes({ results: [] }));
    const provider = createSearxngProvider('http://searxng:8080');

    await provider.search('cats', 10, { pageOffset: 20 });

    expect(requestUrl(0).searchParams.has('pageno')).toBe(false);
  });
});
