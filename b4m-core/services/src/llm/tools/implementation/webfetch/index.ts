import { RefusedFetchTargetError } from './errors';
import { Logger } from '@bike4mind/observability';
import type { ToolResultValidator } from '@bike4mind/llm-adapters';
import { ToolDefinition, ToolContext } from '../../base/types';
import { FAILED_RESULT_SCORE } from '../../base/resultValidators';
import { GetEffectiveApiKeyAdapters, getFirecrawlConfig } from '../../../../apiKeyService';
import { BadGatewayError, CitableSource, ExpectedToolError, UnprocessableEntityError } from '@bike4mind/common';
import { SdkError } from '@mendable/firecrawl-js';
import { createFirecrawlApp, type FirecrawlScrapeParams } from './firecrawlApp';
import { isScrapeTimeoutError } from './scrapeTimeout';
import { NoExtractableContentError, plainFetchScrape } from './plainFetch';
import { refuseFetch, resolveAndVetUrl, unsafeFetchUrlReason } from './ssrfGuard';
import { URL_NOT_IN_CONVERSATION_MESSAGE } from '../../base/urlProvenance';

// Re-exported so external construction sites (e.g. apps/workers researchEngineQueue)
// can use the interop-safe constructor instead of the raw default import.
export { createFirecrawlApp } from './firecrawlApp';
export { RefusedFetchTargetError } from './errors';
export { NoExtractableContentError } from './plainFetch';

interface WebFetchParams {
  url: string;
  /** Character offset into the extracted content to start reading from (continuation). */
  offset?: number;
}

interface WebFetchResult {
  /** One chunk of the extracted content: markdown.slice(offset, offset + WEB_FETCH_CONTENT_CAP). */
  markdown: string;
  title?: string;
  /** Length of the returned chunk. */
  extractedChars: number;
  /** Total length Firecrawl extracted, before any offset/cap window was applied. */
  originalChars: number;
  /** Char offset this chunk started at (0 for the first read). */
  offset: number;
  /** True when content remains AFTER this chunk (offset + extractedChars < originalChars). */
  truncated: boolean;
  /** The per-chunk size cap that was applied (WEB_FETCH_CONTENT_CAP). */
  cap: number;
  /** Wall-clock duration of the Firecrawl scrape, in ms. */
  durationMs: number;
  /** When set, the origin advertises an llms.txt/llms-full.txt worth suggesting for long-form content. */
  llmsTxtUrl?: string;
  /** Hosted URL of a first-screen (viewport, not full-page) screenshot, exactly as Firecrawl returned
   *  it. Only set when the caller asked for one and Firecrawl produced one; never on the PDF or
   *  plain-fetch paths, so callers must treat absence as "use the text". */
  screenshot?: string;
}

const DEFAULT_TIMEOUT_MS = 60_000;
const PDF_TIMEOUT_MS = 90_000;

// Max characters returned per fetch. Content past this is no longer dropped (the
// silent-truncation incident, issue #452): the tail is surfaced via the in-band marker and
// citable/telemetry fields, and the model can page through it with offset (issue #497).
const WEB_FETCH_CONTENT_CAP = 50_000;

/**
 * ASCII-only in-band marker appended to a truncated tool result. Tells the model exactly how
 * to continue (the next offset to pass) instead of hallucinating a full read, and suggests an
 * llms.txt long-form source when the origin advertises one. Must stay in sync with the offset
 * parameter the web_fetch schema exposes.
 */
export function truncationMarker(args: {
  offset: number;
  extractedChars: number;
  originalChars: number;
  llmsTxtUrl?: string;
}): string {
  const { offset, extractedChars, originalChars, llmsTxtUrl } = args;
  const nextOffset = offset + extractedChars;
  const hint = llmsTxtUrl
    ? ` A curated long-form version may be available at ${llmsTxtUrl} - fetching it can be more efficient than paging.`
    : '';
  return (
    `\n\n[web_fetch: showing chars ${offset}-${nextOffset} of ~${originalChars}. ` +
    `More content remains - call web_fetch again with the same url and offset=${nextOffset} to continue.${hint}]`
  );
}

/**
 * Single source of truth for the model-facing string of a web_fetch result, shared by all three
 * callers (tool, HTTP endpoint, CLI) so their truncation/continuation semantics cannot drift.
 * Returns the chunk plus a continuation marker when more remains, a short note when the requested
 * offset is at/past the end, or the plain chunk otherwise.
 */
