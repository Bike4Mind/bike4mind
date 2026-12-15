import { RefusedFetchTargetError } from './errors';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Controls what the mocked Firecrawl scrapeUrl returns for each test.
let scrapeMarkdown = '';
const scrapeUrl = vi.fn(async () => ({
  markdown: scrapeMarkdown,
  metadata: { title: 'Test Title' },
}));

vi.mock('./firecrawlApp', () => ({
  // Default: Firecrawl is configured -> return an app whose scrapeUrl is the mock above.
  // The keyless-fallback tests override this to return null.
  createFirecrawlApp: vi.fn(() => ({ scrapeUrl })),
}));

// Keyless fallback reader, exercised when createFirecrawlApp returns null.
vi.mock('./plainFetch', async importOriginal => ({
  ...(await importOriginal<typeof import('./plainFetch')>()),
  plainFetchScrape: vi.fn(async () => ({ markdown: 'plain-markdown-content', title: 'Plain Title' })),
}));

// The llms.txt probe runs an SSRF guard that resolves DNS; default every host to a public IP so
// the probe tests exercise the fetch path. Individual tests override to simulate private targets.
const dnsLookup = vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]);
vi.mock('node:dns/promises', () => ({ lookup: (...args: unknown[]) => dnsLookup(...args) }));

import { SdkError } from '@mendable/firecrawl-js';
import {
  firecrawlFetch,
  ScrapeProviderUnreachableError,
  TargetPageUnavailableError,
  truncationMarker,
  UnreachableScrapeTargetError,
  UnsupportedContentTypeError,
  UnsupportedScrapeTargetError,
  validateWebFetchResult,
  webFetchBody,
  webFetchTool,
} from './index';
import { UnsafeScrapeTargetError } from './errors';
import { createFirecrawlApp } from './firecrawlApp';
import { NoExtractableContentError, plainFetchScrape } from './plainFetch';

const mockCreateApp = vi.mocked(createFirecrawlApp);
const mockPlainFetch = vi.mocked(plainFetchScrape);
import type { ToolContext } from '../../base/types';
import { isExpectedToolError, type CitableSource } from '@bike4mind/common';
import { aggregateWebFetchContentTelemetry } from '../../../../telemetry';
import { UrlProvenance, URL_NOT_IN_CONVERSATION_MESSAGE } from '../../base/urlProvenance';

const CAP = 50_000;

const adapters = {
  db: {
    adminSettings: { findBySettingName: async () => ({ settingValue: 'test-key' }) },
  },
} as unknown as Parameters<typeof firecrawlFetch>[0];

// Build a minimal fetch Response-like object for the llms.txt probe.
function fetchRes(status: number, contentType = 'text/plain; charset=utf-8') {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k: string) => (k.toLowerCase() === 'content-type' ? contentType : null) },
  } as unknown as Response;
}

// The llms.txt probe hits global fetch; stub it so tests never touch the network. Default: 404
// (nothing advertised) so the truncation/boundary suites keep their pre-#497 expectations.
const fetchMock = vi.fn(async () => fetchRes(404));
const realFetch = globalThis.fetch;
vi.stubGlobal('fetch', fetchMock);
afterAll(() => {
  vi.stubGlobal('fetch', realFetch);
});

function makeContext(statusUpdate: ToolContext['statusUpdate']) {
  return {
    db: adapters.db,
    logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), log: vi.fn() },
    statusUpdate,
  } as unknown as ToolContext;
}

async function runTool(url = 'https://example.com/doc', offset?: number) {
  const citables: CitableSource[] = [];
  const statusUpdate = vi.fn(async (q: Parameters<ToolContext['statusUpdate']>[0]) => {
    const emitted = q?.promptMeta?.citables as CitableSource[] | undefined;
    if (emitted) citables.push(...emitted);
  });
  const context = makeContext(statusUpdate);
  const result = await webFetchTool.implementation(context, {}).toolFn({ url, offset });
  return { result: result as string, citable: citables[0] };
}

beforeEach(() => {
  scrapeUrl.mockClear();
  fetchMock.mockClear();
  fetchMock.mockImplementation(async () => fetchRes(404));
  dnsLookup.mockClear();
  dnsLookup.mockImplementation(async () => [{ address: '93.184.216.34', family: 4 }]);
  mockCreateApp.mockClear();
  mockPlainFetch.mockClear();
});

describe('truncationMarker', () => {
  it('is ASCII-only and reports the window plus the next offset to continue', () => {
    const marker = truncationMarker({ offset: 0, extractedChars: CAP, originalChars: 90_000 });
    expect(marker).toBe(
      '\n\n[web_fetch: showing chars 0-50000 of ~90000. More content remains - ' +
        'call web_fetch again with the same url and offset=50000 to continue.]'
    );
    // Public repo: source strings must be plain ASCII (no em-dash / smart quotes).
    expect([...marker].every(ch => ch.charCodeAt(0) < 128)).toBe(true);
  });

  it('reports the correct next offset for a mid-document chunk', () => {
    const marker = truncationMarker({ offset: CAP, extractedChars: CAP, originalChars: 200_000 });
    expect(marker).toContain('showing chars 50000-100000 of ~200000');
    expect(marker).toContain('offset=100000 to continue');
  });

  it('appends an llms.txt hint when one is advertised', () => {
    const marker = truncationMarker({
      offset: 0,
      extractedChars: CAP,
      originalChars: 200_000,
      llmsTxtUrl: 'https://example.com/llms-full.txt',
    });
    expect(marker).toContain('https://example.com/llms-full.txt');
    expect([...marker].every(ch => ch.charCodeAt(0) < 128)).toBe(true);
  });
});

describe('webFetchBody', () => {
  it('returns a continuation marker when more content remains', () => {
    const body = webFetchBody({
      markdown: 'x'.repeat(CAP),
      extractedChars: CAP,
      originalChars: 120_000,
      offset: 0,
      truncated: true,
      cap: CAP,
      durationMs: 1,
    });
    expect(body.endsWith(truncationMarker({ offset: 0, extractedChars: CAP, originalChars: 120_000 }))).toBe(true);
  });

  it('returns the plain chunk with no marker when nothing remains', () => {
    const body = webFetchBody({
      markdown: 'x'.repeat(10_000),
      extractedChars: 10_000,
      originalChars: 10_000,
      offset: 0,
      truncated: false,
      cap: CAP,
      durationMs: 1,
    });
    expect(body).toBe('x'.repeat(10_000));
  });

  it('returns a beyond-end note when the offset is at or past the end', () => {
    const body = webFetchBody({
      markdown: '',
      extractedChars: 0,
      originalChars: 120_000,
      offset: 120_000,
      truncated: false,
      cap: CAP,
      durationMs: 1,
    });
    expect(body).toBe(
      '[web_fetch: offset 120000 is at or beyond the end of the content (~120000 chars); nothing further to read.]'
    );
  });
});

