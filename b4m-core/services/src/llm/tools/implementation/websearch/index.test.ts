import { ExpectedToolError } from '@bike4mind/common';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { verifyImageUrlSignature } from '@bike4mind/common';
import { Logger } from '@bike4mind/observability';
import type { ToolContext } from '../../base/types';
import {
  safeHostname,
  serpApiSearch,
  performWebSearch,
  webSearchTool,
  createWebSearchBudget,
  MAX_WEB_SEARCHES_PER_TURN,
  WEB_SEARCH_NOT_CONFIGURED_MSG,
  WEB_SEARCH_UNAVAILABLE_MSG,
  WEB_SEARCH_NO_RESULTS_MSG,
  validateWebSearchResult,
  shouldIncludeImages,
  formatImageResults,
  searchCacheClear,
  searchWithHedge,
  searchResearchPages,
} from './index';
import type { WebSearchProvider } from './providers';
import type { ICompletionOptionTools } from '@bike4mind/llm-adapters';

const TEST_SECRET = 'websearch-index-test-secret';

vi.mock('../../../../apiKeyService', () => ({
  getSerperKey: vi.fn(),
  getSearxngUrl: vi.fn(),
  getWebSearchProviderSetting: vi.fn(),
}));

import { getSerperKey, getSearxngUrl, getWebSearchProviderSetting } from '../../../../apiKeyService';

const mockGetSerperKey = vi.mocked(getSerperKey);
const mockGetSearxngUrl = vi.mocked(getSearxngUrl);
const mockGetProvider = vi.mocked(getWebSearchProviderSetting);
const mockAdapters = {} as Parameters<typeof serpApiSearch>[0];

afterEach(() => searchCacheClear());

describe('serpApiSearch — missing key', () => {
  it('returns an object with empty organic_results when no API key is configured', async () => {
    mockGetSerperKey.mockResolvedValue(undefined);

    const result = await serpApiSearch(mockAdapters, 'test query');

    expect(result).toEqual({ organic_results: [] });
  });
});

describe('performWebSearch - no provider configured', () => {
  it('returns a clear not-configured message and empty citables when no provider resolves', async () => {
    mockGetSerperKey.mockResolvedValue(undefined);
    mockGetSearxngUrl.mockResolvedValue(null);
    mockGetProvider.mockResolvedValue(null);

    const result = await performWebSearch(mockAdapters, { query: 'test query' });

    expect(result.formattedResults).toBe(WEB_SEARCH_NOT_CONFIGURED_MSG);
    expect(result.citables).toEqual([]);
  });
});

describe('safeHostname', () => {
  it('extracts the hostname from a valid absolute URL', () => {
    expect(safeHostname('https://example.com/path?q=1')).toBe('example.com');
  });

  it('returns the raw input when the URL is invalid (e.g. SerpAPI redirect path)', () => {
    const relative = '/goto?url=https%3A%2F%2Fexample.com%2F';
    expect(safeHostname(relative)).toBe(relative);
  });
});

describe('webSearchTool - search budget', () => {
  const buildTool = () => {
    const context = {
      db: {},
      logger: { log: vi.fn() },
      statusUpdate: vi.fn(),
      onStart: vi.fn(),
    } as unknown as ToolContext;
    return webSearchTool.implementation(context, {}) as ICompletionOptionTools;
  };
  const capped = (tool: ICompletionOptionTools, budget = createWebSearchBudget(MAX_WEB_SEARCHES_PER_TURN)) =>
    budget.apply([tool])[0].toolFn;

  beforeEach(() => {
    mockGetProvider.mockReset().mockResolvedValue('searxng');
    mockGetSearxngUrl.mockReset().mockResolvedValue('http://searxng.local');
    mockGetSerperKey.mockReset().mockResolvedValue(undefined);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        json: async () => ({ results: [{ url: 'https://example.com', title: 'Example', content: 'snippet' }] }),
      }))
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('runs up to the budget, then tells the model to answer without searching', async () => {
    const toolFn = capped(buildTool());

    const results = await Promise.all(
      Array.from({ length: MAX_WEB_SEARCHES_PER_TURN + 2 }, (_, i) => toolFn({ query: `q${i}` }))
    );

    expect(fetch).toHaveBeenCalledTimes(MAX_WEB_SEARCHES_PER_TURN);
    expect(results.slice(0, MAX_WEB_SEARCHES_PER_TURN).every(r => String(r).includes('example.com'))).toBe(true);
    expect(results.slice(MAX_WEB_SEARCHES_PER_TURN).every(r => String(r).startsWith('Search limit reached'))).toBe(
      true
    );
  });

  it('leaves the unwrapped tool uncapped, as subagents and agent runs use it', async () => {
    const tool = buildTool();
    const toolFn = capped(tool);
    for (let i = 0; i < MAX_WEB_SEARCHES_PER_TURN; i++) await toolFn({ query: `q${i}` });

    for (let i = 0; i < MAX_WEB_SEARCHES_PER_TURN + 3; i++) {
      await expect(tool.toolFn({ query: `sub${i}` })).resolves.toContain('example.com');
    }
  });

  it('restores the full budget on reset, so a retried conversation can search again', async () => {
    const budget = createWebSearchBudget(MAX_WEB_SEARCHES_PER_TURN);
    const toolFn = capped(buildTool(), budget);
    for (let i = 0; i < MAX_WEB_SEARCHES_PER_TURN; i++) await toolFn({ query: `q${i}` });
    await expect(toolFn({ query: 'over' })).resolves.toMatch(/^Search limit reached/);

    budget.reset();

    await expect(toolFn({ query: 'retry' })).resolves.toContain('example.com');
  });

  it('leaves other tools untouched', () => {
    const other = { ...buildTool(), toolSchema: { ...buildTool().toolSchema, name: 'web_fetch' } };
    expect(createWebSearchBudget(1).apply([other])[0]).toBe(other);
  });

  it('resolves the provider once per tool build rather than once per search', async () => {
    const toolFn = buildTool().toolFn;

    await toolFn({ query: 'a' });
    await toolFn({ query: 'b' });
    await toolFn({ query: 'c' });

    expect(mockGetProvider).toHaveBeenCalledTimes(1);
  });

  it('re-resolves the provider after a failed resolution instead of caching the rejection', async () => {
    mockGetProvider.mockRejectedValueOnce(new Error('db down'));
    const toolFn = buildTool().toolFn;

    await expect(toolFn({ query: 'a' })).rejects.toThrow('db down');
    await expect(toolFn({ query: 'b' })).resolves.toContain('example.com');
  });
});