export function webFetchBody(result: WebFetchResult): string {
  if (result.extractedChars === 0 && result.offset > 0) {
    return `[web_fetch: offset ${result.offset} is at or beyond the end of the content (~${result.originalChars} chars); nothing further to read.]`;
  }
  return result.truncated ? result.markdown + truncationMarker(result) : result.markdown;
}

/**
 * Leads an indexed turn's fetched page with the number the turn gave it (ToolContext.numberCitables).
 * A directive for the same reason as INDEXED_TOOL_CITATION_RULE.
 */
export function webFetchCitationLine(citationIndex: number): string {
  return `This page is source [${citationIndex}]. Cite content from it ONLY as [${citationIndex}], placed immediately after the claim it supports.\n\n`;
}

function isPdfUrl(url: string): boolean {
  try {
    const { pathname } = new URL(url);
    return pathname.toLowerCase().endsWith('.pdf');
  } catch {
    return false;
  }
}

/** How long a single llms.txt HEAD/GET probe may take before we give up on it (ms). */
const LLMS_TXT_PROBE_TIMEOUT_MS = 2_500;

/**
 * Best-effort probe for an advertised llms.txt on the page's origin, so a long-form fetch can
 * suggest a curated source (issue #497). Prefers /llms-full.txt over /llms.txt. Never throws:
 * any failure/timeout resolves to undefined so it can never break the primary fetch. A single
 * byte is requested (Range) and the body is never read; a non-HTML content-type guards against
 * SPA catch-all routes that answer 200 with index.html.
 */
async function probeLlmsTxt(pageUrl: string): Promise<string | undefined> {
  let origin: string;
  try {
    origin = new URL(pageUrl).origin;
  } catch {
    return undefined;
  }

  const probe = async (candidate: string): Promise<string | undefined> => {
    // SSRF guard: this is a direct server-side fetch against a user/model-supplied origin, so
    // reject private/loopback/metadata targets and use redirect:'error' so a public origin cannot
    // 302-pivot to an internal address after the check. See ssrfGuard.ts.
    if (await unsafeFetchUrlReason(new URL(candidate))) return undefined;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), LLMS_TXT_PROBE_TIMEOUT_MS);
    try {
      const res = await fetch(candidate, {
        method: 'GET',
        headers: { Range: 'bytes=0-0' },
        signal: controller.signal,
        redirect: 'error',
      });
      const contentType = res.headers.get('content-type') ?? '';
      const found = res.ok && !contentType.includes('text/html');
      // Only headers are needed; cancel the body so undici releases the connection now
      // rather than at GC (fire-and-forget - must not affect the probe result).
      void res.body?.cancel().catch(() => {});
      return found ? candidate : undefined;
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  };

  const [full, index] = await Promise.all([probe(`${origin}/llms-full.txt`), probe(`${origin}/llms.txt`)]);
  return full ?? index;
}

type FirecrawlFetchOptions = {
  /** Maximum timeout in ms - callers with shorter Lambda lifetimes should cap this.
   *  Defaults to PDF_TIMEOUT_MS (90s) for PDFs, DEFAULT_TIMEOUT_MS (60s) otherwise. */
  maxTimeoutMs?: number;
  /** Char offset into the extracted content to start the returned chunk at (continuation).
   *  Firecrawl has no native paging, so the full page is re-scraped and re-sliced here. */
  offset?: number;
  /** Firecrawl's main-content filter, which drops headers, navs and footers before markdown is
   *  generated. Firecrawl defaults it to true; pass false when the page chrome matters (pricing or
   *  legal links in a nav or footer). Unset leaves Firecrawl's default.
   *
   *  Firecrawl-only, and only honored in one direction on the keyless path: the plain-fetch
   *  fallback converts the whole document and has no main-content filter, so false already matches
   *  what it does, but true would NOT be honored there - a self-host with no Firecrawl key still
   *  gets the full chrome. Only pass true if that is acceptable for the caller. */
  onlyMainContent?: boolean;
  /** Fetch live and ask Firecrawl not to cache the result (maxAge 0, storeInCache false). */
  fresh?: boolean;
  /** Also ask Firecrawl for a first-screen (viewport) screenshot, returned as WebFetchResult.screenshot.
   *  Firecrawl-only: PDFs and the keyless plain-fetch fallback get none, and a scrape that comes back
   *  without one simply has no `screenshot` field. */
  screenshot?: boolean;
  /** Render as a phone, so the screenshot is the mobile one. Only sent together with `screenshot`. */
  mobile?: boolean;
  /** Probe the page's origin for /llms-full.txt and /llms.txt after a first read that comes back
   *  truncated, and return the one found as WebFetchResult.llmsTxtUrl (the web_fetch hint).
   *  Defaults to true. Pass false when the caller never reads llmsTxtUrl: the probe is two direct
   *  GETs to the site, with Node's default user agent and no robots.txt check, and the read waits up
   *  to LLMS_TXT_PROBE_TIMEOUT_MS for them. */
  llmsTxtHint?: boolean;
};