describe('firecrawlFetch truncation boundary', () => {
  it.each([
    { label: '10K (well under cap)', size: 10_000, truncated: false },
    { label: '49999 (just under cap)', size: 49_999, truncated: false },
    { label: '50000 (exactly at cap)', size: 50_000, truncated: false },
    { label: '51000 (just over cap)', size: 51_000, truncated: true },
    { label: '200K (far over cap)', size: 200_000, truncated: true },
  ])('$label -> truncated=$truncated', async ({ size, truncated }) => {
    scrapeMarkdown = 'x'.repeat(size);
    const res = await firecrawlFetch(adapters, 'https://example.com/doc');

    expect(res.originalChars).toBe(size);
    expect(res.offset).toBe(0);
    expect(res.truncated).toBe(truncated);
    expect(res.cap).toBe(CAP);
    expect(res.extractedChars).toBe(Math.min(size, CAP));
    expect(res.markdown.length).toBe(Math.min(size, CAP));
    expect(res.durationMs).toBeGreaterThanOrEqual(0);
  });
});

describe('firecrawlFetch offset continuation', () => {
  // A 120K doc pages into 50K + 50K + 20K chunks.
  it.each([
    { label: 'first chunk', offset: 0, expectedLen: CAP, truncated: true },
    { label: 'middle chunk', offset: CAP, expectedLen: CAP, truncated: true },
    { label: 'final partial chunk', offset: 100_000, expectedLen: 20_000, truncated: false },
    { label: 'exactly at end', offset: 120_000, expectedLen: 0, truncated: false },
    { label: 'past the end', offset: 500_000, expectedLen: 0, truncated: false },
  ])('$label (offset=$offset)', async ({ offset, expectedLen, truncated }) => {
    scrapeMarkdown = 'x'.repeat(120_000);
    const res = await firecrawlFetch(adapters, 'https://example.com/doc', { offset });

    expect(res.offset).toBe(offset);
    expect(res.originalChars).toBe(120_000);
    expect(res.extractedChars).toBe(expectedLen);
    expect(res.markdown.length).toBe(expectedLen);
    expect(res.truncated).toBe(truncated);
  });

  it('lets the model page through a long document via the tool', async () => {
    scrapeMarkdown = 'x'.repeat(120_000);

    const first = await runTool('https://example.com/doc');
    expect(first.result).toContain('offset=50000 to continue');

    const second = await runTool('https://example.com/doc', 50_000);
    expect(second.result).toContain('offset=100000 to continue');

    const third = await runTool('https://example.com/doc', 100_000);
    expect(third.result).not.toContain('[web_fetch:');
    expect(third.result.length).toBe(20_000);

    const beyond = await runTool('https://example.com/doc', 120_000);
    expect(beyond.result).toContain('nothing further to read');
  });
});

describe('webFetchTool result + citable', () => {
  it('appends the in-band marker and flags the citable when truncated', async () => {
    scrapeMarkdown = 'x'.repeat(200_000);
    const { result, citable } = await runTool();

    const marker = truncationMarker({ offset: 0, extractedChars: CAP, originalChars: 200_000 });
    expect(result.endsWith(marker)).toBe(true);
    expect(result.length).toBe(CAP + marker.length);
    expect(citable.metadata.truncated).toBe(true);
    expect(citable.metadata.originalContentLength).toBe(200_000);
    expect(citable.metadata.contentLength).toBe(CAP);
    expect(citable.metadata.cap).toBe(CAP);
  });

  it('returns clean content with no marker and truncated=false when under the cap', async () => {
    scrapeMarkdown = 'x'.repeat(10_000);
    const { result, citable } = await runTool();

    expect(result).not.toContain('[web_fetch:');
    expect(result.length).toBe(10_000);
    expect(citable.metadata.truncated).toBe(false);
    expect(citable.metadata.originalContentLength).toBe(10_000);
    expect(citable.metadata.contentLength).toBe(10_000);
  });
});

describe('webFetchTool URL provenance', () => {
  function contextWith(provenance: UrlProvenance) {
    return { ...makeContext(vi.fn(async () => {})), urlProvenance: provenance } as ToolContext;
  }

  it('refuses a URL the conversation never contained, without fetching', async () => {
    const provenance = new UrlProvenance();
    provenance.recordText('Please read https://example.com/doc');
    const call = webFetchTool
      .implementation(contextWith(provenance), {})
      .toolFn({ url: 'https://example.com/doc?q=secret' });

    await expect(call).rejects.toSatisfy(
      (err: unknown) => isExpectedToolError(err) && (err as Error).message === URL_NOT_IN_CONVERSATION_MESSAGE
    );
    expect(scrapeUrl).not.toHaveBeenCalled();
  });

  it('fetches a URL the conversation contained', async () => {
    scrapeMarkdown = 'page';
    const provenance = new UrlProvenance();
    provenance.recordText('Please read https://example.com/doc.');
    const result = await webFetchTool
      .implementation(contextWith(provenance), {})
      .toolFn({ url: 'https://example.com/doc' });

    expect(result).toContain('page');
    expect(scrapeUrl).toHaveBeenCalledTimes(1);
  });
});

describe('firecrawlFetch provider refusals', () => {
  const unsupportedSite = () =>
    new SdkError(
      'Failed to scrape URL. Status code: 403. Error: We apologize for the inconvenience but we do not support this site.',
      403
    );

  it('rethrows a Firecrawl 403 as a 422 UnsupportedScrapeTargetError carrying the original', async () => {
    const refusal = unsupportedSite();
    scrapeUrl.mockRejectedValueOnce(refusal);

    const error = await firecrawlFetch(adapters, 'https://www.example.com/post/1').catch((e: unknown) => e);

    expect(error).toBeInstanceOf(UnsupportedScrapeTargetError);
    expect(error).toMatchObject({ statusCode: 422, cause: refusal });
    expect((error as Error).message).toBe(
      "This site can't be fetched: the web scraper does not support www.example.com."
    );
  });

  it.each([401, 402, 429])('leaves a Firecrawl %i as is so it still reports as a server fault', async statusCode => {
    const failure = new SdkError(`Status code: ${statusCode}`, statusCode);
    scrapeUrl.mockRejectedValueOnce(failure);

    await expect(firecrawlFetch(adapters, 'https://example.com/doc')).rejects.toBe(failure);
  });

  it('still gives the web_fetch tool its web_search hint for an unsupported site', async () => {
    scrapeUrl.mockRejectedValueOnce(unsupportedSite());

    const { result } = await runTool('https://www.example.com/post/1');

    expect(result).toContain('This site cannot be accessed by the web scraper');
    expect(result).toContain('web_search');
  });
});