describe('shouldIncludeImages', () => {
  // Mirrors what the real providers set (providers.ts): `images` alongside `thumbnail` as
  // `images[0]`, never one without the other.
  const hit = (...urls: string[]) => ({
    title: 't',
    url: 'https://x.com',
    snippet: 's',
    thumbnail: urls[0],
    images: urls.length ? urls : undefined,
  });

  it('is false when the model did not ask, however many thumbnails came back', () => {
    expect(shouldIncludeImages([hit('https://i/1.jpg'), hit('https://i/2.jpg')], undefined)).toBe(false);
    expect(shouldIncludeImages([hit('https://i/1.jpg'), hit('https://i/2.jpg')], false)).toBe(false);
  });

  it('is false when the model asked but only one hit carries a picture', () => {
    expect(shouldIncludeImages([hit('https://i/1.jpg'), hit()], true)).toBe(false);
  });

  it('is true once the model asked and a real cluster of pictures came back', () => {
    expect(shouldIncludeImages([hit('https://i/1.jpg'), hit('https://i/2.jpg'), hit()], true)).toBe(true);
  });

  // A provider (e.g. SearXNG) that has no dedicated image-search pool can still carry several
  // images on a single organic hit - counting hits-that-have-at-least-one-image would undercount
  // that as one picture and drop a real card-worthy cluster.
  it('sums every image on a single hit, not just whether the hit has any', () => {
    expect(shouldIncludeImages([hit('https://i/1.jpg', 'https://i/2.jpg'), hit()], true)).toBe(true);
    expect(shouldIncludeImages([hit('https://i/1.jpg'), hit()], true)).toBe(false);
  });

  // A plain web search frequently carries NO usable images, so the dedicated image search is where
  // nearly every picture comes from - ignoring it here would gate the cards off on exactly the
  // visual queries the feature exists for.
  it('counts the dedicated image search, so pictures still show when no hit carries a thumbnail', () => {
    const image = (url: string) => ({ url, pageUrl: 'https://p.com/a', title: 't', source: 'p.com' });

    expect(shouldIncludeImages([hit(), hit()], true, [image('https://i/1.jpg')])).toBe(false);
    expect(shouldIncludeImages([hit(), hit()], true, [image('https://i/1.jpg'), image('https://i/2.jpg')])).toBe(true);
    expect(shouldIncludeImages([hit(), hit()], false, [image('https://i/1.jpg'), image('https://i/2.jpg')])).toBe(
      false
    );
  });
});

describe('formatImageResults', () => {
  it('gives each picture its own page and publisher, so a card can attribute it correctly', () => {
    const output = formatImageResults(
      [{ url: 'https://cdn.a.com/x.jpg', pageUrl: 'https://a.com/post', title: 'A Watch', source: 'Alpha' }],
      TEST_SECRET
    );

    expect(output).toContain('image: https://cdn.a.com/x.jpg');
    expect(output).toContain('source: Alpha');
    expect(output).toContain('page: https://a.com/post');
  });

  // A substring check against the unsigned prefix would still pass if `signImageUrl` were dropped
  // from this function entirely - the real proxy would then reject every image at runtime. Assert
  // the URL actually verifies, and against the RIGHT secret specifically.
  it('signs the image URL with the secret it was given, not left unsigned or signed with anything else', () => {
    const output = formatImageResults(
      [{ url: 'https://cdn.a.com/x.jpg', pageUrl: 'https://a.com/post', title: 'A Watch', source: 'Alpha' }],
      TEST_SECRET
    );
    const signedUrl = /image: (\S+)/.exec(output)?.[1];

    expect(signedUrl).toBeDefined();
    expect(signedUrl).not.toBe('https://cdn.a.com/x.jpg');
    expect(verifyImageUrlSignature(signedUrl!, TEST_SECRET)).toBe(true);
    expect(verifyImageUrlSignature(signedUrl!, 'a-different-secret')).toBe(false);
  });
});

describe('performWebSearch - image handling', () => {
  const serpResponse = (organic: unknown[]) =>
    ({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => ({ organic_results: organic }),
      text: async () => '',
    }) as unknown as Response;

  const twoImageHits = [
    { title: 'A', link: 'https://a.com', snippet: 'about a', thumbnail: 'https://img/a.jpg' },
    { title: 'B', link: 'https://b.com', snippet: 'about b', thumbnail: 'https://img/b.jpg' },
  ];

  const useSerpApi = () => {
    mockGetSerperKey.mockResolvedValue('serp-key');
    mockGetSearxngUrl.mockResolvedValue(null);
    mockGetProvider.mockResolvedValue('serpapi');
  };

  it('leaves the model-facing output untouched when include_images is unset', async () => {
    useSerpApi();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(serpResponse(twoImageHits)));

    const result = await performWebSearch(mockAdapters, { query: 'q' });

    expect(result.formattedResults).not.toContain('Images:');
    expect(result.formattedResults).not.toContain('https://img/a.jpg');
    expect(result.formattedResults).not.toContain('b4m_cards');
    vi.unstubAllGlobals();
  });

  it('attaches thumbnails to the citables when images were actually requested and found', async () => {
    useSerpApi();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(serpResponse(twoImageHits)));

    const result = await performWebSearch(mockAdapters, { query: 'q', include_images: true }, TEST_SECRET);

    expect(result.citables[0].metadata).toMatchObject({ thumbnail: 'https://img/a.jpg' });
    vi.unstubAllGlobals();
  });

  // Keeps the "byte-identical text output when include_images is unset" contract honest for the
  // stored citable too, not just the formatted text: a citable carrying thumbnail/images data the
  // model never asked for and the reply never showed would be a silent behavior change.
  it('never attaches thumbnails to the citables when include_images is unset', async () => {
    useSerpApi();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(serpResponse(twoImageHits)));

    const result = await performWebSearch(mockAdapters, { query: 'q' });

    expect(result.citables[0].metadata).not.toHaveProperty('thumbnail');
    expect(result.citables[0].metadata).not.toHaveProperty('images');
    vi.unstubAllGlobals();
  });

  it('adds image lines and the card instructions when include_images is set', async () => {
    useSerpApi();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(serpResponse(twoImageHits)));

    const result = await performWebSearch(mockAdapters, { query: 'q', include_images: true }, TEST_SECRET);

    expect(result.formattedResults).toContain('Images: https://img/a.jpg');
    expect(result.formattedResults).toContain('b4m_cards');
    vi.unstubAllGlobals();
  });

  // Deleting the `imageUrlSigningSecret` threading anywhere in this chain (the tool's toolFn, the
  // config passed to `generateTools`, or the signing call itself) would leave the substring checks
  // above green while every card tile fails verification at the real proxy - this is the assertion
  // that actually exercises the thing the proxy checks.
  it('signs every URL on the Images: line with the secret it was given', async () => {
    useSerpApi();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(serpResponse(twoImageHits)));

    const result = await performWebSearch(mockAdapters, { query: 'q', include_images: true }, TEST_SECRET);

    // One "Images:" line per organic result (twoImageHits carries one thumbnail each).
    const imageLines = result.formattedResults.split('\n').filter(line => line.startsWith('Images: '));
    expect(imageLines).toHaveLength(2);
    const signedUrls = imageLines.map(line => line.replace('Images: ', ''));
    for (const url of signedUrls) {
      expect(verifyImageUrlSignature(url, TEST_SECRET)).toBe(true);
      expect(verifyImageUrlSignature(url, 'a-different-secret')).toBe(false);
    }
    vi.unstubAllGlobals();
  });

  // A visual query with a real image cluster but zero organic hits - the dedicated image search
  // runs independently of the organic search, so this combination is real, not hypothetical.
  // formattedOutput used to be gated as a whole on the organic-hits string being non-empty, which
  // threw away a genuine image cluster (and the cards prompt telling the model how to use it) any
  // time organic search came back empty.
  it('still surfaces images and the cards prompt when organic search returns zero results', async () => {
    useSerpApi();
    const imagesResponse = {
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => ({
        images_results: [
          { original: 'https://img/only.jpg', link: 'https://only.com/post', title: 'Only', source: 'only.com' },
          { original: 'https://img/other.jpg', link: 'https://other.com/post', title: 'Other', source: 'other.com' },
        ],
      }),
      text: async () => '',
    } as unknown as Response;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => (url.includes('engine=google_images') ? imagesResponse : serpResponse([])))
    );

    const result = await performWebSearch(mockAdapters, { query: 'q', include_images: true }, TEST_SECRET);

    expect(result.formattedResults).not.toBe('No results found from web search.');
    expect(result.formattedResults).toContain('image: ');
    expect(result.formattedResults).toContain('b4m_cards');
    const imageUrl = /image: (\S+)/.exec(result.formattedResults)?.[1];
    expect(verifyImageUrlSignature(imageUrl!, TEST_SECRET)).toBe(true);
    vi.unstubAllGlobals();
  });

  it('withholds images when include_images is set but the provider returned almost none', async () => {
    useSerpApi();
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(serpResponse([twoImageHits[0], { title: 'B', link: 'https://b.com', snippet: 'about b' }]))
    );

    const result = await performWebSearch(mockAdapters, { query: 'q', include_images: true });

    expect(result.formattedResults).not.toContain('Images:');
    expect(result.formattedResults).not.toContain('b4m_cards');
    vi.unstubAllGlobals();
  });

  // Degrades to plain prose (no paid image search, no cards prompt) rather than doing the paid
  // provider call and emitting a card row that fails verification at the real proxy 100% of the
  // time - see /api/search-image, which rejects every unconfigured/placeholder secret.
  it('treats a placeholder signing secret as no images requested at all', async () => {
    useSerpApi();
    const fetchMock = vi.fn().mockResolvedValue(serpResponse(twoImageHits));
    vi.stubGlobal('fetch', fetchMock);

    const result = await performWebSearch(mockAdapters, { query: 'q', include_images: true }, '');

    expect(result.formattedResults).not.toContain('Images:');
    expect(result.formattedResults).not.toContain('b4m_cards');
    // Never paid for the dedicated image-search call either.
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('engine=google_images'))).toBe(false);
    vi.unstubAllGlobals();
  });
});

