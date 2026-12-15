import { SdkError } from '@mendable/firecrawl-js';
import { UnsafeScrapeTargetError } from './errors';
import { isScrapeTimeoutError } from './scrapeTimeout';
import type { FirecrawlClient, FirecrawlScrapeParams, FirecrawlScrapeResult } from './firecrawlApp';

const DEFAULT_MAX_RETRIES = 3;

// Bounds one scrape request so a slow page cannot hold a worker for the SDK's 300s default, which
// the retries would multiply. Generous for a page that renders client-side, short enough to give up on a hang.
const SCRAPE_TIMEOUT_MS = 60_000;

const TOO_MANY_REQUESTS_STATUS = 429;
const SERVER_ERROR_STATUS_FLOOR = 500;

const NON_RETRYABLE_PATTERNS = ['do not support this site'] as const;

const ACTIONS_NOT_SUPPORTED_PATTERN = 'Actions are not supported';

type ScrapeResult = {
  rawHtml: string;
  metadata: FirecrawlScrapeResult['metadata'];
};

type ScrapeOptions = {
  maxRetries?: number;
  getDelayMs?: (attempt: number, maxRetries: number) => number;
  formats?: ('markdown' | 'html')[];
  actions?: FirecrawlScrapeParams['actions'];
};

type MinimalLogger = {
  info(...args: unknown[]): void;
};

const defaultGetDelayMs = (attempt: number, maxRetries: number): number => Math.pow(2, maxRetries - attempt) * 1000;

const isNonRetryableError = (message: string): boolean =>
  NON_RETRYABLE_PATTERNS.some(pattern => message.includes(pattern));

const isActionsNotSupportedError = (message: string): boolean => message.includes(ACTIONS_NOT_SUPPORTED_PATTERN);

/**
 * Whether trying the same request again can help. Decided from the SdkError status and code, never
 * its text. Timeouts, 429 and 5xx are transient, and so is a request that got no response (no status).
 * Everything else Firecrawl answered (400/401/402/403/404/410, a SCRAPE_* page failure) would repeat
 * itself, and each attempt can spend credits. Errors that are not SdkErrors are unknown, so they
 * keep the retry.
 */
const isTransientError = (error: unknown): boolean => {
  if (!(error instanceof SdkError)) return true;
  if (isScrapeTimeoutError(error) || error.status === undefined) return true;
  return error.status === TOO_MANY_REQUESTS_STATUS || error.status >= SERVER_ERROR_STATUS_FLOOR;
};

const buildScrapeParams = (options?: ScrapeOptions) => ({
  formats: options?.formats ?? (['markdown', 'html'] as const),
  timeout: SCRAPE_TIMEOUT_MS,
  actions: options?.actions ?? [
    { type: 'wait' as const, milliseconds: 1000 },
    { type: 'scroll' as const, direction: 'down' as const },
    { type: 'wait' as const, milliseconds: 2000 },
  ],
});

export const scrapeWithRetry = async (
  app: FirecrawlClient,
  url: string,
  logger: MinimalLogger,
  options?: ScrapeOptions
): Promise<ScrapeResult> => {
  const maxRetries = options?.maxRetries ?? DEFAULT_MAX_RETRIES;
  const getDelayMs = options?.getDelayMs ?? defaultGetDelayMs;
  let remainingRetries = maxRetries;
  let result: FirecrawlScrapeResult | null = null;

  while (remainingRetries > 0) {
    try {
      result = await app.scrapeUrl(url, buildScrapeParams(options));
      break;
    } catch (e) {
      if (e instanceof UnsafeScrapeTargetError) throw e;
      const errorMessage = (e as Error).message ?? '';

      if (isActionsNotSupportedError(errorMessage)) {
        logger.info(`Actions not supported for URL: ${url}, retrying without actions...`);
        try {
          result = await app.scrapeUrl(url, {
            formats: options?.formats ?? ['markdown', 'html'],
            timeout: SCRAPE_TIMEOUT_MS,
          });
          break;
        } catch (fallbackError) {
          const domain = new URL(url).hostname;
          throw new Error(
            `The site "${domain}" cannot be scraped. It requires browser actions that are not available, and basic scraping also failed.`
          );
        }
      }

      if (isNonRetryableError(errorMessage)) {
        const domain = new URL(url).hostname;
        throw new Error(
          `The site "${domain}" is not supported for web scraping. Our scraping provider does not allow access to this site.`
        );
      }

      if (!isTransientError(e)) throw e;

      logger.info(`Failed to scrape URL: ${url} - ${errorMessage}, retrying...`);
      remainingRetries--;

      if (remainingRetries > 0) {
        const delayMs = getDelayMs(remainingRetries, maxRetries);
        logger.info(`Waiting ${delayMs}ms before retry...`);
        await new Promise(resolve => setTimeout(resolve, delayMs));
      }
    }

    if (remainingRetries === 0) {
      throw new Error(`Retry limit reached for URL: ${url}`);
    }
  }

  if (!result || !result.html) {
    throw new Error('Failed to scrape URL');
  }

  return {
    rawHtml: result.html,
    metadata: result.metadata,
  };
};