describe('firecrawlFetch unsupported file type', () => {
  // Verbatim from production: Firecrawl answers a favicon URL with a 500 carrying this text.
  const unsupportedFileType = () =>
    new SdkError(
      'Failed to scrape URL. Status code: 500. Error: The URL returned a file type that Firecrawl cannot process: ' +
        'image/vnd.microsoft.icon. Firecrawl supports HTML web pages, PDFs, and common document formats.',
      500
    );

  it('rethrows it as a 422 UnsupportedContentTypeError carrying the original', async () => {
    const refusal = unsupportedFileType();
    scrapeUrl.mockRejectedValueOnce(refusal);

    const error = await firecrawlFetch(adapters, 'https://example.com/favicon.ico').catch((e: unknown) => e);

    expect(error).toBeInstanceOf(UnsupportedContentTypeError);
    expect(error).toMatchObject({ statusCode: 422, cause: refusal });
    expect((error as Error).message).not.toContain('image/vnd.microsoft.icon');
  });

  it('leaves any other Firecrawl 500 as is so it still reports as a server fault', async () => {
    const failure = new SdkError('Failed to scrape URL. Status code: 500. Error: Internal server error', 500);
    scrapeUrl.mockRejectedValueOnce(failure);

    await expect(firecrawlFetch(adapters, 'https://example.com/doc')).rejects.toBe(failure);
  });

  it('gives the web_fetch tool a hint and logs once at warn, not error', async () => {
    scrapeUrl.mockRejectedValueOnce(unsupportedFileType());
    const context = makeContext(vi.fn(async () => {}));

    const result = (await webFetchTool
      .implementation(context, {})
      .toolFn({ url: 'https://example.com/favicon.ico' })) as string;

    expect(result).toContain('file type the scraper cannot read');
    expect(validateWebFetchResult(result)).toEqual({ confidence: 0.1, source: 'deterministic' });
    expect(context.logger.warn).toHaveBeenCalledTimes(1);
    expect(context.logger.warn).toHaveBeenCalledWith(
      'WebFetch unsupported file type',
      expect.objectContaining({
        url: 'https://example.com/favicon.ico',
        cause: expect.stringContaining('image/vnd.microsoft.icon'),
      })
    );
    expect(context.logger.error).not.toHaveBeenCalled();
  });

  it('still gives a Firecrawl 500 that mentions a PDF the PDF-too-large hint', async () => {
    scrapeUrl.mockRejectedValueOnce(
      new SdkError('Failed to scrape URL. Status code: 500. Error: PDF page count timed out', 500)
    );

    const { result } = await runTool('https://example.com/big.pdf');

    expect(result).toContain('This PDF is too large to process via URL');
  });
});

describe('firecrawlFetch page no engine could reach', () => {
  // Production wording (trimmed): every engine Firecrawl tried failed to load the page.
  const allEnginesFailed = () =>
    new SdkError(
      'Failed to scrape URL. Status code: 500. Error: All scraping engines failed to retrieve content from this ' +
        'URL. Engines tried: [fire-engine;chrome-cdp, fire-engine(retry);chrome-cdp]. This usually happens when: ' +
        '(1) The URL is invalid',
      500
    );

  it('rethrows it as a 422 UnreachableScrapeTargetError carrying the original', async () => {
    const failure = allEnginesFailed();
    scrapeUrl.mockRejectedValueOnce(failure);

    const error = await firecrawlFetch(adapters, 'https://example.com/page').catch((e: unknown) => e);

    expect(error).toBeInstanceOf(UnreachableScrapeTargetError);
    expect(error).toMatchObject({ statusCode: 422, cause: failure });
  });

  it('gives the web_fetch tool the unreachable hint and logs once at warn, not error', async () => {
    scrapeUrl.mockRejectedValueOnce(allEnginesFailed());
    const context = makeContext(vi.fn(async () => {}));

    const result = (await webFetchTool
      .implementation(context, {})
      .toolFn({ url: 'https://example.com/page' })) as string;

    expect(result).toContain('The page could not be reached');
    expect(validateWebFetchResult(result)).toEqual({ confidence: 0.1, source: 'deterministic' });
    expect(context.logger.warn).toHaveBeenCalledTimes(1);
    expect(context.logger.warn).toHaveBeenCalledWith(
      'WebFetch page unreachable',
      expect.objectContaining({
        url: 'https://example.com/page',
        cause: expect.stringContaining('All scraping engines failed'),
      })
    );
    expect(context.logger.error).not.toHaveBeenCalled();
  });

  it('maps it for a PDF URL too and reports the page as unreachable', async () => {
    scrapeUrl.mockRejectedValueOnce(allEnginesFailed());
    const statusUpdate = vi.fn(async () => {});
    const context = makeContext(statusUpdate);

    const result = (await webFetchTool
      .implementation(context, {})
      .toolFn({ url: 'https://example.com/report.pdf' })) as string;

    expect(result).toContain('The page could not be reached');
    expect(statusUpdate).toHaveBeenCalledWith({}, 'WebFetch: page unreachable');
    expect(context.logger.error).not.toHaveBeenCalled();
  });

  it('keeps a Firecrawl auth failure at error', async () => {
    const failure = new SdkError('Unauthorized: Invalid token', 401);
    scrapeUrl.mockRejectedValueOnce(failure);
    const context = makeContext(vi.fn(async () => {}));

    await expect(webFetchTool.implementation(context, {}).toolFn({ url: 'https://example.com/page' })).rejects.toBe(
      failure
    );
    expect(context.logger.error).toHaveBeenCalledTimes(1);
  });
});

describe('firecrawlFetch with no scrape result', () => {
  it('fails with the generic fetch error when the client resolves nothing', async () => {
    scrapeUrl.mockResolvedValueOnce(undefined as never);

    await expect(firecrawlFetch(adapters, 'https://example.com/page')).rejects.toThrow(
      'Failed to fetch content from URL: Unknown error'
    );
  });
});

