import { SdkError } from '@mendable/firecrawl-js';

const SCRAPE_TIMEOUT_STATUS = 408;
const SCRAPE_TIMEOUT_CODE = 'SCRAPE_TIMEOUT';

/** Firecrawl gave up on the page after its scrape timeout (status 408, code SCRAPE_TIMEOUT). */
export function isScrapeTimeoutError(error: unknown): error is SdkError {
  return error instanceof SdkError && (error.status === SCRAPE_TIMEOUT_STATUS || error.code === SCRAPE_TIMEOUT_CODE);
}
