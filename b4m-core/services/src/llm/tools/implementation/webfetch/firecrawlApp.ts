import FirecrawlDefault from '@mendable/firecrawl-js';
import { refuseFetch, resolveAndVetUrl } from './ssrfGuard';

// The slice of the firecrawl-js v2 client this wrapper calls, declared locally so the published .d.ts
// never imports @mendable/firecrawl-js (its types drag in DOM-only event listener types).
interface FirecrawlV2Client {
  scrape: (url: string, options?: FirecrawlScrapeParams & { autoResume?: boolean }) => Promise<FirecrawlScrapeResult>;
  search: (query: string) => Promise<{ web?: FirecrawlV2SearchHit[] }>;
}

// A plain search yields url/title/description; a search that also scrapes yields Documents, which
// carry the same fields under `metadata`.
interface FirecrawlV2SearchHit {
  url?: string;
  title?: string;
  description?: string;
  metadata?: { url?: string; title?: string; description?: string };
}

type FirecrawlAppCtor = new (config: FirecrawlAppConfig) => FirecrawlV2Client;

/**
 * Resolves the Firecrawl constructor regardless of module-interop regime.
 *
 * firecrawl-js ships an `__esModule` CJS build that exports the class via
 * `exports.default`. Rolldown's CJS output (the built @bike4mind/services dist)
 * uses node-mode interop (`__toESM(mod, 1)`), which binds a default import to the
 * package's entire module.exports instead of `exports.default` - so `new` on the
 * raw binding throws "is not a constructor" (as hit by the QuestProcessor service,
 * which loads the .cjs dist via tsx). Bundlers that honor `__esModule` (vitest,
 * webpack) and the real ESM build bind the class directly. This picks the class
 * in both regimes.
 */
export function resolveFirecrawlApp(moduleBinding: unknown): FirecrawlAppCtor {
  const namespace = moduleBinding as { default?: FirecrawlAppCtor };
  return namespace.default ?? (moduleBinding as FirecrawlAppCtor);
}

// satisfies: fails the build if a firecrawl-js upgrade stops fitting FirecrawlV2Client.
export const FirecrawlApp = resolveFirecrawlApp(FirecrawlDefault satisfies FirecrawlAppCtor);

export interface FirecrawlAppConfig {
  apiKey?: string;
  apiUrl?: string;
}

/** Scrape options in firecrawl-js v2 form; passed through to the client unchanged. */
export interface FirecrawlScrapeParams {
  formats?: ('markdown' | 'html' | 'screenshot')[];
  timeout?: number;
  onlyMainContent?: boolean;
  maxAge?: number;
  /** Render as a phone (affects the screenshot's viewport). */
  mobile?: boolean;
  storeInCache?: boolean;
  /** Milliseconds to let client-side rendering settle before the page is captured. */
  waitFor?: number;
  actions?: ({ type: 'wait'; milliseconds: number } | { type: 'scroll'; direction: 'up' | 'down' })[];
}

export interface FirecrawlScrapeResult {
  markdown?: string;
  html?: string;
  /** Hosted URL of the first-screen (viewport) screenshot; present only when 'screenshot' was requested. */
  screenshot?: string;
  /** `statusCode` is the HTTP status the TARGET page answered with; Firecrawl's own failures are thrown, never reported here. */
  metadata?: { title?: string; statusCode?: number; [key: string]: unknown };
}

// The slice of the Firecrawl client services call (the guarded wrapper createFirecrawlApp returns).
export interface FirecrawlClient {
  scrapeUrl: (url: string, params?: FirecrawlScrapeParams) => Promise<FirecrawlScrapeResult>;
  search: (query: string) => Promise<{ data: { url?: string; title?: string; description?: string }[] }>;
}

/**
 * Build a Firecrawl client from resolved config, or null when neither an API key nor a custom API
 * URL is set - the caller then falls back to plain fetch (self-host without Firecrawl). firecrawl-js
 * allows a keyless client when apiUrl targets a self-hosted instance (not api.firecrawl.dev).
 *
 * Returns a guarded wrapper, not the raw client: `scrapeUrl` pre-flights the target through the SSRF
 * guard so every caller inherits it, and only `scrapeUrl`/`search` are exposed (the FirecrawlClient
 * slice services use).
 */
export function createFirecrawlApp(config: FirecrawlAppConfig): FirecrawlClient | null {
  if (!config.apiKey && !config.apiUrl) return null;
  const app = new FirecrawlApp({ apiKey: config.apiKey, apiUrl: config.apiUrl });
  return {
    // Guarded here so every Firecrawl caller (web_fetch, deep research, the research engine)
    // inherits it: a self-hosted instance fetches from inside our network, so a private target is
    // an SSRF. Pre-flight only - Firecrawl re-resolves DNS itself, which we cannot pin.
    scrapeUrl: async (url, params) => {
      const vetted = await resolveAndVetUrl(new URL(url));
      // A private or protocol-refused target is permanent (no retry); a DNS hiccup is not, so it
      // keeps the caller's normal retry path (see refuseFetch).
      if (!vetted.safe) throw refuseFetch(url, vetted);
      // autoResume would make the SDK sleep and re-poll a timed-out scrape for minutes, past the
      // caller's own deadline; a timeout should surface at once.
      return app.scrape(url, { ...params, autoResume: false });
    },
    search: async query => {
      const { web = [] } = await app.search(query);
      return {
        data: web.map(hit => ({
          url: hit.url ?? hit.metadata?.url,
          title: hit.title ?? hit.metadata?.title,
          description: hit.description ?? hit.metadata?.description,
        })),
      };
    },
  };
}