describe('firecrawlFetch scrape failure reported by Firecrawl with a SCRAPE_* code', () => {
  // v2 answers HTTP 200 with success:false and a code; firecrawl-js throws it as an SdkError with status 200.
  const dnsFailure = () =>
    new SdkError('DNS resolution failed for hostname "nope.example.org".', 200, 'SCRAPE_DNS_RESOLUTION_ERROR');

  it('rethrows it as a 422 UnreachableScrapeTargetError carrying the original', async () => {
    const failure = dnsFailure();
    scrapeUrl.mockRejectedValueOnce(failure);

    const error = await firecrawlFetch(adapters, 'https://example.com/page').catch((e: unknown) => e);

    expect(error).toBeInstanceOf(UnreachableScrapeTargetError);
    expect(error).toMatchObject({ statusCode: 422, cause: failure });
  });

  it('matches on the code, not the message text', async () => {
    scrapeUrl.mockRejectedValueOnce(new SdkError('something unrelated', 200, 'SCRAPE_ALL_ENGINES_FAILED'));

    const error = await firecrawlFetch(adapters, 'https://example.com/page').catch((e: unknown) => e);

    expect(error).toBeInstanceOf(UnreachableScrapeTargetError);
  });

  it('leaves a Firecrawl error with any other code unchanged', async () => {
    const failure = new SdkError('Insufficient credits', 200, 'INSUFFICIENT_CREDITS');
    scrapeUrl.mockRejectedValueOnce(failure);

    const error = await firecrawlFetch(adapters, 'https://example.com/page').catch((e: unknown) => e);

    expect(error).toBe(failure);
  });

  it('gives the web_fetch tool the unreachable hint and logs once at warn, not error', async () => {
    scrapeUrl.mockRejectedValueOnce(dnsFailure());
    const context = makeContext(vi.fn(async () => {}));

    const result = (await webFetchTool
      .implementation(context, {})
      .toolFn({ url: 'https://example.com/page' })) as string;

    expect(result).toContain('The page could not be reached');
    expect(context.logger.warn).toHaveBeenCalledTimes(1);
    expect(context.logger.error).not.toHaveBeenCalled();
  });
});

describe('web_fetch Firecrawl scrape timeout', () => {
  it('tells the agent the page timed out, not that the site is down or blocks bots', async () => {
    scrapeUrl.mockRejectedValueOnce(new SdkError('Scrape timed out', 408, 'SCRAPE_TIMEOUT'));
    const context = makeContext(vi.fn(async () => {}));

    const result = (await webFetchTool
      .implementation(context, {})
      .toolFn({ url: 'https://example.com/page' })) as string;

    expect(result).toContain('timed out before loading');
    expect(result).not.toContain('could not be reached');
    expect(result).not.toContain('block automated access');
  });

  it('treats a SCRAPE_TIMEOUT code answered with a non-408 status as a timeout', async () => {
    scrapeUrl.mockRejectedValueOnce(new SdkError('Scrape timed out', 200, 'SCRAPE_TIMEOUT'));
    const context = makeContext(vi.fn(async () => {}));

    const result = (await webFetchTool
      .implementation(context, {})
      .toolFn({ url: 'https://example.com/page' })) as string;

    expect(result).toContain('timed out before loading');
    expect(result).not.toContain('could not be reached');
  });

  it('firecrawlFetch rethrows the timeout unchanged instead of as an unreachable-target error', async () => {
    const timeout = new SdkError('Scrape timed out', 408, 'SCRAPE_TIMEOUT');
    scrapeUrl.mockRejectedValueOnce(timeout);

    const error = await firecrawlFetch(adapters, 'https://example.com/page').catch((e: unknown) => e);

    expect(error).toBe(timeout);
  });
});

describe('web_fetch Firecrawl 400', () => {
  it('says the URL was rejected instead of blaming the site for needing browser features', async () => {
    scrapeUrl.mockRejectedValueOnce(
      new SdkError('URL must have a valid top-level domain or be an IP address', 400, 'BAD_REQUEST')
    );
    const context = makeContext(vi.fn(async () => {}));

    const result = (await webFetchTool
      .implementation(context, {})
      .toolFn({ url: 'https://example.com/page' })) as string;

    expect(result).toContain('rejected it as invalid or unsupported');
    expect(result).not.toContain('advanced browser');
  });
});

describe('firecrawlFetch provider that gave no response', () => {
  // A request that got no response at all: firecrawl-js sets no HTTP status, only the axios error code.
  const noResponse = () =>
    new SdkError(
      'No response received while trying to scrape URL. This may be a network error or the server is unreachable.',
      undefined,
      'ECONNABORTED'
    );

  it('rethrows it as a 502 ScrapeProviderUnreachableError that is expected and names no provider', async () => {
    const failure = noResponse();
    scrapeUrl.mockRejectedValueOnce(failure);

    const error = await firecrawlFetch(adapters, 'https://example.com/page').catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ScrapeProviderUnreachableError);
    expect(error).toMatchObject({ statusCode: 502, expected: true, cause: failure });
    expect((error as Error).message).not.toMatch(/firecrawl|scrape URL|network error/i);
  });

  it('leaves a provider error that carries a real status unchanged', async () => {
    const failure = new SdkError('Failed to scrape URL. Status code: 500. Error: boom', 500);
    scrapeUrl.mockRejectedValueOnce(failure);

    const error = await firecrawlFetch(adapters, 'https://example.com/page').catch((e: unknown) => e);

    expect(error).toBe(failure);
  });

  it('gives the web_fetch tool the unreachable hint and logs once at warn, not error', async () => {
    scrapeUrl.mockRejectedValueOnce(noResponse());
    const context = makeContext(vi.fn(async () => {}));

    const result = (await webFetchTool
      .implementation(context, {})
      .toolFn({ url: 'https://example.com/page' })) as string;

    expect(result).toContain('The page could not be reached');
    expect(context.logger.warn).toHaveBeenCalledTimes(1);
    expect(context.logger.error).not.toHaveBeenCalled();
  });
});