/**
 * Firecrawl refused the target site itself (its 403 "we do not support this site"). A property of
 * the URL, not a fault of ours, so it is a 422: /api/tools/web-fetch logs it at warn instead of
 * paging, and the web_fetch tool turns it into a hint to use web_search. Only 403 - Firecrawl's
 * 401/402/429 are our key, credits or rate limit and must keep surfacing as server errors.
 */
export class UnsupportedScrapeTargetError extends UnprocessableEntityError {
  // `cause` is the SdkError, typed as Error so the published .d.ts never references
  // firecrawl-js: its types pull in DOM-only names a non-DOM consumer can't resolve.
  constructor(url: string, cause: Error) {
    super(`This site can't be fetched: the web scraper does not support ${new URL(url).hostname}.`);
    this.name = 'UnsupportedScrapeTargetError';
    this.cause = cause;
  }
}

// Firecrawl's wording for a URL that serves a file type it cannot parse (an image, a favicon, ...).
// The message is the signal: the code and status Firecrawl pairs with it have varied.
const FIRECRAWL_UNSUPPORTED_FILE_TYPE = 'file type that firecrawl cannot process';

function isUnsupportedFileTypeError(error: unknown): error is SdkError {
  return error instanceof SdkError && error.message.toLowerCase().includes(FIRECRAWL_UNSUPPORTED_FILE_TYPE);
}

/**
 * The URL serves a file type the scraper cannot read. Like UnsupportedScrapeTargetError, a property
 * of the URL rather than a fault of ours: a 422 that /api/tools/web-fetch logs at warn, and a hint
 * from the web_fetch tool.
 */
export class UnsupportedContentTypeError extends UnprocessableEntityError {
  // `cause` is the SdkError, typed as Error for the same reason as UnsupportedScrapeTargetError.
  constructor(cause: Error) {
    super("This URL can't be fetched: it serves a file type the web scraper cannot read, such as an image.");
    this.name = 'UnsupportedContentTypeError';
    this.cause = cause;
  }
}

// Firecrawl's wording when every engine it tried (browser and retry) failed to load the page: the
// site is down, blocks bots or the URL is wrong. Like the file-type case, the message is the signal.
const FIRECRAWL_ALL_ENGINES_FAILED = 'all scraping engines failed';

function isAllEnginesFailedError(error: unknown): error is SdkError {
  return error instanceof SdkError && error.message.toLowerCase().includes(FIRECRAWL_ALL_ENGINES_FAILED);
}

// v2 reports a scrape that failed for the page's own reasons (DNS failure, no engine could load it,
// ...) as success:false with a SCRAPE_* `code`; the SDK throws it as an SdkError whose status is
// Firecrawl's HTTP 200. The code is the signal there, since neither the status nor the wording is.
// Any other code, such as a credit or key problem, is deliberately left to surface as a server error.
const FIRECRAWL_SCRAPE_FAILURE_CODE_PREFIX = 'SCRAPE_';

function isScrapeFailureError(error: unknown): error is SdkError {
  return error instanceof SdkError && !!error.code?.startsWith(FIRECRAWL_SCRAPE_FAILURE_CODE_PREFIX);
}

/**
 * No scraping engine could load the page. A property of the URL the model picked rather than a
 * fault of ours: a 422 that /api/tools/web-fetch logs at warn, and a hint from the web_fetch tool.
 */
export class UnreachableScrapeTargetError extends UnprocessableEntityError {
  // `cause` is the SdkError, typed as Error for the same reason as UnsupportedScrapeTargetError.
  constructor(cause: Error) {
    super(
      "This page can't be fetched: the web scraper could not load it. The site may be down or block automated access."
    );
    this.name = 'UnreachableScrapeTargetError';
    this.cause = cause;
  }
}