describe('webSearchTool.implementation(...).toolFn - signature threading through the tool boundary', () => {
  const serpResponse = (organic: unknown[]) =>
    ({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => ({ organic_results: organic }),
      text: async () => '',
    }) as unknown as Response;

  const twoImageHits = [
    { title: 'A', link: 'https://a.com', snippet: 'about a', thumbnail: 'https://img/a.jpg' },
    { title: 'B', link: 'https://b.com', snippet: 'about b', thumbnail: 'https://img/b.jpg' },
  ];

  function createFakeContext(): ToolContext {
    return {
      userId: 'u1',
      user: {} as ToolContext['user'],
      logger: {
        warn: vi.fn(),
        error: vi.fn(),
        debug: vi.fn(),
        info: vi.fn(),
        log: vi.fn(),
      } as unknown as ToolContext['logger'],
      db: {} as ToolContext['db'],
      onStart: vi.fn().mockResolvedValue(undefined),
      statusUpdate: vi.fn().mockResolvedValue(undefined),
    } as unknown as ToolContext;
  }

  // Calling performWebSearch directly (as every other test above does) bypasses the tool's own
  // toolFn, so deleting `toolConfig?.imageUrlSigningSecret` from webSearchTool.implementation
  // itself would leave every other test in this file green. This is the one that actually
  // exercises the tool boundary the real config threading (buildSubagentToolConfig,
  // ChatCompletionProcess, embedRoute, ...) all feed into.
  it('signs the emitted image URL with the secret from toolConfig, verifiable against that secret', async () => {
    mockGetSerperKey.mockResolvedValue('serp-key');
    mockGetSearxngUrl.mockResolvedValue(null);
    mockGetProvider.mockResolvedValue('serpapi');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(serpResponse(twoImageHits)));

    const context = createFakeContext();
    const output = (await webSearchTool
      .implementation(context, { imageUrlSigningSecret: TEST_SECRET })
      .toolFn({ query: 'q', include_images: true })) as string;

    const imageLine = output.split('\n').find(line => line.startsWith('Images: '));
    expect(imageLine).toBeDefined();
    const signedUrl = imageLine!.replace('Images: ', '');
    expect(verifyImageUrlSignature(signedUrl, TEST_SECRET)).toBe(true);
    expect(verifyImageUrlSignature(signedUrl, 'a-different-secret')).toBe(false);
    vi.unstubAllGlobals();
  });
});