describe('firecrawlFetch target page that answers with a client error', () => {
  // Firecrawl v2 reports the target page's own status as metadata.statusCode on a successful scrape.
  const targetAnswers = (statusCode: number, markdown = '') =>
    scrapeUrl.mockResolvedValueOnce({ markdown, metadata: { statusCode } } as never);

  it.each([404, 410, 451])('throws a 422 TargetPageUnavailableError, expected, for a target %i', async status => {
    targetAnswers(status);

    const error = await firecrawlFetch(adapters, 'https://example.com/page').catch((e: unknown) => e);

    expect(error).toBeInstanceOf(TargetPageUnavailableError);
    expect(error).toMatchObject({ statusCode: 422, expected: true, targetStatusCode: status });
    expect((error as Error).message).toContain(`HTTP ${status}`);
  });

  it('treats a 404 as unavailable even when the error page has body text', async () => {
    targetAnswers(404, 'Sorry, we could not find that page.');

    const error = await firecrawlFetch(adapters, 'https://example.com/page').catch((e: unknown) => e);

    expect(error).toBeInstanceOf(TargetPageUnavailableError);
  });

  it('returns the content of a page that answers 200', async () => {
    targetAnswers(200, 'x'.repeat(100));

    const result = await firecrawlFetch(adapters, 'https://example.com/page');

    expect(result.markdown).toBe('x'.repeat(100));
  });

  it.each([400, 401, 403, 408, 429])(
    'does not read a target %i as an unavailable page when it has no content',
    async status => {
      targetAnswers(status);

      const error = await firecrawlFetch(adapters, 'https://example.com/page').catch((e: unknown) => e);

      expect(error).not.toBeInstanceOf(TargetPageUnavailableError);
    }
  );

  describe('an error from Firecrawl itself', () => {
    it('does not read a retired-endpoint 410 as the site answering 410', async () => {
      const failure = new SdkError('/v1/scrape is deprecated. Use /v2/scrape instead.', 410, 'ENDPOINT_REMOVED');
      scrapeUrl.mockRejectedValueOnce(failure);

      const error = await firecrawlFetch(adapters, 'https://example.com/page').catch((e: unknown) => e);

      expect(error).toBe(failure);
      expect(error).not.toBeInstanceOf(TargetPageUnavailableError);
    });

    it.each([401, 402, 429])('leaves a provider %i, which is ours, unchanged', async status => {
      const failure = new SdkError('provider says no', status);
      scrapeUrl.mockRejectedValueOnce(failure);

      const error = await firecrawlFetch(adapters, 'https://example.com/page').catch((e: unknown) => e);

      expect(error).toBe(failure);
    });

    it.each([404, 410, 451])('never reads a thrown provider %i as the target status', async status => {
      const failure = new SdkError('provider error', status);
      scrapeUrl.mockRejectedValueOnce(failure);

      const error = await firecrawlFetch(adapters, 'https://example.com/page').catch((e: unknown) => e);

      expect(error).toBe(failure);
    });
  });

  it('gives the web_fetch tool a readable message and logs once at warn, not error', async () => {
    targetAnswers(410);
    const context = makeContext(vi.fn(async () => {}));

    const result = (await webFetchTool
      .implementation(context, {})
      .toolFn({ url: 'https://example.com/page' })) as string;

    expect(result).toContain('HTTP 410');
    expect(validateWebFetchResult(result)).toEqual({ confidence: 0.1, source: 'deterministic' });
    expect(context.logger.warn).toHaveBeenCalledTimes(1);
    expect(context.logger.warn).toHaveBeenCalledWith(
      'WebFetch target page unavailable',
      expect.objectContaining({ url: 'https://example.com/page', statusCode: 410 })
    );
    expect(context.logger.error).not.toHaveBeenCalled();
  });
});