// firecrawl-js reports a request that got no response (network failure, provider down, axios timeout)
// as an SdkError with no HTTP status (its `code` is then the axios error code). Any SdkError that does
// carry a status, even a 200 with success:false, is an answer from Firecrawl and is not matched here.
function isNoResponseError(error: unknown): error is SdkError {
  return error instanceof SdkError && error.status === undefined;
}

/**
 * The scraping provider could not be reached. A transient upstream outage, not a fault of ours or of
 * the URL: a 502 that /api/tools/web-fetch logs at warn (`expected`) instead of paging, with a message
 * that names no provider.
 */
export class ScrapeProviderUnreachableError extends BadGatewayError {
  // `cause` is the SdkError, typed as Error for the same reason as UnsupportedScrapeTargetError.
  constructor(cause: Error) {
    super('The page could not be fetched right now: the web scraping service is unreachable. Try again later.');
    this.name = 'ScrapeProviderUnreachableError';
    this.expected = true;
    this.cause = cause;
  }
}

// The target page's own answer is reported by Firecrawl as `metadata.statusCode` on a successful scrape;
// a thrown SdkError is always Firecrawl's own failure (410 ENDPOINT_REMOVED, 401, 402, ...), whatever
// its status, and must never be read as the site's. A 4xx here is a verdict on the page (404, 410,
// 451, ...) except the statuses that have their own handling or read as access rather than absence.
const NON_TARGET_CLIENT_STATUSES = new Set([400, 401, 402, 403, 408, 429]);

function isTargetClientStatus(status: number | undefined): status is number {
  return status !== undefined && status >= 400 && status < 500 && !NON_TARGET_CLIENT_STATUSES.has(status);
}

/**
 * The target page itself answered with a client error such as 404 or 410. A property of the URL, not a
 * fault of ours: a 422 that /api/tools/web-fetch logs at warn instead of paging, and the web_fetch
 * tool turns it into a hint. Never billed: it throws before any content is returned.
 */
export class TargetPageUnavailableError extends UnprocessableEntityError {
  readonly targetStatusCode: number;

  constructor(targetStatusCode: number) {
    super(`The page can't be fetched: the site answered with HTTP ${targetStatusCode}. It may no longer exist.`);
    this.name = 'TargetPageUnavailableError';
    this.targetStatusCode = targetStatusCode;
    this.expected = true;
  }
}

/**
 * Fetch URL content using Firecrawl (shared function, no ToolContext)
 * Pattern follows serpApiSearch from websearch tool
 *
 * @param adapters - Database adapters for fetching Firecrawl API key
 * @param url - URL to fetch
 * @param options - Optional configuration (maxTimeoutMs for Lambda-constrained callers; offset to
 *                  window into a long page for continuation)
 * @returns One [offset, offset+cap) chunk of markdown, title, and size/truncation metrics (see WebFetchResult)
 */