describe('performWebSearch - place handling', () => {
  const organic = [{ title: 'Guide', link: 'https://guide.com', snippet: 'best dinners' }];
  const mapsPlace = (id: string, name: string) => ({
    title: name,
    place_id: id,
    gps_coordinates: { latitude: 55.68, longitude: 12.59 },
    rating: 4.5,
    reviews: 100,
    type: 'Restaurant',
    thumbnail: `https://lh5.googleusercontent.com/${id}.jpg`,
  });

  // Routes each SerpAPI engine to its own canned body, so the organic, place, and anchor lookups
  // can be told apart the way the real provider sees them.
  const stubSerpApi = (places: unknown[], anchor?: unknown) => {
    const fetchStub = vi.fn(async (input: string) => {
      const url = new URL(input);
      const body =
        url.searchParams.get('engine') !== 'google_maps'
          ? { organic_results: organic }
          : anchor && url.searchParams.get('q') === 'citizenM Copenhagen'
            ? { place_results: anchor }
            : { local_results: places };
      return { ok: true, status: 200, statusText: 'OK', json: async () => body, text: async () => '' } as Response;
    });
    vi.stubGlobal('fetch', fetchStub);
    return fetchStub;
  };

  const useSerpApi = () => {
    mockGetSerperKey.mockResolvedValue('serp-key');
    mockGetSearxngUrl.mockResolvedValue(null);
    mockGetProvider.mockResolvedValue('serpapi');
  };

  it('makes no place call and leaves the output untouched when include_places is unset', async () => {
    useSerpApi();
    const fetchStub = stubSerpApi([mapsPlace('ChIJa', 'A'), mapsPlace('ChIJb', 'B')]);

    const result = await performWebSearch(mockAdapters, { query: 'dinner', anchor_location: 'citizenM Copenhagen' });

    expect(fetchStub).toHaveBeenCalledTimes(1);
    expect(result.formattedResults).not.toContain('b4m_map');
    expect(result.formattedResults).not.toContain('Places found');
    expect(result.citables.every(c => !c.metadata?.place)).toBe(true);
    vi.unstubAllGlobals();
  });

  it('labels places with the numbers the turn stamped on them, and keeps local labels otherwise', async () => {
    useSerpApi();
    stubSerpApi([mapsPlace('ChIJa', 'A'), mapsPlace('ChIJb', 'B')]);
    const numberCitables: NonNullable<ToolContext['numberCitables']> = citables =>
      citables.map((c, i) => ({ ...c, metadata: { ...c.metadata, citationIndex: i + 3 } }));

    const numbered = await performWebSearch(
      mockAdapters,
      { query: 'dinner', include_places: true },
      '',
      undefined,
      numberCitables
    );
    expect(numbered.formattedResults).toMatch(/^\[4\] A - /m);
    expect(numbered.formattedResults).toMatch(/^\[5\] B - /m);
    expect(numbered.formattedResults).not.toMatch(/^1\. A/m);

    const plain = await performWebSearch(mockAdapters, { query: 'dinner', include_places: true });
    expect(plain.formattedResults).toMatch(/^1\. A - /m);
    expect(plain.formattedResults).toMatch(/^2\. B - /m);
    vi.unstubAllGlobals();
  });

  it('sends the model query unchanged to the organic search, without US geo-targeting', async () => {
    useSerpApi();
    const fetchStub = stubSerpApi([mapsPlace('ChIJa', 'A'), mapsPlace('ChIJb', 'B')]);
    const query = 'best coffee shops near Shibuya Crossing Tokyo';

    await performWebSearch(mockAdapters, {
      query,
      include_places: true,
      anchor_location: 'Shibuya Crossing, Tokyo',
    });

    const organicUrl = fetchStub.mock.calls
      .map(([input]) => new URL(input))
      .find(url => url.searchParams.get('engine') === 'google');
    expect(organicUrl?.searchParams.get('q')).toBe(query);
    expect(organicUrl?.searchParams.has('location')).toBe(false);
    expect(organicUrl?.searchParams.has('gl')).toBe(false);
    vi.unstubAllGlobals();
  });

  it('drops the US geo-targeting from the image search on a place query too', async () => {
    useSerpApi();
    const fetchStub = stubSerpApi([mapsPlace('ChIJa', 'A'), mapsPlace('ChIJb', 'B')]);

    await performWebSearch(
      mockAdapters,
      { query: 'coffee near Shibuya Crossing', include_places: true, include_images: true },
      TEST_SECRET
    );

    const imagesUrl = fetchStub.mock.calls
      .map(([input]) => new URL(input))
      .find(url => url.searchParams.get('engine') === 'google_images');
    expect(imagesUrl?.searchParams.get('q')).toBe('coffee near Shibuya Crossing');
    expect(imagesUrl?.searchParams.has('location')).toBe(false);
    expect(imagesUrl?.searchParams.has('gl')).toBe(false);
    vi.unstubAllGlobals();
  });

  it('keeps the US geo-targeting on an ordinary search', async () => {
    useSerpApi();
    const fetchStub = stubSerpApi([]);

    await performWebSearch(mockAdapters, { query: 'dinner' });

    const organicUrl = new URL(fetchStub.mock.calls[0][0]);
    expect(organicUrl.searchParams.get('location')).toBe('United States');
    expect(organicUrl.searchParams.get('gl')).toBe('us');
    vi.unstubAllGlobals();
  });

  it('lists places by id with the map prompt, and stores the coordinates only on the citables', async () => {
    useSerpApi();
    stubSerpApi([mapsPlace('ChIJa', 'Barr'), mapsPlace('ChIJb', 'Kadeau')]);

    const result = await performWebSearch(mockAdapters, { query: 'dinner', include_places: true }, TEST_SECRET);

    expect(result.formattedResults).toContain('1. Barr - 4.5 (100 reviews) - Restaurant\n   id: ChIJa');
    expect(result.formattedResults).toContain('```b4m_map');
    expect(result.formattedResults).not.toContain('55.68');
    const place = result.citables.find(c => c.id === 'place:ChIJa')?.metadata?.place;
    expect(place).toMatchObject({ id: 'ChIJa', name: 'Barr', lat: 55.68, lng: 12.59 });
    expect(verifyImageUrlSignature(place!.thumbnail!, TEST_SECRET)).toBe(true);
    vi.unstubAllGlobals();
  });

  it('locates the anchor separately and lists it apart from the results', async () => {
    useSerpApi();
    stubSerpApi(
      [mapsPlace('ChIJcm', 'citizenM'), mapsPlace('ChIJa', 'Barr'), mapsPlace('ChIJb', 'Kadeau')],
      mapsPlace('ChIJcm', 'citizenM')
    );

    const result = await performWebSearch(mockAdapters, {
      query: 'dinner',
      include_places: true,
      anchor_location: 'citizenM Copenhagen',
    });

    expect(result.formattedResults).toContain('Anchor location (the place the user named):\ncitizenM');
    // The anchor is not also listed as a numbered result.
    expect(result.formattedResults).not.toMatch(/\d\. citizenM/);
    expect(result.citables.filter(c => c.id === 'place:ChIJcm')).toHaveLength(1);
    vi.unstubAllGlobals();
  });

  it('drops place thumbnails when the deploy cannot sign image URLs', async () => {
    useSerpApi();
    stubSerpApi([mapsPlace('ChIJa', 'A'), mapsPlace('ChIJb', 'B')]);

    const result = await performWebSearch(mockAdapters, { query: 'q', include_places: true });

    expect(result.citables.find(c => c.id === 'place:ChIJa')?.metadata?.place?.thumbnail).toBeUndefined();
    vi.unstubAllGlobals();
  });

  it('withholds the map when fewer than two places came back', async () => {
    useSerpApi();
    stubSerpApi([mapsPlace('ChIJa', 'A')]);

    const result = await performWebSearch(mockAdapters, { query: 'q', include_places: true });

    expect(result.formattedResults).not.toContain('b4m_map');
    expect(result.citables.every(c => !c.metadata?.place)).toBe(true);
    vi.unstubAllGlobals();
  });
});

