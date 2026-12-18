/**
 * GET /api/status/<file> - the public status files for a deployment with no status site.
 *
 * Read-only and anonymous: it serves the stored public projection by a fixed set of names and never
 * returns error text. Answers 404 where a status site is configured and while the page is disabled.
 * Each file is kept in memory per instance and refreshed from the database at most every 10 seconds,
 * so a database outage serves the last copy (its probesAsOf makes the page show stale) or a fixed 503.
 */
import { createHash } from 'node:crypto';
import type { NextApiRequest, NextApiResponse } from 'next';
import {
  ECOSYSTEM_INDEX_FILE,
  LenientPublicEcosystemIndexSchema,
  LenientPublicEcosystemProductSchema,
  PUBLIC_INCIDENT_ID_PATTERN,
  PUBLIC_SLUG_PATTERN,
  STATUS_HARD_STALE_AFTER_SECONDS,
  ecosystemProductFile,
  parsePublicFile,
  type PublicFileKind,
  type PublicEcosystemProduct,
  type PublicIncidentDetail,
  type PublicIncidentsIndex,
  type PublicSummary,
} from '@bike4mind/common/status';
import { StatusSnapshot, adminSettingsRepository } from '@bike4mind/database';
import { connectDB } from '@bike4mind/database/connect';
import { Logger } from '@bike4mind/observability';
import { getSettingsMap, getSettingsValue } from '@bike4mind/utils';
import {
  buildAtomFeed,
  buildFeedInput,
  buildProductFeedInput,
  buildRssFeed,
  feedIncidentIds,
  feedIncidentIdsFor,
} from '@bike4mind/server-utils/status/feeds';
import { badgeStateFor, renderStatusBadge, renderUnknownBadge } from '@bike4mind/server-utils/status/badge';
import { statusSiteConfigured } from '@bike4mind/server-utils/status/config';
import { Config } from '@bike4mind/server-utils/utils/config';

const logger = new Logger({ metadata: { service: 'publicStatusFiles' } });

const REFRESH_MS = 10_000;
const READ_DEADLINE_MS = 2_500;
const MAX_CACHED_FILES = 256;
const MAX_MISSES = 512;
const MISS_TTL_MS = 5_000;
// Past this age without a successful read a copy is no longer served, so the page can reach unavailable.
const MAX_COPY_AGE_MS = STATUS_HARD_STALE_AFTER_SECONDS * 1000;

type StoredKind = Exclude<PublicFileKind, 'breakglass' | 'external'> | 'ecosystemIndex' | 'ecosystemProduct';
type FeedFormat = 'atom' | 'rss';
export type Target =
  | { type: 'stored'; kind: StoredKind; key: string; fixed: boolean }
  | { type: 'feed'; format: FeedFormat }
  | { type: 'productFeed'; slug: string; format: FeedFormat }
  | { type: 'badge'; slug: string };

const SHORT = 'public, max-age=15, stale-if-error=86400';
const MEDIUM = 'public, max-age=60, stale-if-error=86400';
const CACHE_CONTROL = {
  summary: SHORT,
  statusJson: 'public, max-age=15',
  incidents: MEDIUM,
  incident: MEDIUM,
  uptime: MEDIUM,
  archive: 'public, max-age=300',
  ecosystemIndex: MEDIUM,
  ecosystemProduct: MEDIUM,
  feed: 'public, max-age=60',
  badge: 'public, max-age=60',
} as const;

// Must match the status site's badge edge function (b4m-core/common/src/status/badgeEdge.ts).
const BADGE_CSP = "default-src 'none'; style-src 'unsafe-inline'";
const BADGE_TYPE = 'image/svg+xml';

const FIXED_NAMES: Readonly<Record<string, Target>> = {
  'summary.json': { type: 'stored', kind: 'summary', key: 'summary.json', fixed: true },
  'status.json': { type: 'stored', kind: 'statusJson', key: 'status.json', fixed: true },
  'incidents.json': { type: 'stored', kind: 'incidents', key: 'incidents.json', fixed: true },
  'uptime.json': { type: 'stored', kind: 'uptime', key: 'uptime.json', fixed: true },
  'feed.atom': { type: 'feed', format: 'atom' },
  'feed.rss': { type: 'feed', format: 'rss' },
};