export async function firecrawlFetch(
  adapters: GetEffectiveApiKeyAdapters,
  url: string,
  options?: FirecrawlFetchOptions
): Promise<WebFetchResult> {
  const urlPattern = /^https?:\/\/.+/i;
  if (!urlPattern.test(url)) {
    throw new Error(`Invalid URL format: ${url}. URL must start with http:// or https://`);
  }

  // Checked before choosing a backend: a self-hosted Firecrawl (`apiUrl`) fetches from inside our
  // network, so handing it a private address is the same SSRF as fetching it ourselves. Same
  // handling as the guard inside the Firecrawl wrapper: a private or protocol refusal is permanent
  // (`UnsafeScrapeTargetError`), a DNS hiccup is retryable (see refuseFetch).
  const vetted = await resolveAndVetUrl(new URL(url));
  if (!vetted.safe) throw refuseFetch(url, vetted);

  // Use longer timeout for PDF URLs - large PDFs need more server-side processing time.
  // Callers with shorter Lambda lifetimes can cap via maxTimeoutMs.
  const isPdf = isPdfUrl(url);
  const desiredTimeout = isPdf ? PDF_TIMEOUT_MS : DEFAULT_TIMEOUT_MS;
  const timeoutMs = options?.maxTimeoutMs ? Math.min(desiredTimeout, options.maxTimeoutMs) : desiredTimeout;

  const app = createFirecrawlApp(await getFirecrawlConfig(adapters));

  // No Firecrawl configured (self-host): fall back to a direct fetch + HTML->markdown. The same
  // windowing/telemetry as the Firecrawl path is applied below so WebFetchResult semantics are
  // identical; only the extraction source differs (no headless browser / PDF parsing - see
  // plainFetchScrape).
  if (!app) {
    const startedAt = Date.now();
    const { markdown, title } = await plainFetchScrape(url, { timeoutMs });
    return buildWebFetchResult(markdown, title, url, options?.offset, Date.now() - startedAt, {
      llmsTxtHint: options?.llmsTxtHint,
    });
  }

  Logger.globalInstance.log(
    `📥 WebFetch Tool: Scraping URL with Firecrawl${isPdf ? ' (PDF mode, extended timeout)' : ''}...`
  );

  // PDFs get no screenshot: Firecrawl parses them directly, there is no page to render.
  const wantScreenshot = !!options?.screenshot && !isPdf;

  // PDF URLs skip the 1s client-side rendering wait - Firecrawl parses them directly
  const baseParams: FirecrawlScrapeParams = {
    formats: wantScreenshot ? ['markdown', 'screenshot'] : ['markdown'],
    timeout: timeoutMs,
    ...(!isPdf && { waitFor: 1000 }),
    ...(options?.onlyMainContent !== undefined && { onlyMainContent: options.onlyMainContent }),
    ...(options?.fresh && { maxAge: 0, storeInCache: false }),
    ...(wantScreenshot && options?.mobile && { mobile: true }),
  };

  const startedAt = Date.now();
  let result;
  try {
    result = await app.scrapeUrl(url, baseParams);
  } catch (scrapeError) {
    if (scrapeError instanceof SdkError && scrapeError.status === 403) {
      throw new UnsupportedScrapeTargetError(url, scrapeError);
    }
    // Ahead of the SCRAPE_* check below: a timeout carries that prefix but is not the site being down,
    // and the web_fetch tool reports it as a timeout.
    if (isScrapeTimeoutError(scrapeError)) throw scrapeError;
    if (isUnsupportedFileTypeError(scrapeError)) throw new UnsupportedContentTypeError(scrapeError);
    if (isAllEnginesFailedError(scrapeError) || isScrapeFailureError(scrapeError)) {
      throw new UnreachableScrapeTargetError(scrapeError);
    }
    if (isNoResponseError(scrapeError)) throw new ScrapeProviderUnreachableError(scrapeError);
    throw scrapeError;
  }
  const durationMs = Date.now() - startedAt;

  if (!result) {
    Logger.globalInstance.error('❌ WebFetch Tool: Firecrawl returned no result');
    throw new Error('Failed to fetch content from URL: Unknown error');
  }

  // Rejected even when the page rendered content: an error page's body is not what the caller asked for.
  const targetStatus = result.metadata?.statusCode;
  if (isTargetClientStatus(targetStatus)) throw new TargetPageUnavailableError(targetStatus);

  if (!('markdown' in result) || !result.markdown) {
    throw new NoExtractableContentError();
  }

  return buildWebFetchResult(result.markdown, result.metadata?.title, url, options?.offset, durationMs, {
    screenshot: wantScreenshot ? result.screenshot : undefined,
    llmsTxtHint: options?.llmsTxtHint,
  });
}

/**
 * Window the full extracted markdown into one [offset, offset + cap) chunk and attach size/
 * truncation metrics. Shared by the Firecrawl and plain-fetch paths so their WebFetchResult
 * semantics (paging, telemetry, llms.txt hint) are identical - only the extraction source differs.
 *
 * Firecrawl (and plain fetch) return the whole document with no native paging, so continuation is
 * client-side: the model pages via the offset it reads from the truncation marker. Capturing
 * originalChars lets callers surface that more remains instead of silently dropping the tail (issue
 * #452, continuation in #497). The offsets are only valid against a STABLE page - each call
 * re-fetches, so if the source changes between calls the windows may not line up.
 */