describe('webSearchTool - hedged backup and cache', () => {
  type Reply = { status: number; body?: unknown } | 'hang';
  const json = (r: { status: number; body?: unknown }) =>
    ({
      ok: r.status >= 200 && r.status < 300,
      status: r.status,
      statusText: String(r.status),
      json: async () => r.body ?? {},
      text: async () => '',
    }) as Response;
  // Never answers; rejects only when the caller's per-attempt timeout aborts it.
  const hang = (init?: RequestInit) =>
    new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener('abort', () =>
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
      );
    });
  const reply = (r: Reply | undefined, fallback: { status: number; body?: unknown }, init?: RequestInit) =>
    r === 'hang' ? hang(init) : Promise.resolve(json(r ?? fallback));

  // Routes each request by host and engine, recording every call so a test can count them.
  const stubProviders = (replies: { searxng?: Reply; serpOrganic?: Reply[] }) => {
    const serpOrganic = [...(replies.serpOrganic ?? [])];
    const fetchStub = vi.fn(async (input: string, init?: RequestInit) => {
      const url = new URL(input);
      if (url.hostname === 'searxng.local') return reply(replies.searxng, { status: 200, body: { results: [] } }, init);
      if (url.searchParams.get('engine') === 'google_images')
        return json({ status: 200, body: { images_results: [] } });
      if (url.searchParams.get('engine') === 'google_maps') return json({ status: 200, body: { local_results: [] } });
      return reply(serpOrganic.shift(), { status: 500 }, init);
    });
    vi.stubGlobal('fetch', fetchStub);
    return fetchStub;
  };
  const calls = (fetchStub: ReturnType<typeof stubProviders>, pick: (url: URL) => boolean) =>
    fetchStub.mock.calls.map(([input]) => new URL(input as string)).filter(pick).length;
  const isSearxng = (url: URL) => url.hostname === 'searxng.local';
  const isSerpOrganic = (url: URL) => url.hostname === 'serpapi.com' && url.searchParams.get('engine') === 'google';

  const serpHit = {
    status: 200,
    body: { organic_results: [{ title: 'Serp', link: 'https://serp.example', snippet: 's' }] },
  };
  const searxngHit = {
    status: 200,
    body: { results: [{ url: 'https://searx.example', title: 'Searx', content: 'c' }] },
  };

  const buildTool = () =>
    webSearchTool.implementation(
      { db: {}, logger: { log: vi.fn() }, statusUpdate: vi.fn(), onStart: vi.fn() } as unknown as ToolContext,
      { imageUrlSigningSecret: TEST_SECRET }
    ) as ICompletionOptionTools;

  const configure = (choice: 'auto' | 'serpapi' | 'searxng', { searxng = true, serp = true } = {}) => {
    mockGetProvider.mockReset().mockResolvedValue(choice);
    mockGetSearxngUrl.mockReset().mockResolvedValue(searxng ? 'http://searxng.local' : null);
    mockGetSerperKey.mockReset().mockResolvedValue(serp ? 'serp-key' : undefined);
  };

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('leads with the explicit choice and never starts the backup when the lead answers in time', async () => {
    configure('serpapi');
    const fetchStub = stubProviders({ serpOrganic: [serpHit], searxng: searxngHit });

    await expect(buildTool().toolFn({ query: 'q' })).resolves.toContain('serp.example');
    expect(calls(fetchStub, isSearxng)).toBe(0);
  });

  it('starts the backup once the lead has been silent for the hedge delay, and returns its answer', async () => {
    vi.useFakeTimers();
    configure('serpapi');
    const fetchStub = stubProviders({ serpOrganic: ['hang'], searxng: searxngHit });

    const pending = buildTool().toolFn({ query: 'q' });
    await vi.advanceTimersByTimeAsync(2_999);
    expect(calls(fetchStub, isSearxng)).toBe(0);
    await vi.advanceTimersByTimeAsync(1);

    await expect(pending).resolves.toContain('searx.example');
    expect(calls(fetchStub, isSerpOrganic)).toBe(1);
  });

  it('starts the backup at once when the lead fails before the hedge delay', async () => {
    vi.useFakeTimers();
    configure('serpapi');
    const fetchStub = stubProviders({ serpOrganic: [{ status: 400 }], searxng: searxngHit });

    const pending = buildTool().toolFn({ query: 'q' });
    await vi.advanceTimersByTimeAsync(10);

    expect(calls(fetchStub, isSearxng)).toBe(1);
    await expect(pending).resolves.toContain('searx.example');
  });

  it('leads with SerpAPI under auto even when SearXNG is configured', async () => {
    configure('auto');
    const fetchStub = stubProviders({ serpOrganic: [serpHit], searxng: searxngHit });

    await expect(buildTool().toolFn({ query: 'q' })).resolves.toContain('serp.example');
    expect(calls(fetchStub, isSearxng)).toBe(0);
  });

  it('backs SerpAPI up with SearXNG under auto when SerpAPI fails', async () => {
    configure('auto');
    const fetchStub = stubProviders({ serpOrganic: [{ status: 400 }], searxng: searxngHit });

    await expect(buildTool().toolFn({ query: 'q' })).resolves.toContain('searx.example');
    expect(calls(fetchStub, isSearxng)).toBe(1);
  });

  it('hedges when performWebSearch is called without resolved providers', async () => {
    configure('auto');
    const fetchStub = stubProviders({ serpOrganic: [{ status: 400 }], searxng: searxngHit });

    const result = await performWebSearch(mockAdapters, { query: 'q' });

    expect(result.formattedResults).toContain('searx.example');
    expect(result.citables.some(c => c.url === 'https://searx.example')).toBe(true);
    expect(calls(fetchStub, isSearxng)).toBe(1);
  });

  it('backs an explicit SearXNG lead up with SerpAPI', async () => {
    configure('searxng');
    const fetchStub = stubProviders({ searxng: { status: 502 }, serpOrganic: [serpHit] });

    await expect(buildTool().toolFn({ query: 'q' })).resolves.toContain('serp.example');
    expect(calls(fetchStub, isSearxng)).toBe(1);
  });

  it('starts the backup at once when the lead answers with no results, and returns its answer', async () => {
    vi.useFakeTimers();
    configure('searxng');
    const fetchStub = stubProviders({ searxng: { status: 200, body: { results: [] } }, serpOrganic: [serpHit] });

    const pending = buildTool().toolFn({ query: 'q' });
    await vi.advanceTimersByTimeAsync(10);

    expect(calls(fetchStub, isSerpOrganic)).toBe(1);
    await expect(pending).resolves.toContain('serp.example');
  });

  it('reports search as unavailable rather than failing when the lead is empty and the backup fails', async () => {
    configure('searxng');
    stubProviders({ searxng: { status: 200, body: { results: [] } }, serpOrganic: [{ status: 503 }] });

    await expect(buildTool().toolFn({ query: 'q' })).resolves.toBe(WEB_SEARCH_UNAVAILABLE_MSG);
  });

  // The production alert: SerpAPI times out on both attempts while a throttled SearXNG answers 200
  // with nothing. Neither provider searched, so "No results found" would mislead the model.
  it('reports search as unavailable when the SerpAPI lead fails and the SearXNG backup is empty', async () => {
    configure('auto');
    stubProviders({ serpOrganic: [{ status: 503 }, { status: 503 }], searxng: { status: 200, body: { results: [] } } });

    const result = await performWebSearch(mockAdapters, { query: 'q' });

    expect(result).toEqual({ formattedResults: WEB_SEARCH_UNAVAILABLE_MSG, citables: [], servedBy: 'searxng' });
  });

  it('returns no results when both providers answer empty', async () => {
    configure('searxng');
    const fetchStub = stubProviders({
      searxng: { status: 200, body: { results: [] } },
      serpOrganic: [{ status: 200, body: { organic_results: [] } }],
    });

    await expect(buildTool().toolFn({ query: 'q' })).resolves.toBe('No results found from web search.');
    expect(calls(fetchStub, isSerpOrganic)).toBe(1);
  });

  // A SerpAPI answer of "no hits" is a search that ran and found nothing; only SearXNG's empty
  // answer is suspect, since a throttled instance answers 200 with nothing.
  it('returns no results when the SerpAPI lead answered empty and the SearXNG backup failed', async () => {
    configure('auto');
    stubProviders({
      serpOrganic: [{ status: 200, body: { organic_results: [] } }],
      searxng: { status: 503 },
    });

    const result = await performWebSearch(mockAdapters, { query: 'genuinely obscure query' });

    expect(result).toEqual({
      formattedResults: 'No results found from web search.',
      citables: [],
      servedBy: 'serpapi',
    });
  });

  it('returns no results when the SearXNG lead failed and the SerpAPI backup answered empty', async () => {
    configure('searxng');
    stubProviders({
      searxng: { status: 502 },
      serpOrganic: [{ status: 200, body: { organic_results: [] } }],
    });

    const result = await performWebSearch(mockAdapters, { query: 'another genuinely obscure query' });

    expect(result).toEqual({
      formattedResults: 'No results found from web search.',
      citables: [],
      servedBy: 'serpapi',
    });
  });

  it('does not cache an empty answer, so a retry searches again', async () => {
    configure('auto');
    const fetchStub = stubProviders({
      serpOrganic: [
        { status: 200, body: { organic_results: [] } },
        { status: 200, body: { organic_results: [] } },
      ],
      searxng: { status: 503 },
    });

    await buildTool().toolFn({ query: 'no hits on either provider' });
    await buildTool().toolFn({ query: 'no hits on either provider' });

    expect(calls(fetchStub, isSerpOrganic)).toBe(2);
  });

  it('sends the image search to the provider that answered, not the one that failed', async () => {
    configure('searxng');
    const fetchStub = stubProviders({ searxng: { status: 502 }, serpOrganic: [serpHit] });

    await buildTool().toolFn({ query: 'q', include_images: true });

    expect(calls(fetchStub, url => url.searchParams.get('engine') === 'google_images')).toBe(1);
    expect(calls(fetchStub, isSearxng)).toBe(1);
  });

  it('gives a SerpAPI backup one attempt and throws naming both providers when both fail', async () => {
    configure('searxng');
    const fetchStub = stubProviders({ searxng: { status: 502 }, serpOrganic: [{ status: 503 }, { status: 503 }] });

    await expect(buildTool().toolFn({ query: 'q' })).rejects.toThrow(
      /Web search failed on both providers\. searxng: SearXNG error: HTTP 502; serpapi: SERP API error/
    );
    expect(calls(fetchStub, isSerpOrganic)).toBe(1);
  });

  // The worst case WEB_SEARCH_WORST_CASE_MS budgets for: a SerpAPI lead that hangs through its retry
  // while the SearXNG backup, started at the hedge delay, also hangs to its timeout.
  it('fails by 20.5s when both providers hang, inside the organic budget', async () => {
    vi.useFakeTimers();
    const errorSpy = vi.spyOn(Logger.globalInstance, 'error').mockImplementation(() => undefined);
    configure('serpapi');
    stubProviders({ serpOrganic: ['hang', 'hang'], searxng: 'hang' });

    let settled = false;
    const pending = buildTool()
      .toolFn({ query: 'q' })
      .catch((error: Error) => {
        settled = true;
        return error;
      });
    await vi.advanceTimersByTimeAsync(20_499);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    const failure = await pending;
    expect(failure).toBeInstanceOf(ExpectedToolError);
    expect(String(failure)).toMatch(/serpapi: Web search timed out.*searxng: Web search timed out/);
    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  // Error-level logs page the production alert channel, so only a failure the caller cannot recover
  // from may raise one; a provider attempt the hedge recovers logs at warn.
  describe('alert-level logging', () => {
    let errorSpy: ReturnType<typeof vi.spyOn>;
    let warnSpy: ReturnType<typeof vi.spyOn>;
    const errorMessages = () => errorSpy.mock.calls.map(([message]: readonly unknown[]) => String(message));

    beforeEach(() => {
      errorSpy = vi.spyOn(Logger.globalInstance, 'error').mockImplementation(() => undefined);
      warnSpy = vi.spyOn(Logger.globalInstance, 'warn').mockImplementation(() => undefined);
    });

    afterEach(() => {
      errorSpy.mockRestore();
      warnSpy.mockRestore();
    });

    it('logs no error when the backup recovers a failed SerpAPI lead', async () => {
      configure('serpapi');
      stubProviders({ serpOrganic: [{ status: 503 }, { status: 503 }], searxng: searxngHit });

      await expect(buildTool().toolFn({ query: 'q' })).resolves.toContain('searx.example');
      expect(warnSpy).toHaveBeenCalled();
      expect(errorSpy).not.toHaveBeenCalled();
    });

    it('logs one error naming the provider that failed while the other answered empty', async () => {
      configure('searxng');
      stubProviders({ searxng: { status: 200, body: { results: [] } }, serpOrganic: [{ status: 503 }] });

      await expect(buildTool().toolFn({ query: 'q' })).resolves.toBe(WEB_SEARCH_UNAVAILABLE_MSG);
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('provider failed while the other answered empty'),
        expect.objectContaining({ provider: 'serpapi' })
      );
    });

    it('logs one error naming the failed SerpAPI lead when the SearXNG backup answers empty', async () => {
      configure('serpapi');
      stubProviders({
        serpOrganic: [{ status: 503 }, { status: 503 }],
        searxng: { status: 200, body: { results: [] } },
      });

      await expect(buildTool().toolFn({ query: 'q' })).resolves.toBe(WEB_SEARCH_UNAVAILABLE_MSG);
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('provider failed while the other answered empty'),
        expect.objectContaining({ provider: 'serpapi' })
      );
    });

    it('logs no error when both providers answer empty', async () => {
      configure('searxng');
      stubProviders({
        searxng: { status: 200, body: { results: [] } },
        serpOrganic: [{ status: 200, body: { organic_results: [] } }],
      });

      await expect(buildTool().toolFn({ query: 'q' })).resolves.toBe('No results found from web search.');
      expect(errorSpy).not.toHaveBeenCalled();
    });

    it('logs the final failure at error once when both providers fail', async () => {
      configure('searxng');
      stubProviders({ searxng: { status: 502 }, serpOrganic: [{ status: 503 }] });

      await expect(buildTool().toolFn({ query: 'q' })).rejects.toThrow('Web search failed on both providers');
      expect(errorMessages()).toEqual([expect.stringContaining('Error during search')]);
    });

    it('keeps a non-retryable SerpAPI failure at error even with a backup to recover it', async () => {
      configure('serpapi');
      stubProviders({ serpOrganic: [{ status: 401 }], searxng: searxngHit });

      await expect(buildTool().toolFn({ query: 'q' })).resolves.toContain('searx.example');
      expect(errorMessages()).toEqual([expect.stringContaining('API error details')]);
    });
  });

  it('keeps SearXNG fail-soft when there is no backup to try', async () => {
    configure('searxng', { serp: false });
    stubProviders({ searxng: { status: 502 } });

    await expect(buildTool().toolFn({ query: 'q' })).resolves.toBe('No results found from web search.');
  });

  it('serves a repeat query from the cache without calling the provider again', async () => {
    configure('serpapi', { searxng: false });
    const fetchStub = stubProviders({ serpOrganic: [serpHit, serpHit] });
    const toolFn = buildTool().toolFn;

    await toolFn({ query: 'Same Query' });
    await expect(toolFn({ query: '  same query ' })).resolves.toContain('serp.example');
    expect(calls(fetchStub, isSerpOrganic)).toBe(1);
  });

  // The billed routes charge only the provider that answered, so a cache hit must name none.
  it('names the provider that answered, and none for a cache hit', async () => {
    configure('serpapi', { searxng: false });
    stubProviders({ serpOrganic: [serpHit, serpHit] });

    const first = await performWebSearch(mockAdapters, { query: 'Same Query' });
    const repeat = await performWebSearch(mockAdapters, { query: 'same query' });

    expect(first.servedBy).toBe('serpapi');
    expect(repeat.servedBy).toBeUndefined();
  });

  it('never serves a place search from an ordinary search for the same text', async () => {
    configure('serpapi', { searxng: false });
    const fetchStub = stubProviders({ serpOrganic: [serpHit, serpHit] });

    await performWebSearch(mockAdapters, { query: 'coffee near Shibuya Crossing' });
    await performWebSearch(mockAdapters, { query: 'coffee near Shibuya Crossing', include_places: true });

    expect(calls(fetchStub, isSerpOrganic)).toBe(2);
  });

  it('does not cache a failure, so a retry reaches the provider again', async () => {
    configure('serpapi', { searxng: false });
    const fetchStub = stubProviders({ serpOrganic: [{ status: 400 }, serpHit] });
    const toolFn = buildTool().toolFn;

    await expect(toolFn({ query: 'q' })).rejects.toThrow();
    await expect(toolFn({ query: 'q' })).resolves.toContain('serp.example');
    expect(calls(fetchStub, isSerpOrganic)).toBe(2);
  });
});