/** A path segment cannot carry a slash, so per-incident and archive files use flat names. */
function resolveTarget(name: string): Target | null {
  if (name.length > 64) return null;
  const fixed = Object.hasOwn(FIXED_NAMES, name) ? FIXED_NAMES[name] : undefined;
  if (fixed) return fixed;
  const incident = /^incident-([a-z0-9]+)\.json$/.exec(name);
  if (incident && PUBLIC_INCIDENT_ID_PATTERN.test(incident[1])) {
    return { type: 'stored', kind: 'incident', key: `incidents/${incident[1]}.json`, fixed: false };
  }
  const archive = /^archive-(\d{4})\.json$/.exec(name);
  if (archive) return { type: 'stored', kind: 'archive', key: `archive/${archive[1]}.json`, fixed: false };
  return null;
}

/**
 * `index.json`, `products/<slug>.json`, a product feed (`products/<slug>.atom|rss`) or a product badge
 * (`badges/<slug>.svg`), under /api/status/ecosystem/.
 */
export function resolveEcosystemTarget(segments: readonly string[]): Target | null {
  if (segments.length === 1 && segments[0] === 'index.json') {
    return { type: 'stored', kind: 'ecosystemIndex', key: ECOSYSTEM_INDEX_FILE, fixed: true };
  }
  const product = segments.length === 2 && segments[0] === 'products' ? /^(.+)\.json$/.exec(segments[1]) : null;
  if (product && PUBLIC_SLUG_PATTERN.test(product[1])) {
    return { type: 'stored', kind: 'ecosystemProduct', key: ecosystemProductFile(product[1]), fixed: false };
  }
  const feed = segments.length === 2 && segments[0] === 'products' ? /^(.+)\.(atom|rss)$/.exec(segments[1]) : null;
  if (feed && PUBLIC_SLUG_PATTERN.test(feed[1])) {
    return { type: 'productFeed', slug: feed[1], format: feed[2] as FeedFormat };
  }
  const badge = segments.length === 2 && segments[0] === 'badges' ? /^(.+)\.svg$/.exec(segments[1]) : null;
  if (badge && PUBLIC_SLUG_PATTERN.test(badge[1])) return { type: 'badge', slug: badge[1] };
  return null;
}

function parseStored(kind: StoredKind, input: unknown): { ok: true; data: unknown } | { ok: false } {
  if (kind === 'ecosystemIndex' || kind === 'ecosystemProduct') {
    const schema = kind === 'ecosystemIndex' ? LenientPublicEcosystemIndexSchema : LenientPublicEcosystemProductSchema;
    const parsed = schema.safeParse(input);
    return parsed.success ? { ok: true, data: parsed.data } : { ok: false };
  }
  const parsed = parsePublicFile(kind, input, 'lenient');
  return parsed.ok ? { ok: true, data: parsed.data } : { ok: false };
}

interface Cached {
  /** Null while the fixed file does not exist. */
  body: string | null;
  etag: string | null;
  /** Last attempt to read it, successful or not. */
  checkedAt: number;
  /** Last successful read. */
  verifiedAt: number;
}

// The fixed files are never evicted, so a flood of distinct incident or archive names cannot remove the
// copy that serves an outage. Everything else shares a bounded LRU, and misses get a short-lived entry.
const fixedFiles = new Map<string, Cached>();
const files = new Map<string, Cached>();
const misses = new Map<string, number>();
const inflight = new Map<string, Promise<Cached | null>>();
let enabledRead: Promise<boolean> | null = null;
let publicEnabled: { value: boolean; checkedAt: number } | null = null;
const feedMemo = new Map<string, { builtAt: number; sig: string; body: string; type: string }>();

function remember(key: string, fixed: boolean, entry: Cached) {
  if (fixed) {
    fixedFiles.set(key, entry);
    return;
  }
  files.delete(key);
  files.set(key, entry);
  if (files.size > MAX_CACHED_FILES) files.delete(files.keys().next().value as string);
}

function rememberMiss(key: string, now: number) {
  misses.delete(key);
  misses.set(key, now);
  if (misses.size > MAX_MISSES) misses.delete(misses.keys().next().value as string);
}

const connect = () => connectDB(Config.MONGODB_URI.replace('%STAGE%', Config.STAGE));