async function buildWebFetchResult(
  fullMarkdown: string,
  title: string | undefined,
  url: string,
  rawOffset: number | undefined,
  durationMs: number,
  { screenshot, llmsTxtHint = true }: { screenshot?: string; llmsTxtHint?: boolean } = {}
): Promise<WebFetchResult> {
  // Coerce a non-finite offset (e.g. a model passing offset:"abc" on the unvalidated tool/CLI
  // paths) to 0 rather than letting slice(NaN, NaN) return a silent empty string.
  const offset = typeof rawOffset === 'number' && Number.isFinite(rawOffset) ? Math.max(0, Math.floor(rawOffset)) : 0;
  const originalChars = fullMarkdown.length;
  // Avoid splitting a surrogate pair at the window's end - a lone high surrogate is rejected by
  // some LLM APIs. Shrink the window by one so the split code unit starts the next chunk instead.
  let end = offset + WEB_FETCH_CONTENT_CAP;
  if (end < originalChars) {
    const lastCode = fullMarkdown.charCodeAt(end - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) end -= 1;
  }
  const markdown = fullMarkdown.slice(offset, end);
  const extractedChars = markdown.length;
  const truncated = offset + extractedChars < originalChars;
  Logger.globalInstance.log(
    `📄 WebFetch Tool: Extracted ${extractedChars} chars from offset ${offset} of ${originalChars} total in ${durationMs}ms` +
      (truncated ? ` (more remains past ${offset + extractedChars})` : '')
  );

  // Probe for an llms.txt hint only on the FIRST truncated read (offset 0): that is the
  // long-form case where a curated source helps, and gating on offset avoids re-probing the
  // same origin on every continuation call once the model is already paging. A caller that opts out
  // (llmsTxtHint: false) never reads the hint, so the origin gets no probe at all.
  const llmsTxtUrl = llmsTxtHint && truncated && offset === 0 ? await probeLlmsTxt(url) : undefined;

  return {
    markdown,
    title,
    extractedChars,
    originalChars,
    offset,
    truncated,
    cap: WEB_FETCH_CONTENT_CAP,
    durationMs,
    llmsTxtUrl,
    ...(screenshot && { screenshot }),
  };
}

// Expected failures web_fetch returns as text rather than throwing, so the agent can carry on.
// Firecrawl rethrows its 403 as UnsupportedScrapeTargetError.
const FIRECRAWL_FAILURE_MESSAGES: Record<number, { userMessage: string; statusLabel: string }> = {
  400: {
    userMessage: `This URL could not be fetched: the web scraper rejected it as invalid or unsupported. Check the URL, or try using web_search to find the information instead.`,
    statusLabel: 'url rejected',
  },
  403: {
    userMessage: `This site cannot be accessed by the web scraper \u2014 it blocks automated access or is not supported. Try using web_search to find the information instead.`,
    statusLabel: 'site not supported',
  },
  408: {
    userMessage: `The page timed out before loading completely \u2014 the site may be slow or require heavy JavaScript rendering. Try using web_search to find the information instead.`,
    statusLabel: 'scrape timed out',
  },
  502: {
    userMessage: `The website returned a Bad Gateway error \u2014 it may be temporarily unavailable. Try again later or use web_search to find the information instead.`,
    statusLabel: 'bad gateway',
  },
  503: {
    userMessage: `The website is temporarily unavailable (Service Unavailable). Try again later or use web_search to find the information instead.`,
    statusLabel: 'service unavailable',
  },
  504: {
    userMessage: `The website took too long to respond (Gateway Timeout). Try again later or use web_search to find the information instead.`,
    statusLabel: 'gateway timeout',
  },
};

const WEB_FETCH_PDF_TOO_LARGE_MSG =
  'This PDF is too large to process via URL. Please download the file and upload it directly instead.';

const WEB_FETCH_UNREACHABLE_MSG =
  'The page could not be reached \u2014 the server may be down, unreachable, or blocking automated access. ' +
  'Try using web_search to find the information instead.';

const WEB_FETCH_TARGET_UNAVAILABLE_PREFIX = 'The page could not be fetched: the site answered with HTTP ';

const webFetchTargetUnavailableMessage = (statusCode: number) =>
  `${WEB_FETCH_TARGET_UNAVAILABLE_PREFIX}${statusCode}. The page may have moved or no longer exist. ` +
  'Try using web_search to find the information instead.';

const WEB_FETCH_NO_CONTENT_MSG =
  'No readable content could be extracted from this page \u2014 it may be empty, need a login, or render ' +
  'its text in a way the scraper cannot read. Try web_search, or ask the user for another URL.';

const WEB_FETCH_UNSUPPORTED_FILE_TYPE_MSG =
  'This URL points to a file type the scraper cannot read (for example an image or icon), so there is no ' +
  'page text to fetch. Try a URL for an HTML page or a PDF, or use web_search instead.';

const WEB_FETCH_FAILURE_MESSAGES = new Set([
  ...Object.values(FIRECRAWL_FAILURE_MESSAGES).map(m => m.userMessage),
  WEB_FETCH_PDF_TOO_LARGE_MSG,
  WEB_FETCH_UNSUPPORTED_FILE_TYPE_MSG,
  WEB_FETCH_UNREACHABLE_MSG,
  WEB_FETCH_NO_CONTENT_MSG,
]);