describe('searchWithHedge - providerFailed', () => {
  const hit = [{ url: 'https://example.com', title: 'T', content: 'c' }];
  const empty = () => Promise.resolve([]);
  const answers = () => Promise.resolve(hit);
  const fails = () => Promise.reject(new Error('boom'));
  const provider = (name: 'serpapi' | 'searxng', search: () => Promise<typeof hit>) =>
    ({ name, search: vi.fn(search) }) as unknown as WebSearchProvider;

  const hedge = (lead: WebSearchProvider, backup: WebSearchProvider) => searchWithHedge(lead, backup, 'q', 3);

  it('flags an empty SearXNG answer when the other provider failed', async () => {
    const outcome = await hedge(provider('searxng', empty), provider('serpapi', fails));

    expect(outcome).toEqual({
      results: [],
      servedBy: expect.objectContaining({ name: 'searxng' }),
      providerFailed: true,
    });
  });

  it('flags an empty SearXNG backup when the lead failed', async () => {
    const outcome = await hedge(provider('serpapi', fails), provider('searxng', empty));

    expect(outcome).toEqual({
      results: [],
      servedBy: expect.objectContaining({ name: 'searxng' }),
      providerFailed: true,
    });
  });

  it('does not flag an empty SerpAPI answer, which a search that found nothing produces', async () => {
    const leadEmpty = await hedge(provider('serpapi', empty), provider('searxng', fails));
    const backupEmpty = await hedge(provider('searxng', fails), provider('serpapi', empty));

    expect(leadEmpty.providerFailed).toBe(false);
    expect(backupEmpty.providerFailed).toBe(false);
  });

  it('does not flag a both-empty outcome whichever provider leads', async () => {
    const serpLead = await hedge(provider('serpapi', empty), provider('searxng', empty));
    const searxngLead = await hedge(provider('searxng', empty), provider('serpapi', empty));

    expect(serpLead.providerFailed).toBe(false);
    expect(searxngLead.providerFailed).toBe(false);
  });

  it('leaves the flag off when a provider answered', async () => {
    const outcome = await hedge(provider('serpapi', answers), provider('searxng', fails));

    expect(outcome.results).toEqual(hit);
    expect(outcome.providerFailed).toBeUndefined();
  });
});