describe('firecrawlFetch llms.txt probe', () => {
  const bigDoc = () => {
    scrapeMarkdown = 'x'.repeat(200_000);
  };

  it('prefers /llms-full.txt when both are advertised', async () => {
    bigDoc();
    fetchMock.mockImplementation(async () => fetchRes(200));
    const res = await firecrawlFetch(adapters, 'https://example.com/docs/page');
    expect(res.llmsTxtUrl).toBe('https://example.com/llms-full.txt');
  });

  it('falls back to /llms.txt when only the index is advertised', async () => {
    bigDoc();
    fetchMock.mockImplementation(async (url: string) =>
      String(url).endsWith('/llms.txt') ? fetchRes(200) : fetchRes(404)
    );
    const res = await firecrawlFetch(adapters, 'https://example.com/docs/page');
    expect(res.llmsTxtUrl).toBe('https://example.com/llms.txt');
  });

  it('surfaces the hint in the model-facing marker', async () => {
    bigDoc();
    fetchMock.mockImplementation(async (url: string) =>
      String(url).endsWith('/llms-full.txt') ? fetchRes(200) : fetchRes(404)
    );
    const { result } = await runTool('https://example.com/docs/page');
    expect(result).toContain('https://example.com/llms-full.txt');
  });

  it('adds no hint when nothing is advertised', async () => {
    bigDoc();
    fetchMock.mockImplementation(async () => fetchRes(404));
    const res = await firecrawlFetch(adapters, 'https://example.com/docs/page');
    expect(res.llmsTxtUrl).toBeUndefined();
  });

  it('ignores an SPA catch-all that answers 200 with HTML', async () => {
    bigDoc();
    fetchMock.mockImplementation(async () => fetchRes(200, 'text/html; charset=utf-8'));
    const res = await firecrawlFetch(adapters, 'https://example.com/docs/page');
    expect(res.llmsTxtUrl).toBeUndefined();
  });

  it('never fails the fetch when the probe throws', async () => {
    bigDoc();
    fetchMock.mockImplementation(async () => {
      throw new Error('network down');
    });
    const res = await firecrawlFetch(adapters, 'https://example.com/docs/page');
    expect(res.llmsTxtUrl).toBeUndefined();
    expect(res.extractedChars).toBe(CAP);
  });

  it('does not probe when the fetch is not truncated', async () => {
    scrapeMarkdown = 'x'.repeat(10_000);
    await firecrawlFetch(adapters, 'https://example.com/docs/page');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not re-probe on a continuation call (offset > 0)', async () => {
    bigDoc();
    fetchMock.mockImplementation(async () => fetchRes(200));
    const res = await firecrawlFetch(adapters, 'https://example.com/docs/page', { offset: CAP });
    expect(res.truncated).toBe(true); // still more to read, but we are already paging
    expect(res.llmsTxtUrl).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not probe when the caller opts out (llmsTxtHint: false)', async () => {
    bigDoc();
    fetchMock.mockImplementation(async () => fetchRes(200));
    const res = await firecrawlFetch(adapters, 'https://example.com/docs/page', { llmsTxtHint: false });
    expect(res.truncated).toBe(true);
    expect(res.llmsTxtUrl).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('probes when llmsTxtHint is passed as true (same as unset)', async () => {
    bigDoc();
    fetchMock.mockImplementation(async () => fetchRes(200));
    const res = await firecrawlFetch(adapters, 'https://example.com/docs/page', { llmsTxtHint: true });
    expect(res.llmsTxtUrl).toBe('https://example.com/llms-full.txt');
  });

  it('does not probe on the keyless plain-fetch path when the caller opts out', async () => {
    mockCreateApp.mockReturnValueOnce(null);
    mockPlainFetch.mockResolvedValueOnce({ markdown: 'y'.repeat(120_000), title: 'Big' });
    fetchMock.mockImplementation(async () => fetchRes(200));
    const res = await firecrawlFetch(adapters, 'https://example.com/doc', { llmsTxtHint: false });
    expect(res.truncated).toBe(true);
    expect(res.llmsTxtUrl).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('probes on the keyless plain-fetch path by default', async () => {
    mockCreateApp.mockReturnValueOnce(null);
    mockPlainFetch.mockResolvedValueOnce({ markdown: 'y'.repeat(120_000), title: 'Big' });
    fetchMock.mockImplementation(async () => fetchRes(200));
    const res = await firecrawlFetch(adapters, 'https://example.com/doc');
    expect(res.llmsTxtUrl).toBe('https://example.com/llms-full.txt');
  });

  it('refuses, without probing, when the origin is a literal private host', async () => {
    bigDoc();
    fetchMock.mockImplementation(async () => fetchRes(200));
    await expect(firecrawlFetch(adapters, 'http://169.254.169.254/latest/meta-data/')).rejects.toThrow(
      /Refusing to fetch/
    );
    expect(fetchMock).not.toHaveBeenCalled(); // rejected before any network call
  });

  it('refuses, without probing, when the origin resolves to a private address', async () => {
    bigDoc();
    dnsLookup.mockImplementation(async () => [{ address: '10.1.2.3', family: 4 }]);
    fetchMock.mockImplementation(async () => fetchRes(200));
    await expect(firecrawlFetch(adapters, 'https://rebind.example.com/docs/page')).rejects.toThrow(/Refusing to fetch/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('firecrawlFetch SSRF guard', () => {
  it('never hands a private address to Firecrawl (a self-hosted instance would fetch it internally)', async () => {
    await expect(firecrawlFetch(adapters, 'http://10.0.0.5/admin')).rejects.toThrow(/Refusing to fetch/);
    expect(scrapeUrl).not.toHaveBeenCalled();
  });

  it('never hands a hostname resolving to a private address to Firecrawl', async () => {
    dnsLookup.mockImplementation(async () => [{ address: '169.254.169.254', family: 4 }]);
    await expect(firecrawlFetch(adapters, 'https://metadata.example.com/')).rejects.toThrow(/Refusing to fetch/);
    expect(scrapeUrl).not.toHaveBeenCalled();
  });

  it('refuses before choosing a backend, so neither Firecrawl nor the plain-fetch fallback is reached', async () => {
    await expect(firecrawlFetch(adapters, 'http://127.0.0.1:8080/')).rejects.toThrow(/Refusing to fetch/);
    expect(mockCreateApp).not.toHaveBeenCalled();
    expect(mockPlainFetch).not.toHaveBeenCalled();
  });

  it('keeps a transient DNS failure retryable, unlike a private-target refusal', async () => {
    dnsLookup.mockImplementation(async () => {
      throw new Error('getaddrinfo EAI_AGAIN flaky.example.com');
    });
    const error = await firecrawlFetch(adapters, 'https://flaky.example.com/').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(UnsafeScrapeTargetError);
    expect(mockCreateApp).not.toHaveBeenCalled();
  });
});

describe('firecrawlFetch input hardening', () => {
  it('coerces a non-finite offset to 0 instead of returning a silent empty string', async () => {
    scrapeMarkdown = 'x'.repeat(200_000);
    // Simulates the unvalidated tool/CLI path passing offset:"abc".
    const res = await firecrawlFetch(adapters, 'https://example.com/doc', {
      offset: 'abc' as unknown as number,
    });
    expect(res.offset).toBe(0);
    expect(res.extractedChars).toBe(CAP);
    expect(res.truncated).toBe(true);
  });

  it('does not split a surrogate pair at the window boundary', async () => {
    // Emoji (U+1F600) is a surrogate pair; place one so the raw cap would land between its halves.
    scrapeMarkdown = 'a'.repeat(CAP - 1) + '\u{1F600}' + 'b'.repeat(10_000);
    const res = await firecrawlFetch(adapters, 'https://example.com/doc');
    // The window shrank by one to exclude the lone high surrogate.
    expect(res.extractedChars).toBe(CAP - 1);
    const lastCode = res.markdown.charCodeAt(res.markdown.length - 1);
    expect(lastCode >= 0xd800 && lastCode <= 0xdbff).toBe(false);
    // The full pair starts the next chunk intact.
    const next = await firecrawlFetch(adapters, 'https://example.com/doc', { offset: res.offset + res.extractedChars });
    expect(next.markdown.startsWith('\u{1F600}')).toBe(true);
  });
});

// End-to-end boundary corpus: tool result marker <-> citable metadata <-> telemetry rollup
// stay consistent across the cap boundary (issue #452; continuation semantics in #497).
describe('web_fetch truncation boundary corpus (marker + citable + telemetry)', () => {
  it.each([
    { size: 10_000, truncated: false },
    { size: 49_999, truncated: false },
    { size: 50_000, truncated: false },
    { size: 51_000, truncated: true },
    { size: 200_000, truncated: true },
  ])('$size chars -> truncated=$truncated everywhere', async ({ size, truncated }) => {
    scrapeMarkdown = 'x'.repeat(size);
    const { result, citable } = await runTool(`https://example.com/${size}`);

    // Model-facing result carries the continuation marker only when truncated.
    expect(result.includes('[web_fetch:')).toBe(truncated);
    // Citable metadata reflects the same truncation state and post-cap length.
    expect(citable.metadata.truncated).toBe(truncated);
    expect(citable.metadata.contentLength).toBe(Math.min(size, CAP));

    // Telemetry rollup derived from that citable agrees.
    const telemetry = aggregateWebFetchContentTelemetry([citable]);
    expect(telemetry.truncatedInvocationCount).toBe(truncated ? 1 : 0);
    expect(telemetry.maxExtractedChars).toBe(Math.min(size, CAP));
    expect(telemetry.totalExtractedChars).toBe(Math.min(size, CAP));
  });
});

describe('firecrawlFetch Firecrawl config threading', () => {
  it('constructs the Firecrawl app from the resolved apiKey and apiUrl', async () => {
    scrapeMarkdown = 'x'.repeat(100);
    const threadedAdapters = {
      db: {
        adminSettings: {
          findBySettingName: async (name: string) =>
            name === 'FirecrawlApiKey'
              ? { settingValue: 'fc-key' }
              : name === 'FirecrawlApiUrl'
                ? { settingValue: 'https://firecrawl.local' }
                : null,
        },
      },
    } as unknown as Parameters<typeof firecrawlFetch>[0];

    await firecrawlFetch(threadedAdapters, 'https://example.com/doc');
    expect(mockCreateApp).toHaveBeenCalledWith({ apiKey: 'fc-key', apiUrl: 'https://firecrawl.local' });
  });
});

describe('firecrawlFetch onlyMainContent', () => {
  // The params object scrapeUrl was called with on the nth call.
  const paramsOfCall = (n: number) => (scrapeUrl.mock.calls[n] as unknown[])[1];

  it("leaves Firecrawl's default in place when the caller does not set it", async () => {
    scrapeMarkdown = 'x'.repeat(100);
    await firecrawlFetch(adapters, 'https://example.com/doc');
    // Assert the key is absent rather than not.objectContaining, which also passes for an explicit
    // onlyMainContent: undefined - not the same thing to send Firecrawl as omitting the key.
    expect(paramsOfCall(0)).not.toHaveProperty('onlyMainContent');
  });

  it('passes onlyMainContent: false through so headers, navs and footers are kept', async () => {
    scrapeMarkdown = 'x'.repeat(100);
    await firecrawlFetch(adapters, 'https://example.com/doc', { onlyMainContent: false });
    expect(scrapeUrl).toHaveBeenCalledWith(
      'https://example.com/doc',
      expect.objectContaining({ onlyMainContent: false })
    );
  });

  it('keeps the option on the PDF path too', async () => {
    scrapeMarkdown = 'x'.repeat(100);
    await firecrawlFetch(adapters, 'https://example.com/doc.pdf', { onlyMainContent: false });
    expect(scrapeUrl).toHaveBeenCalledWith(
      'https://example.com/doc.pdf',
      expect.objectContaining({ onlyMainContent: false })
    );
  });
});

describe('firecrawlFetch fresh', () => {
  // The params object scrapeUrl was called with on the nth call.
  const paramsOfCall = (n: number) => (scrapeUrl.mock.calls[n] as unknown[])[1];

  it('leaves the params unchanged when the caller does not set it', async () => {
    scrapeMarkdown = 'x'.repeat(100);
    await firecrawlFetch(adapters, 'https://example.com/doc');
    expect(paramsOfCall(0)).not.toHaveProperty('maxAge');
    expect(paramsOfCall(0)).not.toHaveProperty('storeInCache');
  });

  it('adds maxAge: 0 and storeInCache: false when set', async () => {
    scrapeMarkdown = 'x'.repeat(100);
    await firecrawlFetch(adapters, 'https://example.com/doc', { fresh: true });
    expect(scrapeUrl).toHaveBeenCalledWith(
      'https://example.com/doc',
      expect.objectContaining({ maxAge: 0, storeInCache: false })
    );
  });
});

describe('firecrawlFetch screenshot', () => {
  // The params object scrapeUrl was called with on the nth call.
  const paramsOfCall = (n: number) => (scrapeUrl.mock.calls[n] as unknown[])[1];
  const SHOT = 'https://storage.example.com/shot.png';
  const withShot = () => scrapeUrl.mockResolvedValueOnce({ markdown: 'x'.repeat(100), screenshot: SHOT } as never);

  it('sends exactly the same params and returns no screenshot key when not asked', async () => {
    scrapeMarkdown = 'x'.repeat(100);
    // Even if Firecrawl volunteered one, a caller that did not ask never sees it.
    scrapeUrl.mockResolvedValueOnce({ markdown: scrapeMarkdown, screenshot: SHOT } as never);
    const res = await firecrawlFetch(adapters, 'https://example.com/doc');
    expect(paramsOfCall(0)).toEqual({
      formats: ['markdown'],
      timeout: 60_000,
      waitFor: 1000,
    });
    expect(res).not.toHaveProperty('screenshot');
    expect(Object.keys(res).sort()).toEqual(
      [
        'cap',
        'durationMs',
        'extractedChars',
        'llmsTxtUrl',
        'markdown',
        'offset',
        'originalChars',
        'title',
        'truncated',
      ].sort()
    );
  });

  it('screenshot: false and mobile alone change nothing', async () => {
    scrapeMarkdown = 'x'.repeat(100);
    await firecrawlFetch(adapters, 'https://example.com/doc', { screenshot: false, mobile: true });
    expect(paramsOfCall(0)).toEqual({
      formats: ['markdown'],
      timeout: 60_000,
      waitFor: 1000,
    });
  });

  it('asks for the viewport screenshot (not full page) on desktop and returns it', async () => {
    withShot();
    const res = await firecrawlFetch(adapters, 'https://example.com/doc', { screenshot: true });
    expect(paramsOfCall(0)).toEqual({
      formats: ['markdown', 'screenshot'],
      timeout: 60_000,
      waitFor: 1000,
    });
    expect(paramsOfCall(0)).not.toHaveProperty('mobile');
    expect(res.screenshot).toBe(SHOT);
  });

  it('adds mobile: true for a phone screenshot and returns it', async () => {
    withShot();
    const res = await firecrawlFetch(adapters, 'https://example.com/doc', { screenshot: true, mobile: true });
    expect(paramsOfCall(0)).toMatchObject({ formats: ['markdown', 'screenshot'], mobile: true });
    expect(res.screenshot).toBe(SHOT);
  });

  it('has no screenshot field when Firecrawl returns none', async () => {
    scrapeMarkdown = 'x'.repeat(100);
    const res = await firecrawlFetch(adapters, 'https://example.com/doc', { screenshot: true });
    expect(res).not.toHaveProperty('screenshot');
  });

  it('never asks for a screenshot of a PDF', async () => {
    scrapeMarkdown = 'x'.repeat(100);
    const res = await firecrawlFetch(adapters, 'https://example.com/doc.pdf', { screenshot: true, mobile: true });
    expect(paramsOfCall(0)).toEqual({ formats: ['markdown'], timeout: 90_000 });
    expect(res).not.toHaveProperty('screenshot');
  });

  it('gives the keyless plain-fetch fallback no screenshot', async () => {
    mockCreateApp.mockReturnValueOnce(null);
    const res = await firecrawlFetch(adapters, 'https://example.com/doc', { screenshot: true });
    expect(res).not.toHaveProperty('screenshot');
  });
});

describe('firecrawlFetch keyless plain-fetch fallback', () => {
  it('falls back to plainFetchScrape when Firecrawl is not configured', async () => {
    mockCreateApp.mockReturnValueOnce(null);
    const res = await firecrawlFetch(adapters, 'https://example.com/doc');

    expect(mockPlainFetch).toHaveBeenCalledWith(
      'https://example.com/doc',
      expect.objectContaining({ timeoutMs: expect.any(Number) })
    );
    expect(scrapeUrl).not.toHaveBeenCalled();
    expect(res.markdown).toBe('plain-markdown-content');
    expect(res.title).toBe('Plain Title');
    expect(res.truncated).toBe(false);
  });

  it('applies the same windowing to the plain-fetch result (truncates past the cap)', async () => {
    mockCreateApp.mockReturnValueOnce(null);
    mockPlainFetch.mockResolvedValueOnce({ markdown: 'y'.repeat(120_000), title: 'Big' });

    const res = await firecrawlFetch(adapters, 'https://example.com/doc');

    expect(res.originalChars).toBe(120_000);
    expect(res.extractedChars).toBe(CAP);
    expect(res.truncated).toBe(true);
  });

  // A blocked redirect (redirect:'error') surfaces as TypeError('fetch failed') whose cause names
  // the redirect - the tool must match the cause and degrade to the friendly web_search hint rather
  // than rethrowing a hard error the agent cannot recover from.
  it('degrades a blocked-redirect fetch to the friendly web_search message', async () => {
    mockCreateApp.mockReturnValueOnce(null);
    const redirectError = new TypeError('fetch failed');
    (redirectError as { cause?: unknown }).cause = new Error('unexpected redirect');
    mockPlainFetch.mockRejectedValueOnce(redirectError);

    const { result } = await runTool('https://example.com/doc');
    expect(result).toContain('web_search');
  });

  it('still rethrows an unexpected keyless error with no matching pattern/cause', async () => {
    mockCreateApp.mockReturnValueOnce(null);
    mockPlainFetch.mockRejectedValueOnce(new Error('totally unexpected parse failure'));

    await expect(runTool('https://example.com/doc')).rejects.toThrow('totally unexpected parse failure');
  });
});

describe('web_fetch on a page with no extractable content', () => {
  async function runWithLogger(url = 'https://example.com/empty') {
    const context = makeContext(vi.fn(async () => {}));
    const result = await webFetchTool.implementation(context, {}).toolFn({ url });
    return { result: result as string, logger: context.logger as unknown as Record<string, ReturnType<typeof vi.fn>> };
  }

  it('throws a 422 NoExtractableContentError when Firecrawl returns no markdown', async () => {
    scrapeMarkdown = '';

    const error = await firecrawlFetch(adapters, 'https://example.com/empty').catch((e: unknown) => e);

    expect(error).toBeInstanceOf(NoExtractableContentError);
    expect(error).toMatchObject({ statusCode: 422, message: 'No content could be extracted from the URL' });
  });

  it.each([
    ['Firecrawl', () => (scrapeMarkdown = '')],
    [
      'the keyless plain fetch',
      () => {
        mockCreateApp.mockReturnValueOnce(null);
        mockPlainFetch.mockRejectedValueOnce(new NoExtractableContentError());
      },
    ],
  ])('returns a hint to the model and logs once at warn via %s', async (_label, arrange) => {
    arrange();

    const { result, logger } = await runWithLogger();

    expect(result).toContain('No readable content could be extracted from this page');
    expect(result).toContain('web_search');
    expect(validateWebFetchResult(result)).toEqual({ confidence: 0.1, source: 'deterministic' });
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith('WebFetch no extractable content', { url: 'https://example.com/empty' });
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('still logs a Firecrawl auth failure at error and rethrows it', async () => {
    const failure = new SdkError('Status code: 401', 401);
    scrapeUrl.mockRejectedValueOnce(failure);

    const context = makeContext(vi.fn(async () => {}));
    await expect(webFetchTool.implementation(context, {}).toolFn({ url: 'https://example.com/doc' })).rejects.toBe(
      failure
    );
    expect(context.logger.error).toHaveBeenCalledWith('WebFetch error:', failure);
  });
});

describe('web_fetch turn-wide citation numbering', () => {
  async function runNumbered(numberCitables?: ToolContext['numberCitables']) {
    scrapeMarkdown = 'page body';
    const citables: CitableSource[] = [];
    const statusUpdate = vi.fn(async (q: Parameters<ToolContext['statusUpdate']>[0]) => {
      const emitted = q?.promptMeta?.citables as CitableSource[] | undefined;
      if (emitted) citables.push(...emitted);
    });
    const context = { ...makeContext(statusUpdate), numberCitables } as ToolContext;
    const result = await webFetchTool.implementation(context, {}).toolFn({ url: 'https://example.com/doc' });
    return { result: result as string, citables };
  }

  it('leads the page with its turn number and ships the numbered citable', async () => {
    const stamp: NonNullable<ToolContext['numberCitables']> = citables =>
      citables.map((citable, position) => ({
        ...citable,
        metadata: { ...citable.metadata, citationIndex: position + 3 },
      }));

    const { result, citables } = await runNumbered(stamp);

    expect(result.startsWith('This page is source [3].')).toBe(true);
    expect(result).toContain('page body');
    expect(citables).toHaveLength(1);
    expect(citables[0].metadata?.citationIndex).toBe(3);
  });

  it.each([
    ['numberCitables returns undefined', vi.fn(() => undefined)],
    ['numberCitables is absent', undefined],
  ])('leaves the output unnumbered when %s', async (_label, numberCitables) => {
    const { result, citables } = await runNumbered(numberCitables);

    expect(result).not.toContain('[3]');
    expect(result).not.toContain('This page is source');
    expect(citables[0].metadata?.citationIndex).toBeUndefined();
  });
});

describe('validateWebFetchResult', () => {
  it.each([400, 403, 408, 502, 503, 504])('scores the message for a Firecrawl %i as a failure', async statusCode => {
    scrapeUrl.mockRejectedValueOnce(new SdkError(`Status code: ${statusCode}`, statusCode));

    const { result } = await runTool();

    expect(validateWebFetchResult(result)).toEqual({ confidence: 0.1, source: 'deterministic' });
  });

  it('scores the PDF-too-large message as a failure', async () => {
    scrapeUrl.mockRejectedValueOnce(new SdkError('PDF page count timed out', 500));

    const { result } = await runTool('https://example.com/report.pdf');

    expect(validateWebFetchResult(result)).toEqual({ confidence: 0.1, source: 'deterministic' });
  });

  it('scores the unreachable-page message as a failure', async () => {
    scrapeUrl.mockRejectedValueOnce(new Error('socket hang up'));

    const { result } = await runTool();

    expect(validateWebFetchResult(result)).toEqual({ confidence: 0.1, source: 'deterministic' });
  });

  it('has no opinion on a fetched page', async () => {
    scrapeMarkdown = '# A real page';

    const { result } = await runTool();

    expect(validateWebFetchResult(result)).toBeUndefined();
  });
});

describe('web_fetch expected upstream failures', () => {
  it.each([new SdkError('Upstream scraper failure', 500), new RefusedFetchTargetError('Refusing to fetch target')])(
    'still fails the tool call, as an expected error without error logging: %s',
    async error => {
      scrapeUrl.mockRejectedValueOnce(error);
      const context = makeContext(vi.fn(async () => {}));
      const call = webFetchTool.implementation(context, {}).toolFn({ url: 'https://example.com/doc' });
      const thrown = await call.then(
        () => undefined,
        (reason: unknown) => reason
      );
      expect(isExpectedToolError(thrown)).toBe(true);
      expect((thrown as Error).message).toBe(error.message);
      expect(context.logger.warn).toHaveBeenCalledTimes(error instanceof RefusedFetchTargetError ? 0 : 1);
      expect(context.logger.error).not.toHaveBeenCalled();
    }
  );

  it.each([
    new SdkError('Upstream redirect loop', 500),
    new RefusedFetchTargetError('Refusing to fetch https://example.com/abort'),
  ])('keeps the friendly result when the message matches a network pattern: %s', async error => {
    scrapeUrl.mockRejectedValueOnce(error);
    const context = makeContext(vi.fn(async () => {}));

    const result = await webFetchTool.implementation(context, {}).toolFn({ url: 'https://example.com/doc' });

    expect(result).toContain('The page could not be reached');
    expect(context.logger.error).not.toHaveBeenCalled();
  });
});
