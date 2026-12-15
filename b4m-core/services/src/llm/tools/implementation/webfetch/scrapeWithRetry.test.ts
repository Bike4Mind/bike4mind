import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import { scrapeWithRetry } from './scrapeWithRetry';
import { SdkError } from '@mendable/firecrawl-js';
import { UnsafeScrapeTargetError } from './errors';
import { type FirecrawlClient } from './firecrawlApp';

const createMockApp = (scrapeUrl: Mock) => ({ scrapeUrl }) as unknown as FirecrawlClient;

const createMockLogger = () => ({
  info: vi.fn(),
});

const NO_DELAY = { getDelayMs: () => 0 };

const VALID_SCRAPE_RESULT = {
  html: '<html><body>Hello</body></html>',
  markdown: '# Hello',
  metadata: { title: 'Test Page' },
};

describe('scrapeWithRetry', () => {
  let mockLogger: ReturnType<typeof createMockLogger>;

  beforeEach(() => {
    mockLogger = createMockLogger();
  });

  it('does not retry a scrape refused by the SSRF pre-flight', async () => {
    const refusal = new UnsafeScrapeTargetError('Refusing to fetch http://10.0.0.1/: private');
    const mockScrapeUrl = vi.fn().mockRejectedValue(refusal);

    await expect(scrapeWithRetry(createMockApp(mockScrapeUrl), 'http://10.0.0.1/', mockLogger, NO_DELAY)).rejects.toBe(
      refusal
    );
    expect(mockScrapeUrl).toHaveBeenCalledTimes(1);
  });

  it('sends the default v2 scrape params: markdown and html with wait, scroll and wait actions', async () => {
    const mockScrapeUrl = vi.fn().mockResolvedValue(VALID_SCRAPE_RESULT);

    await scrapeWithRetry(createMockApp(mockScrapeUrl), 'https://example.com', mockLogger);

    expect(mockScrapeUrl).toHaveBeenCalledWith('https://example.com', {
      formats: ['markdown', 'html'],
      timeout: 60_000,
      actions: [
        { type: 'wait', milliseconds: 1000 },
        { type: 'scroll', direction: 'down' },
        { type: 'wait', milliseconds: 2000 },
      ],
    });
  });

  it('returns scraped content on first successful attempt', async () => {
    const mockScrapeUrl = vi.fn().mockResolvedValue(VALID_SCRAPE_RESULT);
    const app = createMockApp(mockScrapeUrl);

    const result = await scrapeWithRetry(app, 'https://example.com', mockLogger);

    expect(result).toEqual({
      rawHtml: VALID_SCRAPE_RESULT.html,
      metadata: VALID_SCRAPE_RESULT.metadata,
    });
    expect(mockScrapeUrl).toHaveBeenCalledTimes(1);
  });

  it('retries on transient errors and succeeds', async () => {
    const mockScrapeUrl = vi
      .fn()
      .mockRejectedValueOnce(new Error('Timeout'))
      .mockResolvedValueOnce(VALID_SCRAPE_RESULT);
    const app = createMockApp(mockScrapeUrl);

    const result = await scrapeWithRetry(app, 'https://example.com', mockLogger, NO_DELAY);

    expect(result.rawHtml).toBe(VALID_SCRAPE_RESULT.html);
    expect(mockScrapeUrl).toHaveBeenCalledTimes(2);
    expect(mockLogger.info).toHaveBeenCalledWith(expect.stringContaining('retrying...'));
  });

  it('throws retry limit error after all retries exhausted', async () => {
    const mockScrapeUrl = vi.fn().mockRejectedValue(new Error('Server error'));
    const app = createMockApp(mockScrapeUrl);

    await expect(scrapeWithRetry(app, 'https://example.com/page', mockLogger, NO_DELAY)).rejects.toThrow(
      'Retry limit reached for URL: https://example.com/page'
    );
    expect(mockScrapeUrl).toHaveBeenCalledTimes(3);
  });

  it('fails immediately for unsupported sites without retrying', async () => {
    const mockScrapeUrl = vi
      .fn()
      .mockRejectedValue(
        new Error('Status code: 403. Error: We apologize for the inconvenience but we do not support this site.')
      );
    const app = createMockApp(mockScrapeUrl);

    await expect(scrapeWithRetry(app, 'https://www.reddit.com/r/test/', mockLogger)).rejects.toThrow(
      'The site "www.reddit.com" is not supported for web scraping. Our scraping provider does not allow access to this site.'
    );
    expect(mockScrapeUrl).toHaveBeenCalledTimes(1);
  });

  it('falls back to scraping without actions when actions are not supported', async () => {
    const mockScrapeUrl = vi
      .fn()
      .mockRejectedValueOnce(new Error('Status code: 400. Error: Actions are not supported by any available engines.'))
      .mockResolvedValueOnce(VALID_SCRAPE_RESULT);
    const app = createMockApp(mockScrapeUrl);

    const result = await scrapeWithRetry(app, 'https://www.diu.mil/work', mockLogger);

    expect(result.rawHtml).toBe(VALID_SCRAPE_RESULT.html);
    expect(mockScrapeUrl).toHaveBeenCalledTimes(2);
    // Second call should NOT have actions
    const secondCallArgs = mockScrapeUrl.mock.calls[1][1];
    expect(secondCallArgs).not.toHaveProperty('actions');
    expect(secondCallArgs).toHaveProperty('timeout', 60_000);
    expect(mockLogger.info).toHaveBeenCalledWith(expect.stringContaining('Actions not supported'));
  });

  it('throws descriptive error when actions fallback also fails', async () => {
    const mockScrapeUrl = vi
      .fn()
      .mockRejectedValueOnce(new Error('Status code: 400. Error: Actions are not supported by any available engines.'))
      .mockRejectedValueOnce(new Error('Connection refused'));
    const app = createMockApp(mockScrapeUrl);

    await expect(scrapeWithRetry(app, 'https://www.diu.mil/work', mockLogger)).rejects.toThrow(
      'The site "www.diu.mil" cannot be scraped'
    );
    expect(mockScrapeUrl).toHaveBeenCalledTimes(2);
  });

  it('throws when scrape result has no html', async () => {
    const mockScrapeUrl = vi.fn().mockResolvedValue({ html: null, metadata: {} });
    const app = createMockApp(mockScrapeUrl);

    await expect(scrapeWithRetry(app, 'https://example.com', mockLogger)).rejects.toThrow('Failed to scrape URL');
  });

  describe('which failures are retried', () => {
    const sdkError = (status: number | undefined, code?: string) => new SdkError(`failure ${status}`, status, code);

    it.each([
      ['401 unauthorized', sdkError(401)],
      ['402 insufficient credits', sdkError(402)],
      ['400 bad request', sdkError(400)],
      ['403 forbidden', sdkError(403)],
      ['404 not found', sdkError(404)],
      ['410 endpoint removed', sdkError(410)],
      ['a SCRAPE_ page failure answered with 200', sdkError(200, 'SCRAPE_DNS_RESOLUTION_ERROR')],
    ])('attempts %s once and rethrows it unchanged', async (_label, failure) => {
      const mockScrapeUrl = vi.fn().mockRejectedValue(failure);

      await expect(
        scrapeWithRetry(createMockApp(mockScrapeUrl), 'https://example.com', mockLogger, NO_DELAY)
      ).rejects.toBe(failure);
      expect(mockScrapeUrl).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['503 service unavailable', sdkError(503)],
      ['429 rate limited', sdkError(429)],
      ['408 SCRAPE_TIMEOUT', sdkError(408, 'SCRAPE_TIMEOUT')],
      ['SCRAPE_TIMEOUT code without a 408 status', sdkError(200, 'SCRAPE_TIMEOUT')],
      ['no response (no status)', sdkError(undefined, 'ECONNABORTED')],
    ])('retries %s up to the attempt cap', async (_label, failure) => {
      const mockScrapeUrl = vi.fn().mockRejectedValue(failure);

      await expect(
        scrapeWithRetry(createMockApp(mockScrapeUrl), 'https://example.com', mockLogger, { ...NO_DELAY, maxRetries: 3 })
      ).rejects.toThrow('Retry limit reached for URL: https://example.com');
      expect(mockScrapeUrl).toHaveBeenCalledTimes(3);
    });

    it('succeeds when a transient failure clears on a later attempt', async () => {
      const mockScrapeUrl = vi.fn().mockRejectedValueOnce(sdkError(503)).mockResolvedValue(VALID_SCRAPE_RESULT);

      const result = await scrapeWithRetry(createMockApp(mockScrapeUrl), 'https://example.com', mockLogger, NO_DELAY);

      expect(result.rawHtml).toBe(VALID_SCRAPE_RESULT.html);
      expect(mockScrapeUrl).toHaveBeenCalledTimes(2);
    });
  });

  it('bounds every scrape request with an explicit timeout', async () => {
    const mockScrapeUrl = vi.fn().mockResolvedValue(VALID_SCRAPE_RESULT);

    await scrapeWithRetry(createMockApp(mockScrapeUrl), 'https://example.com', mockLogger);

    expect(mockScrapeUrl).toHaveBeenCalledWith('https://example.com', expect.objectContaining({ timeout: 60_000 }));
  });
});