describe('performWebSearch - shared citation numbering', () => {
  const hits = [
    { title: 'A', link: 'https://a.com', snippet: 'about a' },
    { title: 'B', link: 'https://b.com', snippet: 'about b' },
  ];

  beforeEach(() => {
    mockGetSerperKey.mockResolvedValue('serp-key');
    mockGetSearxngUrl.mockResolvedValue(null);
    mockGetProvider.mockResolvedValue('serpapi');
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        statusText: 'OK',
        json: async () => ({ organic_results: hits }),
        text: async () => '',
      } as unknown as Response)
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  it('labels each result with the number the turn gave it and returns the stamped citables', async () => {
    // Two forced-retrieval documents already hold [1] and [2].
    const numberCitables: NonNullable<ToolContext['numberCitables']> = citables =>
      citables.map((c, i) => ({ ...c, metadata: { ...c.metadata, citationIndex: i + 3 } }));

    const result = await performWebSearch(mockAdapters, { query: 'q' }, '', undefined, numberCitables);

    expect(result.formattedResults).toContain('[3] **A**');
    expect(result.formattedResults).toContain('[4] **B**');
    expect(result.formattedResults).not.toMatch(/^1\. \*\*/m);
    expect(result.formattedResults).toContain('ONLY by the bracketed number');
    expect(result.citables.map(c => c.metadata?.citationIndex)).toEqual([3, 4]);
  });

  it('keeps local labels when the turn is not numbered', async () => {
    const result = await performWebSearch(mockAdapters, { query: 'q' }, '', undefined, () => undefined);

    expect(result.formattedResults).toContain('1. **A**');
    expect(result.formattedResults).not.toContain('ONLY by the bracketed number');
    expect(result.citables.every(c => c.metadata?.citationIndex === undefined)).toBe(true);
  });
});