function withDeadline<T>(work: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('deadline')), READ_DEADLINE_MS);
    work.then(
      value => {
        clearTimeout(timer);
        resolve(value);
      },
      error => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

const errorClass = (error: unknown) => (error instanceof Error ? error.name : 'unknown');

async function refreshEnabled(): Promise<boolean> {
  await connect();
  const settings = await getSettingsMap(
    { adminSettings: adminSettingsRepository },
    { names: ['statusPagePublicEnabled'], skipCache: true }
  );
  return getSettingsValue('statusPagePublicEnabled', settings, false) === true;
}

/** True or false from the setting, the last known value when the read fails, null when neither exists. */
async function readEnabled(): Promise<boolean | null> {
  if (publicEnabled && Date.now() - publicEnabled.checkedAt < REFRESH_MS) return publicEnabled.value;
  if (!enabledRead) {
    const attempt: Promise<boolean> = withDeadline(refreshEnabled())
      .then(value => {
        publicEnabled = { value, checkedAt: Date.now() };
        return value;
      })
      .catch(error => {
        logger.warn('status public setting read failed', { errorClass: errorClass(error) });
        throw error;
      })
      .finally(() => {
        if (enabledRead === attempt) enabledRead = null;
      });
    enabledRead = attempt;
  }
  try {
    return await enabledRead;
  } catch {
    if (publicEnabled) publicEnabled.checkedAt = Date.now();
    return publicEnabled ? publicEnabled.value : null;
  }
}

/** The previous copy, while it is still young enough to serve, with its next retry pushed out. */
function fallback(key: string, fixed: boolean): Cached {
  const previous = (fixed ? fixedFiles : files).get(key);
  const now = Date.now();
  if (!previous || previous.body === null || now - previous.verifiedAt > MAX_COPY_AGE_MS)
    throw new Error('unavailable');
  remember(key, fixed, { ...previous, checkedAt: now });
  return previous;
}

/** Reads one stored file, re-parsed with the lenient schema so only known fields are ever served. */
async function fetchStored(key: string, kind: StoredKind, fixed: boolean): Promise<Cached | null> {
  await connect();
  const doc = await StatusSnapshot.findOne({ key }).select('body etag').lean<{ body: string; etag: string } | null>();
  const now = Date.now();
  if (!doc) return fixed ? { body: null, etag: null, checkedAt: now, verifiedAt: now } : null;
  const parsed = parseStored(kind, JSON.parse(doc.body));
  if (!parsed.ok) throw new Error('stored file failed its schema');
  return { body: JSON.stringify(parsed.data), etag: doc.etag, checkedAt: now, verifiedAt: now };
}

async function load(key: string, kind: StoredKind, fixed: boolean): Promise<Cached | null> {
  const now = Date.now();
  const hit = (fixed ? fixedFiles : files).get(key);
  if (hit && now - hit.checkedAt < REFRESH_MS) return hit;
  const missedAt = misses.get(key);
  if (!fixed && missedAt !== undefined && now - missedAt < MISS_TTL_MS) return null;
  const pending = inflight.get(key);
  if (pending) return pending;

  // The shared attempt owns the deadline. Late database replies cannot publish into the cache.
  const attempt: Promise<Cached | null> = withDeadline(fetchStored(key, kind, fixed))
    .then(entry => {
      if (entry === null) {
        files.delete(key);
        rememberMiss(key, Date.now());
      } else {
        remember(key, fixed, entry);
        misses.delete(key);
      }
      return entry;
    })
    .catch(error => {
      logger.warn('status public file read failed', { key, errorClass: errorClass(error) });
      return fallback(key, fixed);
    })
    .finally(() => {
      if (inflight.get(key) === attempt) inflight.delete(key);
    });
  inflight.set(key, attempt);
  return attempt;
}

const sha = (value: string) => createHash('sha256').update(value).digest('hex');

const FEED_TYPE: Record<FeedFormat, string> = {
  atom: 'application/atom+xml; charset=utf-8',
  rss: 'application/rss+xml; charset=utf-8',
};

/** The hub feed, or one product's feed when `slug` is set; null when an input file (or the product) is missing. */
async function loadFeed(format: FeedFormat, slug?: string): Promise<{ body: string; type: string } | null> {
  const memoKey = slug === undefined ? format : `${slug}:${format}`;
  const memo = feedMemo.get(memoKey);
  if (memo && Date.now() - memo.builtAt < REFRESH_MS) return memo;

  const [summaryFile, incidentsFile, productFile] = await Promise.all([
    load('summary.json', 'summary', true),
    load('incidents.json', 'incidents', true),
    slug === undefined ? null : load(ecosystemProductFile(slug), 'ecosystemProduct', false),
  ]);
  if (!summaryFile?.body || !incidentsFile?.body) return null;
  if (slug !== undefined && !productFile?.body) return null;
  const summary = JSON.parse(summaryFile.body) as PublicSummary;
  const index = JSON.parse(incidentsFile.body) as PublicIncidentsIndex;
  const product = productFile?.body ? (JSON.parse(productFile.body) as PublicEcosystemProduct) : null;
  const ids = product ? feedIncidentIdsFor(index, product.product.dependsOn) : feedIncidentIds(index);
  const loaded = await Promise.all(ids.map(id => load(`incidents/${id}.json`, 'incident', false).catch(() => null)));
  const present = loaded.filter((file): file is Cached => file?.body != null);

  const sig = [summaryFile.etag, incidentsFile.etag, productFile?.etag ?? '', ...present.map(file => file.etag)].join(
    '|'
  );
  if (memo?.sig === sig) {
    memo.builtAt = Date.now();
    return memo;
  }
  const appUrl = summary.page.appUrl.replace(/\/+$/, '');
  const details = present.map(file => JSON.parse(file.body as string) as PublicIncidentDetail);
  const siteUrl = `${appUrl}/status`;
  const input = product
    ? buildProductFeedInput(
        product,
        summary,
        index,
        details,
        siteUrl,
        `${appUrl}/api/status/ecosystem/products/${product.product.slug}.${format}`
      )
    : buildFeedInput(summary, index, details, siteUrl, `${appUrl}/api/status/feed.${format}`);
  const built = {
    builtAt: Date.now(),
    sig,
    type: FEED_TYPE[format],
    body: format === 'atom' ? buildAtomFeed(input) : buildRssFeed(input),
  };
  feedMemo.set(memoKey, built);
  return built;
}

function fixed(res: NextApiResponse, status: 404 | 405 | 503, error: string) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (status === 405) res.setHeader('Allow', 'GET, HEAD');
  return res.status(status).json({ error });
}