/** Scores the failures web_fetch reports as text; a fetched page is left to the default score. */
export const validateWebFetchResult: ToolResultValidator = result =>
  WEB_FETCH_FAILURE_MESSAGES.has(result) || result.startsWith(WEB_FETCH_TARGET_UNAVAILABLE_PREFIX)
    ? FAILED_RESULT_SCORE
    : undefined;

export const webFetchTool: ToolDefinition = {
  name: 'web_fetch',
  implementation: (context: ToolContext) => ({
    toolFn: async value => {
      const params = value as WebFetchParams;
      Logger.globalInstance.log('🌐 WebFetch Tool: Starting fetch for URL:', params.url);

      if (context.urlProvenance && !context.urlProvenance.allows(params.url)) {
        context.logger.warn('WebFetch refused a URL not present in the conversation');
        throw new ExpectedToolError(URL_NOT_IN_CONVERSATION_MESSAGE);
      }

      try {
        await context.statusUpdate({}, `Fetching content from ${params.url}...`);

        const result = await firecrawlFetch({ db: context.db }, params.url, { offset: params.offset });

        // Create citable source for UI display
        const citable: CitableSource = {
          id: params.url,
          type: 'web_url' as const,
          title: result.title || params.url,
          url: params.url,
          description: result.markdown.slice(0, 200) + (result.markdown.length > 200 ? '...' : ''),
          timestamp: new Date().toISOString(),
          status: 'complete' as const,
          metadata: {
            sourceSystem: 'web_fetch',
            contentLength: result.extractedChars,
            truncated: result.truncated,
            originalContentLength: result.originalChars,
            cap: result.cap,
          },
        };

        const citationIndex = context.numberCitables?.([citable])?.[0].metadata?.citationIndex;
        await context.statusUpdate(
          {
            promptMeta: {
              citables: [
                citationIndex === undefined
                  ? citable
                  : { ...citable, metadata: { ...citable.metadata, citationIndex } },
              ],
            },
          },
          'WebFetch completed successfully'
        );

        Logger.globalInstance.log(`📚 WebFetch Tool: Stored citable source for ${params.url}`);

        // Surface truncation in-band (with the next offset to continue) so the model reasons
        // about incompleteness rather than assuming it received the whole page.
        return (citationIndex === undefined ? '' : webFetchCitationLine(citationIndex)) + webFetchBody(result);
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : 'Unknown error';

        // 400/403/408 + 502/503/504 are expected external failures - return user-friendly message
        // so the agent can continue rather than treating this as a hard failure.
        // firecrawlFetch rethrows Firecrawl's 403 as UnsupportedScrapeTargetError.
        const firecrawlStatus = isScrapeTimeoutError(error)
          ? 408
          : error instanceof UnsupportedScrapeTargetError
            ? 403
            : error instanceof SdkError
              ? error.status
              : undefined;
        if (firecrawlStatus !== undefined && firecrawlStatus in FIRECRAWL_FAILURE_MESSAGES) {
          const { userMessage, statusLabel } = FIRECRAWL_FAILURE_MESSAGES[firecrawlStatus];
          context.logger.warn('WebFetch expected Firecrawl failure', {
            url: params.url,
            statusCode: firecrawlStatus,
            error: errorMessage,
          });
          await context.statusUpdate({}, `WebFetch: ${statusLabel}`);
          return userMessage;
        }

        if (error instanceof NoExtractableContentError) {
          context.logger.warn('WebFetch no extractable content', { url: params.url });
          await context.statusUpdate({}, 'WebFetch: no readable content');
          return WEB_FETCH_NO_CONTENT_MSG;
        }

        if (error instanceof UnsupportedContentTypeError) {
          context.logger.warn('WebFetch unsupported file type', {
            url: params.url,
            error: errorMessage,
            cause: error.cause instanceof Error ? error.cause.message : undefined,
          });
          await context.statusUpdate({}, 'WebFetch: unsupported file type');
          return WEB_FETCH_UNSUPPORTED_FILE_TYPE_MSG;
        }

        if (error instanceof TargetPageUnavailableError) {
          context.logger.warn('WebFetch target page unavailable', {
            url: params.url,
            statusCode: error.targetStatusCode,
          });
          await context.statusUpdate({}, `WebFetch: page unavailable (HTTP ${error.targetStatusCode})`);
          return webFetchTargetUnavailableMessage(error.targetStatusCode);
        }

        if (error instanceof ScrapeProviderUnreachableError) {
          context.logger.warn('WebFetch scraping provider unreachable', {
            url: params.url,
            cause: error.cause instanceof Error ? error.cause.message : undefined,
          });
          await context.statusUpdate({}, 'WebFetch: network error');
          return WEB_FETCH_UNREACHABLE_MSG;
        }

        if (error instanceof UnreachableScrapeTargetError) {
          context.logger.warn('WebFetch page unreachable', {
            url: params.url,
            cause: error.cause instanceof Error ? error.cause.message : undefined,
          });
          await context.statusUpdate({}, 'WebFetch: page unreachable');
          return WEB_FETCH_UNREACHABLE_MSG;
        }

        // Firecrawl 500 with PDF page-count timeout hint - the PDF is too large to process
        if (error instanceof SdkError && error.status === 500 && errorMessage.includes('PDF')) {
          context.logger.warn('WebFetch PDF too large for Firecrawl', {
            url: params.url,
            error: errorMessage,
          });
          await context.statusUpdate({}, 'WebFetch: PDF too large');
          return WEB_FETCH_PDF_TOO_LARGE_MSG;
        }

        // Network-level errors (no response, connection reset, blocked redirect, ...) - return a
        // user-friendly message so the agent can continue. The keyless plain-fetch path uses native
        // fetch, which puts the real reason on error.cause and only 'fetch failed' on error.message,
        // so match against both. Hosted Firecrawl throws SdkError with no Error cause, making
        // the cause match a no-op there. 'redirect' covers plainFetchScrape's redirect:'error' policy,
        // which hard-fails the apex->www / http->https 301s that Firecrawl follows server-side.
        const causeMessage = error instanceof Error && error.cause instanceof Error ? error.cause.message : '';
        const networkErrorText = `${errorMessage} ${causeMessage}`.toLowerCase();
        const networkPatterns = [
          'no response received',
          'econnrefused',
          'econnreset',
          'network error',
          'socket hang up',
          'abort',
          'redirect',
        ];
        if (networkPatterns.some(p => networkErrorText.includes(p))) {
          context.logger.warn('WebFetch network error', {
            url: params.url,
            error: errorMessage,
          });
          await context.statusUpdate({}, 'WebFetch: network error');
          return WEB_FETCH_UNREACHABLE_MSG;
        }

        // Runs after the network-pattern return so a matching message keeps the friendly result.
        // Still a failed tool call, so a Firecrawl outage stays visible to the model; only the log
        // level changes. ExpectedToolError keeps the message and lets the adapter warn, not error.
        if (error instanceof RefusedFetchTargetError || firecrawlStatus === 500) {
          // Refused targets are already logged by the SSRF guard.
          if (!(error instanceof RefusedFetchTargetError)) {
            context.logger.warn('WebFetch expected upstream failure', { url: params.url, error: errorMessage });
          }
          await context.statusUpdate({}, `WebFetch failed: ${errorMessage}`);
          throw new ExpectedToolError(errorMessage);
        }

        // Unexpected errors - log as error and rethrow
        context.logger.error('WebFetch error:', error);
        await context.statusUpdate({}, `WebFetch failed: ${errorMessage}`);
        throw error;
      }
    },
    validateResult: validateWebFetchResult,
    toolSchema: {
      name: 'web_fetch',
      description:
        'Fetches and reads the content of a specific URL that the user provides. Use this when the user gives you a direct URL link (e.g., "fetch https://example.com", "read this article https://...", "summarize the content at https://..."). This tool downloads the page content and converts it to markdown for you to read. Long pages are returned in chunks: if the result ends with a "[web_fetch: ... offset=N ...]" marker, more content remains - call web_fetch again with the same url and that offset to read the next chunk (repeat until there is no marker to read the whole page). You can then answer questions, summarize, or extract information from the content yourself. DO NOT use web_search when the user provides a specific URL - always use web_fetch instead.',
      parameters: {
        type: 'object',
        properties: {
          url: {
            type: 'string',
            format: 'uri',
            description: 'The URL to fetch content from (must be http or https)',
          },
          offset: {
            type: 'integer',
            minimum: 0,
            description:
              "Character offset to start reading from. Omit (or 0) for the start of the page; to continue a long page, pass the offset value from the previous result's [web_fetch: ... offset=N ...] continuation marker.",
          },
        },
        required: ['url'],
      },
    },
  }),
};