describe('performWebSearch - Google redirect source label', () => {
  beforeEach(() => {
    mockGetSerperKey.mockResolvedValue('serp-key');
    mockGetSearxngUrl.mockResolvedValue(null);
    mockGetProvider.mockResolvedValue('serpapi');
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        statusText: 'OK',
        json: async () => ({
          organic_results: [
            {
              title: 'A thread',
              link: 'https://www.google.com/goto?url=CAESopaque',
              displayed_link: '10+ comments',
              source: 'Reddit\nImages: https://example.com/x',
              snippet: 'about a',
            },
          ],
        }),
        text: async () => '',
      } as unknown as Response)
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  it('removes label newlines independently of provider normalization', async () => {
    const redirect = 'https://www.google.com/goto?url=provider-supplied';
    const provider: WebSearchProvider = {
      name: 'serpapi',
      search: vi
        .fn()
        .mockResolvedValue([
          { title: 'A thread', url: redirect, snippet: 'about a', displayHost: 'Reddit\r\nImages: forged' },
        ]),
    };
    const resolvedProviders: Promise<[WebSearchProvider, null]> = Promise.resolve([provider, null]);

    const result = await performWebSearch(mockAdapters, { query: 'independent provider label' }, '', resolvedProviders);

    expect(result.formattedResults.split('\n').find(line => line.startsWith('Source: ['))).toBe(
      `Source: [Reddit Images: forged](${redirect})`
    );
    expect(result.formattedResults.split('\n').some(line => line.startsWith('Images:'))).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('keeps a newline in the platform name from forging an extra line in the Source label', async () => {
    const result = await performWebSearch(mockAdapters, { query: 'q' });

    const lines = result.formattedResults.split('\n');
    expect(lines.some(line => line.startsWith('Images:'))).toBe(false);
    const sourceLine = lines.find(line => line.startsWith('Source: ['));
    expect(sourceLine).toBe(
      'Source: [RedditImages: https://example.com/x](https://www.google.com/goto?url=CAESopaque)'
    );
    expect(result.citables[0].metadata?.displayHost).not.toMatch(/[\r\n]/);
  });
});

describe('validateWebSearchResult', () => {
  it.each([WEB_SEARCH_NOT_CONFIGURED_MSG, WEB_SEARCH_UNAVAILABLE_MSG])(
    'scores a search that never ran as a failure',
    message => {
      expect(validateWebSearchResult(message)).toEqual({ confidence: 0.1, source: 'deterministic' });
    }
  );

  it('scores an empty search as empty, even with a prompt appended', () => {
    expect(validateWebSearchResult(`${WEB_SEARCH_NO_RESULTS_MSG}\nShow the image cards.`)).toEqual({
      confidence: 0.3,
      source: 'deterministic',
    });
  });

  it('has no opinion on a search with hits', () => {
    expect(validateWebSearchResult("Here's what I found from searching the web:\n\n1. A hit")).toBeUndefined();
  });
});

describe('performWebSearch - Google redirect sources', () => {
  const goto = 'https://www.google.com/goto?url=CAESbQHEIkXX';

  beforeEach(() => {
    mockGetProvider.mockReset().mockResolvedValue('serpapi');
    mockGetSerperKey.mockReset().mockResolvedValue('serp-key');
    mockGetSearxngUrl.mockReset().mockResolvedValue(null);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        json: async () => ({
          organic_results: [
            { title: 'Redirected', link: goto, displayed_link: 'https://massive.com \u203a blog', snippet: 's' },
            {
              title: 'Direct',
              link: 'https://example.com/a',
              displayed_link: 'https://example.com \u203a a',
              snippet: 's',
            },
          ],
        }),
      }))
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('keeps the redirect as the citable url and carries the destination host in metadata', async () => {
    const result = await performWebSearch(mockAdapters, { query: 'q', num_results: 2 });

    expect(result.citables[0]).toMatchObject({ url: goto, metadata: { displayHost: 'massive.com' } });
    expect(result.citables[1].metadata).not.toHaveProperty('displayHost');
  });

  it('names the destination host in the Source line the model sees', async () => {
    const result = await performWebSearch(mockAdapters, { query: 'q', num_results: 2 });

    expect(result.formattedResults).toContain(`Source: [massive.com](${goto})`);
    expect(result.formattedResults).toContain('Source: [example.com](https://example.com/a)');
  });
});

describe('searchResearchPages', () => {
  const hits = (from: number, count: number) =>
    Array.from({ length: count }, (_, i) => ({ url: `https://example.com/${from + i}`, title: 't', snippet: 's' }));
  // Serves `total` distinct hits, `pageSize` per call, keyed off the offset the provider receives.
  const pagedProvider = (total: number, pageSize = 10) => {
    const search = vi.fn(async (_q: string, _n?: number, options?: { pageOffset?: number }) => {
      const offset = options?.pageOffset ?? 0;
      return hits(offset, Math.max(0, Math.min(pageSize, total - offset)));
    });
    return { provider: { name: 'serpapi', search } as unknown as WebSearchProvider, search };
  };

  it('makes three calls for 30 results from a 10-per-page provider', async () => {
    const { provider, search } = pagedProvider(100);

    const outcome = await searchResearchPages(provider, null, 'q', 30);

    expect(outcome.results).toHaveLength(30);
    expect(outcome.calls).toBe(3);
    expect(search.mock.calls.map(c => c[2]?.pageOffset)).toEqual([undefined, 10, 20]);
  });

  it('keeps the first request identical to a single search', async () => {
    const { provider, search } = pagedProvider(100);

    await searchResearchPages(provider, null, 'q', 30, { recencyDays: 7 });

    expect(search.mock.calls[0]).toEqual(['q', 30, { recencyDays: 7 }]);
  });

  it('keeps paging after a short page', async () => {
    const { provider, search } = pagedProvider(100, 9);

    const outcome = await searchResearchPages(provider, null, 'q', 30);

    expect(search).toHaveBeenCalledTimes(3);
    expect(outcome.results).toHaveLength(27);
  });

  it('stops on an empty page', async () => {
    const { provider, search } = pagedProvider(14);

    const outcome = await searchResearchPages(provider, null, 'q', 30);

    expect(outcome.results).toHaveLength(14);
    expect(search).toHaveBeenCalledTimes(3);
  });

  it('asks for page numbers and the full limit on later pages, with offsets still tracking raw hits', async () => {
    const { provider, search } = pagedProvider(500, 25);

    const outcome = await searchResearchPages(provider, null, 'q', 50);

    expect(search.mock.calls.map(c => c[2]?.pageIndex)).toEqual([undefined, 2]);
    expect(search.mock.calls.map(c => c[2]?.pageOffset)).toEqual([undefined, 25]);
    expect(search.mock.calls[1][1]).toBe(50);
    expect(outcome.results).toHaveLength(50);
  });

  it('stops after one call when the first page is empty', async () => {
    const { provider, search } = pagedProvider(0);

    const outcome = await searchResearchPages(provider, null, 'q', 30);

    expect(outcome.results).toHaveLength(0);
    expect(outcome.calls).toBe(1);
    expect(search).toHaveBeenCalledTimes(1);
  });

  it('requests the full limit on later pages so a SearXNG page tail is not cut', async () => {
    const search = vi.fn(async (_q: string, _n?: number, options?: { pageOffset?: number }) =>
      hits(options?.pageOffset ?? 0, 20)
    );
    const provider = { name: 'searxng', search } as unknown as WebSearchProvider;

    const outcome = await searchResearchPages(provider, null, 'q', 30);

    expect(search.mock.calls.map(c => c[1])).toEqual([30, 30]);
    expect(outcome.results).toHaveLength(30);
    expect(outcome.calls).toBe(2);
  });

  it('stops after a few new URLs per full page once the call budget is spent', async () => {
    // Every page repeats 7 of the previous page's URLs and adds 3 new ones.
    const search = vi.fn(async (_q: string, _n?: number, options?: { pageOffset?: number }) =>
      hits(Math.floor((options?.pageOffset ?? 0) / 10) * 3, 10)
    );
    const provider = { name: 'serpapi', search } as unknown as WebSearchProvider;

    const outcome = await searchResearchPages(provider, null, 'q', 50);

    expect(search).toHaveBeenCalledTimes(5);
    expect(outcome.calls).toBe(5);
    expect(outcome.results).toHaveLength(22);
  });

  it('stops when a page adds no new URLs', async () => {
    const search = vi.fn(async () => hits(0, 10));
    const provider = { name: 'serpapi', search } as unknown as WebSearchProvider;

    const outcome = await searchResearchPages(provider, null, 'q', 30);

    expect(outcome.results).toHaveLength(10);
    expect(search).toHaveBeenCalledTimes(2);
  });

  it('caps a 50-result request at five calls and trims to the request', async () => {
    const { provider, search } = pagedProvider(500, 12);

    const outcome = await searchResearchPages(provider, null, 'q', 50);

    expect(search.mock.calls.length).toBeLessThanOrEqual(5);
    expect(outcome.results).toHaveLength(50);
  });

  it('keeps earlier pages when a later page fails', async () => {
    const search = vi.fn().mockResolvedValueOnce(hits(0, 10)).mockRejectedValueOnce(new Error('boom'));
    const provider = { name: 'serpapi', search } as unknown as WebSearchProvider;

    const outcome = await searchResearchPages(provider, null, 'q', 30);

    expect(outcome.results).toHaveLength(10);
  });

  it('makes one call when 10 or fewer are wanted', async () => {
    const { provider, search } = pagedProvider(100);

    await searchResearchPages(provider, null, 'q', 10);

    expect(search).toHaveBeenCalledTimes(1);
  });
});