function etagMatches(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  if (header.trim() === '*') return true;
  return header.split(',').some(candidate => candidate.trim().replace(/^W\//, '') === etag);
}

function sendBadge(req: NextApiRequest, res: NextApiResponse, svg: string, cache: string) {
  const etag = `"${sha(svg)}"`;
  res.setHeader('Content-Type', BADGE_TYPE);
  res.setHeader('Cache-Control', cache);
  res.setHeader('Content-Security-Policy', BADGE_CSP);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('ETag', etag);
  if (etagMatches(req.headers['if-none-match'], etag)) return res.status(304).end();
  res.status(200);
  return req.method === 'HEAD' ? res.end() : res.send(svg);
}

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  const name = typeof req.query.file === 'string' ? req.query.file : '';
  return serveStatusTarget(req, res, resolveTarget(name));
}

/** Shared with the ecosystem route, which resolves its own nested names. */
export async function serveStatusTarget(req: NextApiRequest, res: NextApiResponse, target: Target | null) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return fixed(res, 405, 'method_not_allowed');
  if (!target || statusSiteConfigured()) return fixed(res, 404, 'not_found');

  const enabled = await readEnabled();
  if (enabled === null) return fixed(res, 503, 'unavailable');
  if (!enabled) return fixed(res, 404, 'not_found');

  let served: { body: string; etag: string; type: string; cache: string } | null;
  try {
    if (target.type === 'badge') {
      const entry = await load(ecosystemProductFile(target.slug), 'ecosystemProduct', false).catch(() => undefined);
      // A read failure shows unknown rather than an error, and is never cached.
      if (entry === undefined) return sendBadge(req, res, renderUnknownBadge(), 'no-store');
      if (!entry?.body) return fixed(res, 404, 'not_found');
      const product = JSON.parse(entry.body) as PublicEcosystemProduct;
      const svg = renderStatusBadge({ label: product.product.name, state: badgeStateFor(product, Date.now()) });
      return sendBadge(req, res, svg, CACHE_CONTROL.badge);
    }
    if (target.type === 'stored') {
      const entry = await load(target.key, target.kind, target.fixed);
      served =
        !entry || entry.body === null || entry.etag === null
          ? null
          : {
              body: entry.body,
              etag: `"${entry.etag}"`,
              type: 'application/json; charset=utf-8',
              cache: CACHE_CONTROL[target.kind],
            };
    } else {
      const feed = await loadFeed(target.format, target.type === 'productFeed' ? target.slug : undefined);
      served = feed && { body: feed.body, type: feed.type, etag: `"${sha(feed.body)}"`, cache: CACHE_CONTROL.feed };
    }
  } catch {
    return fixed(res, 503, 'unavailable');
  }
  if (!served) return fixed(res, 404, 'not_found');

  res.setHeader('Content-Type', served.type);
  res.setHeader('Cache-Control', served.cache);
  res.setHeader('ETag', served.etag);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (etagMatches(req.headers['if-none-match'], served.etag)) return res.status(304).end();
  res.status(200);
  return req.method === 'HEAD' ? res.end() : res.send(served.body);
}
