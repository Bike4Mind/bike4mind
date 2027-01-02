import { z } from 'zod';
import { VisibilitySchema } from './artifacts';
import { CommentPolicySchema } from './annotation';
import { ArtifactTypeSchema } from '../types/entities/ArtifactTypes';
import { CitableSourceSchema } from './promptMeta';

/**
 * Published-artifact schemas - the B4M instantiation of the `artifact-publishing`
 * blueprint (MillionOnMars/blueprints, extracted from Polaris Publish v1).
 *
 * The blueprint expresses scope/visibility as open string vocabularies; B4M
 * binds them to its own enums:
 *   scope tier  ∈ { user, project, organization }
 *   visibility  ∈ { private, project, organization, public }   (ordered ladder)
 *
 * Unlike Polaris (bundles only), B4M publishes three SOURCE kinds through one
 * record: a rich HTML `bundle`, a chat `reply`, or a `fabfile`. The `source`
 * discriminator records provenance; `bundle` artifacts get the full
 * upload->validate->serve pipeline, while `reply`/`fabfile` are server-rendered
 * viewer pages.
 */

// ─── Scope ──────────────────────────────────────────────────────────────────

/** Refusal `code` when a page would be shared with an organization its publisher does not currently belong to. */
export const NOT_ORGANIZATION_MEMBER_CODE = 'not_organization_member';

export const PublishScopeTierSchema = z.enum(['user', 'project', 'organization']);
export type PublishScopeTier = z.infer<typeof PublishScopeTierSchema>;

/**
 * Whose name a page is published under. Absent means the person in `ownerId`; 'organization' is an official
 * post of the org in `scopeId`, always organization tier and open-public. Fixed when the page is created.
 */
export const PublishedAsSchema = z.enum(['organization']);
export type PublishedAs = z.infer<typeof PublishedAsSchema>;

/** URL prefix per tier - used to build the public `/p/...` path. */
export const SCOPE_URL_PREFIX: Record<PublishScopeTier, string> = {
  user: '/p/u',
  project: '/p/pj',
  organization: '/p/o',
};

// ─── Visibility (ordered ladder, most- to least-restricted) ───────────────────

export { VisibilitySchema as PublishVisibilitySchema };
export type PublishVisibility = z.infer<typeof VisibilitySchema>;

/** Ordered most-restricted to least-restricted. The serve gate and list filter
 *  reason about "is this rung at least as open as X". */
export const VISIBILITY_ORDER: readonly PublishVisibility[] = ['private', 'project', 'organization', 'public'] as const;

/** Per-tier publish policy: default visibility + the overrides a publisher may pick.
 *  'private' (owner/admin only, see checkVisibility) is valid at every tier, so an owner can
 *  always take any page they published - Team and project pages included - back to Private. */
export const SCOPE_POLICY: Record<
  PublishScopeTier,
  { defaultVisibility: PublishVisibility; allowedOverrides: readonly PublishVisibility[] }
> = {
  user: { defaultVisibility: 'private', allowedOverrides: ['private', 'organization', 'public'] },
  project: { defaultVisibility: 'project', allowedOverrides: ['private', 'project', 'organization', 'public'] },
  organization: {
    defaultVisibility: 'organization',
    allowedOverrides: ['private', 'organization', 'public'],
  },
};

export const AgentUpdatePermissionSchema = z.object({
  visibility: VisibilitySchema,
  grantedBy: z.string(),
  grantedAt: z.date(),
});
export type AgentUpdatePermission = z.infer<typeof AgentUpdatePermissionSchema>;

/**
 * True while the page sits at the visibility its standing agent permission was granted at. Not a lapse: the
 * grant is honored again if the page returns to that visibility.
 */
export function isAgentUpdatePermissionLive(page: {
  visibility?: string | null;
  agentUpdatePermission?: { visibility: string } | null;
}): boolean {
  return !!page.agentUpdatePermission && page.agentUpdatePermission.visibility === page.visibility;
}

// ─── Source provenance (B4M-specific) ─────────────────────────────────────────

export const PublishSourceKindSchema = z.enum(['bundle', 'reply', 'fabfile']);
export type PublishSourceKind = z.infer<typeof PublishSourceKindSchema>;

export const PublishSourceSchema = z.object({
  kind: PublishSourceKindSchema,
  /** Set when kind === 'bundle' and the bundle was generated from a B4M artifact. */
  artifactId: z.string().optional(),
  /** Set when kind === 'reply'. */
  sessionId: z.string().optional(),
  messageId: z.string().optional(),
  /** Set when kind === 'fabfile'. */
  fabFileId: z.string().optional(),
  /**
   * Set when the uploaded index.html is RAW artifact content that finalize must render into the
   * canonical published page server-side, rather than an already-inert bundle. `react` transpiles
   * to a self-contained inert HTML bundle (issue #21); every other type is wrapped by
   * `renderArtifactIndexHtml`. Absent when the upload is already the final page (a client that
   * still renders before upload), in which case finalize serves its bytes unchanged.
   */
  artifactType: ArtifactTypeSchema.optional(),
  /**
   * Set on a multi-file React publish: the identifiers of the sibling artifacts the entry imports.
   * The upload is then a JSON `{ entry, files }` body (apps/client/app/utils/reactArtifactPublish.ts),
   * and a refresh re-reads each sibling by these identifiers within the entry artifact's session.
   */
  reactSiblings: z.array(z.string().min(1).max(200)).max(50).optional(),
});
export type PublishSource = z.infer<typeof PublishSourceSchema>;

// ─── Bundle manifest + integrity ──────────────────────────────────────────────

export const ArtifactFileSchema = z.object({
  path: z.string(), // relative to bundle root, e.g. 'index.html', 'assets/style.css'
  size: z.int().nonnegative(),
  mimeType: z.string(),
  sha256: z.string(),
});
export type ArtifactFile = z.infer<typeof ArtifactFileSchema>;

export const ArtifactVersionMetaSchema = z.object({
  publishedAt: z.date(),
  publishedBy: z.string(),
  size: z.object({ totalBytes: z.int().nonnegative(), fileCount: z.int().nonnegative() }),
  sha256Index: z.string(),
  /** Byte length of this version's index.html, the only file archived to `versions/{sha256Index}.html`
   *  once the version is replaced (`size` is the whole bundle). Counts toward the owner's storage
   *  quota while the version is not current. Absent on entries recorded before it was tracked. */
  indexBytes: z.int().nonnegative().optional(),
});
export type ArtifactVersionMeta = z.infer<typeof ArtifactVersionMetaSchema>;

/** One no-sign-in share link. `token` is the capability itself and is stripped from every
 *  serialized response, so it is optional here: an owner-facing read carries the metadata
 *  (id to revoke by, timestamps, per-link view count) with no token at all. `id` is the
 *  subdocument `_id`, rendered as a string. */
export const ShareTokenEntrySchema = z.object({
  id: z.string().optional(),
  token: z.string().optional(),
  createdAt: z.date().optional(),
  revokedAt: z.date().nullish(),
  expiresAt: z.date().nullish(),
  viewCount: z.int().nonnegative().prefault(0),
  lastViewedAt: z.date().nullish(),
});
export type ShareTokenEntry = z.infer<typeof ShareTokenEntrySchema>;

// ─── Slug rules ────────────────────────────────────────────────────────────────

/** Reserved slugs - must include every tier URL token so a slug can't shadow routing. */
export const RESERVED_SLUGS: readonly string[] = [
  'api',
  'admin',
  'static',
  'p',
  'u',
  'o',
  'pj',
  'r',
  'f',
  'a',
  '_next',
  'health',
];

/** Error `code` the publish routes put on a 403/409 when a slug belongs to another publisher. */
export const SLUG_OWNED_BY_OTHER = 'slug_owned_by_other';

export const SlugSchema = z
  .string()
  .min(3)
  .max(64)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'slug must be lowercase kebab-case')
  .refine(s => !RESERVED_SLUGS.includes(s), { message: 'slug is reserved' });

// ─── Bundle limits + MIME allowlist (publish-time guardrails) ──────────────────

export const PUBLISH_LIMITS = {
  maxFiles: 50,
  maxBundleBytes: 50 * 1024 * 1024, // 50 MB
  maxFileBytes: 10 * 1024 * 1024, // 10 MB
} as const;

/**
 * Cumulative per-owner publish quotas, distinct from the
 * per-bundle `PUBLISH_LIMITS` above. These cap how much a single user (or a
 * single organization scope) may host in aggregate.
 *
 * The byte cap is the cost guard. There is deliberately no page-count cap: a
 * count adds nothing to the byte bound, and it stops the heaviest sharers.
 * Abuse (phishing hosting) is handled per page by report and takedown, not by
 * a lifetime quota. How often a user may publish is `PUBLISH_RATE_LIMITS`
 * below; API-key callers are additionally metered per key by `apiKeyRateLimit`.
 *
 * Enforcement is aggregate-on-read: at publish time we sum `size.totalBytes`
 * plus archived page versions (see `ArtifactVersionMetaSchema.indexBytes`)
 * for the owner's active rows, then compare against these caps. Two
 * concurrent publishes can each read stale usage and both pass, so the true
 * ceiling may be briefly exceeded by roughly one in-flight bundle. That
 * overshoot is acceptable for a cost guard (it is not a billing
 * boundary); a hard limit would require transactional reservation.
 *
 * `user` caps apply to every artifact a user owns (by `ownerId`), regardless of
 * the scope it was published into. `org` caps apply to artifacts published into
 * an organization scope (`tier: 'organization'`, `scopeId: <orgId>`). A publish
 * into an org scope is checked against BOTH ladders.
 *
 * Values are deliberately generous and are intended to be tunable.
 */
export const PUBLISH_QUOTAS = {
  user: {
    maxTotalBytes: 500 * 1024 * 1024, // 500 MB
  },
  org: {
    maxTotalBytes: 5 * 1024 * 1024 * 1024, // 5 GB
  },
} as const;

export type PublishQuotaScope = keyof typeof PUBLISH_QUOTAS;

/**
 * Per-user daily publish allowance: how many publish actions one user may take in any rolling
 * `windowMs`, counted across the publish write routes (upload-url, reply, fabfile, revise,
 * restore, an artifact PATCH that widens exposure, a share-link mint including rotate and
 * additional). finalize is not counted, since every draft it promotes came from a counted
 * upload-url. An action that fails or is refused after it was counted, before anything is
 * published, is handed back, except that a revise attempt that reaches the model keeps its count.
 * Accounts younger than `newAccount.maxAgeMs` (by the user's `createdAt`) get the lower
 * `newAccount.maxActions`. API-key callers count toward the key owner's allowance. Admins are
 * exempt. Enforced by apps/client/server/services/publish/publishRateLimit.ts.
 */
export const PUBLISH_RATE_LIMITS = {
  windowMs: 24 * 60 * 60 * 1000, // rolling 24 hours
  maxActions: 200,
  newAccount: {
    maxAgeMs: 7 * 24 * 60 * 60 * 1000, // 7 days
    maxActions: 20,
  },
} as const;

/** Error `code` on the 429 a publish write route answers once `PUBLISH_RATE_LIMITS` is used up. */
export const PUBLISH_RATE_LIMITED = 'publish_rate_limited';

/**
 * A wait in words: whole minutes (rounded up, never zero) up to an hour, then "about N hours"
 * (rounded to the nearest hour). The exact wait travels separately as `Retry-After` seconds.
 */
export function formatPublishWait(retryAfterSeconds: number): string {
  const seconds = Number.isFinite(retryAfterSeconds) ? retryAfterSeconds : 0;
  if (seconds > 60 * 60) {
    const hours = Math.round(seconds / (60 * 60));
    return `about ${hours} ${hours === 1 ? 'hour' : 'hours'}`;
  }
  const minutes = Math.max(1, Math.ceil(seconds / 60));
  return `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`;
}

/** The user-facing `PUBLISH_RATE_LIMITED` refusal: the server's 429 `error`, and any client fallback. */
export function publishRateLimitMessage(retryAfterSeconds: number): string {
  return `You've published a lot today. Try again in ${formatPublishWait(retryAfterSeconds)}.`;
}

export const ALLOWED_MIME_PREFIXES: readonly string[] = ['image/', 'font/', 'audio/', 'video/'];
export const ALLOWED_MIME_EXACT: readonly string[] = [
  'text/html',
  'text/css',
  'text/plain',
  'text/markdown',
  'application/javascript',
  'application/json',
  'application/wasm',
  'application/manifest+json',
  'application/xml',
  // Every non-page bundle file is served as an attachment, so admitting a document type
  // here never lets the browser render that file on the app origin.
  'application/pdf',
  'application/octet-stream',
];

// --- Embed allowlist (publisher-controlled external framing) ---

/**
 * Exact external origins a publisher permits to embed this artifact in an iframe
 * (frame-ancestors grants). Publication-level, not version-level: the grant
 * follows the publicId across revisions and restores. Empty/absent means the
 * default posture (app host only). Only meaningful for OPEN-public artifacts
 * (public visibility AND no access gate) - a gated artifact framed cross-origin
 * cannot authenticate, so the serve route restricts emission accordingly.
 */
export const EMBED_ORIGINS_MAX = 5;

/**
 * Parse and normalize one embed origin. Format-only (host-agnostic): the
 * "not under the app or usercontent host" check needs the runtime host and lives
 * server-side. Returns the normalized `https://host[:port]` origin, or null if it
 * is not an exact https origin (no path/query/fragment/userinfo, no wildcard, no
 * IP literal, a real dotted host with a non-numeric TLD).
 */
export function parseEmbedOrigin(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null; // no mixed-content embed grants
  if (url.username || url.password) return null; // no userinfo
  if (url.search || url.hash) return null; // origin only
  if (url.pathname !== '/' && url.pathname !== '') return null; // no path
  const host = url.hostname;
  if (host.includes('*')) return null; // no wildcards
  if (host.startsWith('[')) return null; // no bracketed IPv6
  if (/^\d+(\.\d+){3}$/.test(host)) return null; // no IPv4 literal
  const labels = host.split('.');
  if (labels.length < 2) return null; // must be a real dotted host, not a bare label
  const tld = labels[labels.length - 1];
  if (!/[a-z]/.test(tld)) return null; // TLD must contain a letter (rejects numeric last label)
  // Reconstruct from parsed parts so the returned value is canonical.
  return url.port ? `https://${host}:${url.port}` : `https://${host}`;
}

/** True when `origin`'s host equals `host` or is a subdomain of it. Used server-side
 *  to reject grants that fall under the app or usercontent domain (which would
 *  re-open bundle-on-bundle framing through the "external" path). */
export function isOriginUnderHost(origin: string, host: string): boolean {
  const h = host
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '');
  let originHost: string;
  try {
    originHost = new URL(origin).hostname;
  } catch {
    return false;
  }
  return originHost === h || originHost.endsWith(`.${h}`);
}

/**
 * Request-time origin membership check shared by both embed surfaces (the Next
 * mint route and the Fargate chat route reach it through the app layer's
 * isEmbedOriginAllowed composition, which adds the first-party exemption), so
 * both decide "is this browser Origin approved?" identically. Normalizes the incoming raw
 * Origin via `parseEmbedOrigin` and checks exact membership against the key's
 * stored `allowedOrigins` (already normalized at write time). An unparseable
 * origin or an empty/absent allow-list yields false. Note (per the AC): a
 * non-browser client can forge Origin, so this is defense-in-depth for real
 * browsers, not the security boundary - the embed key/token is.
 */
export function isOriginPermitted(rawOrigin: string | undefined, allowedOrigins: string[] | undefined): boolean {
  if (!rawOrigin || !allowedOrigins?.length) return false;
  const normalized = parseEmbedOrigin(rawOrigin);
  if (!normalized) return false;
  return allowedOrigins.includes(normalized);
}

/** Field schema: an array of pre-normalized exact https origins, deduped, capped.
 *  The authoritative host-exclusion check is applied server-side at write time. */
export const EmbedOriginsSchema = z
  .array(z.string())
  .max(EMBED_ORIGINS_MAX)
  .transform(list => [...new Set(list.map(o => o.toLowerCase()))])
  .refine(list => list.every(o => parseEmbedOrigin(o) === o), {
    message: 'each embed origin must be an exact, normalized https origin',
  });

// --- Share image (publisher-chosen link-card image) ---

export const SHARE_IMAGE_URL_MAX_LENGTH = 2048;

/**
 * Whether a query string carries a signed-URL credential: S3/GCS presigned (`X-Amz-*`,
 * `X-Goog-*`), CloudFront signed (`Signature` with `Expires`, `Policy` or `Key-Pair-Id`)
 * or Azure SAS (`sig` with `se`). Keys are compared case-insensitively.
 */
function isSignedUrlQuery(params: URLSearchParams): boolean {
  const keys = new Set([...params.keys()].map(k => k.toLowerCase()));
  for (const key of keys) {
    if (/^x-(amz|goog)-/.test(key)) return true;
  }
  if (keys.has('signature') && (keys.has('expires') || keys.has('policy') || keys.has('key-pair-id'))) return true;
  return keys.has('sig') && keys.has('se');
}

/**
 * Parse a publisher-supplied link-card image (og:image / twitter:image). Returns the
 * normalized URL (fragment dropped), or null unless it is an absolute https URL on a real
 * DNS host that an unfurler can fetch anonymously and cache:
 *  - no userinfo, no IP literal or bare label;
 *  - not a signed, expiring link (see isSignedUrlQuery): it expires and the card breaks;
 *  - no `publish-thumbnails` path segment: artifact thumbnails are owner-only renders and
 *    must never become a public card (apps/client/server/services/publish/thumbnailUrl.ts).
 *    Must stay in sync with PUBLISH_THUMBNAIL_PREFIX in
 *    packages/server-utils/src/utils/publishThumbnails.ts, which common cannot import.
 * The serve route re-checks the stored value with this same function before emitting it.
 */
export function parseShareImageUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > SHARE_IMAGE_URL_MAX_LENGTH) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  const host = url.hostname;
  if (host.startsWith('[') || /^\d+(\.\d+){3}$/.test(host)) return null;
  const labels = host.split('.');
  if (labels.length < 2 || !/[a-z]/.test(labels[labels.length - 1])) return null;
  if (isSignedUrlQuery(url.searchParams)) return null;
  let path: string;
  try {
    path = decodeURIComponent(url.pathname).toLowerCase();
  } catch {
    return null;
  }
  if (path.split('/').includes('publish-thumbnails')) return null;
  url.hash = '';
  const normalized = url.href;
  if (normalized.length > SHARE_IMAGE_URL_MAX_LENGTH) return null;
  return normalized;
}

/** A link-card image URL as a caller sends it. No `.transform()` (public request schemas forbid
 *  one), so write sites store `parseShareImageUrl(value)`, the normalized form. */
export const ShareImageUrlSchema = z
  .string()
  .max(SHARE_IMAGE_URL_MAX_LENGTH)
  .refine(v => parseShareImageUrl(v) !== null, {
    message:
      'shareImageUrl must be an absolute https URL to a publicly reachable image (no signed or expiring links, no artifact thumbnails)',
  });

// ─── Moderation (abuse reporting + takedown) ───────────────────────

/**
 * Lifecycle from a moderation standpoint:
 *   active     - published, no open reports
 *   reported   - one or more abuse reports filed; awaiting admin review
 *   taken_down - an admin removed it (also soft-deleted, so it 404s at serve)
 */
/** The only visitor events a published artifact may report; see /api/publish/event. */
export const PublishedArtifactEventNameSchema = z.enum(['save_image', 'search']);
export type PublishedArtifactEventName = z.infer<typeof PublishedArtifactEventNameSchema>;

/** Distinct search terms kept per page; past it `searchCount` still grows but new terms are dropped. */
export const PUBLISHED_SEARCH_TERMS_CAP = 100;
export const PUBLISHED_SEARCH_TERM_MAX_LENGTH = 60;

// C0 and C1 control characters, checked after whitespace (which includes tab and newline) is collapsed.
// eslint-disable-next-line no-control-regex -- rejecting control characters is the point
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/;

/** Normalize a visitor-typed search term for aggregation, or null when it is unusable. */
export function normalizeSearchTerm(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const collapsed = raw.replace(/\s+/g, ' ').trim().toLowerCase();
  if (!collapsed || CONTROL_CHAR_RE.test(collapsed)) return null;
  const term = Array.from(collapsed).slice(0, PUBLISHED_SEARCH_TERM_MAX_LENGTH).join('').trim();
  return term || null;
}

export type PublishedSearchTermCount = { term: string; count: number };

/** The most-searched terms, highest count first (ties by term), for owner and admin listings. */
export function topSearchTerms(terms: unknown, limit = 5): PublishedSearchTermCount[] {
  if (!Array.isArray(terms)) return [];
  return terms
    .filter((t): t is PublishedSearchTermCount => typeof t?.term === 'string' && typeof t?.count === 'number')
    .map(({ term, count }) => ({ term, count }))
    .sort((a, b) => b.count - a.count || a.term.localeCompare(b.term))
    .slice(0, limit);
}

export const ModerationStatusSchema = z.enum(['active', 'reported', 'taken_down']);
export type ModerationStatus = z.infer<typeof ModerationStatusSchema>;

/** Why a viewer flagged a public page. */
export const ReportReasonSchema = z.enum(['spam', 'phishing', 'malware', 'abuse', 'copyright', 'other']);
export type ReportReason = z.infer<typeof ReportReasonSchema>;

/** Open / resolved state of an individual report record. */
export const ReportStatusSchema = z.enum(['open', 'actioned', 'dismissed']);
export type ReportStatus = z.infer<typeof ReportStatusSchema>;

export const PublishedArtifactReportSchema = z.object({
  /** The reported artifact's short id (the `/p/...` identifier). */
  publicId: z.string(),
  /** Mongo _id of the reported artifact, denormalized for admin joins. */
  artifactId: z.string(),
  /** Reporter's user id; null for anonymous/unauthenticated reports. */
  reporterId: z.string().nullish(),
  reason: ReportReasonSchema,
  details: z.string().max(2000).optional(),
  status: ReportStatusSchema.prefault('open'),
  /** Admin who actioned/dismissed the report. */
  resolvedBy: z.string().nullish(),
  resolvedAt: z.date().nullish(),
  createdAt: z.date(),
  updatedAt: z.date(),
});
export type PublishedArtifactReport = z.infer<typeof PublishedArtifactReportSchema>;

/** POST /api/publish/artifacts/:id/report body. */
export const ReportArtifactRequestSchema = z.object({
  reason: ReportReasonSchema,
  details: z.string().max(2000).optional(),
});
export type ReportArtifactRequest = z.infer<typeof ReportArtifactRequestSchema>;

// ─── The published-artifact aggregate ──────────────────────────────────────────

/** Upper bounds on a tag. Freeform, so the only limits are the ones that keep the field
 *  usable: long enough for a real phrase, short enough to render as a chip. */
export const PUBLISH_TAG_MAX_LENGTH = 40;
export const PUBLISH_TAGS_MAX = 20;

/**
 * Normalize one tag: trim, collapse internal whitespace, lowercase.
 *
 * Lowercasing is a deliberate trade. It loses the author's capitalisation ("NorthWind" stores as
 * "northwind"), and in exchange every downstream use becomes an exact match: the filter is a plain
 * equality query that can use an index, the vocabulary groups without a case-folding pass, and
 * "Security" cannot sit beside "security" as two chips meaning the same thing. Case-preserving
 * storage with case-insensitive comparison would need a collation or a parallel folded field on
 * every read path, which is a lot of machinery to keep one capital letter.
 *
 * Shared by the write paths and the client so a tag typed in the UI, sent by the CLI, or set
 * through the API all normalize identically - the alternative is two spellings of one tag
 * depending on which door it came through.
 */
export function normalizePublishTag(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ').toLowerCase();
}

/** Normalize a whole list, drop blanks, dedupe (stable, first occurrence wins), and cap. */
export function normalizePublishTags(raw: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const t of raw) {
    const tag = normalizePublishTag(t);
    if (!tag || tag.length > PUBLISH_TAG_MAX_LENGTH || seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
    if (out.length >= PUBLISH_TAGS_MAX) break;
  }
  return out;
}

/**
 * A tag list as it arrives from a caller, BEFORE normalization. Deliberately not a `.transform()` -
 * the API-contract conventions forbid those in a public request schema - so callers validate here
 * and normalize explicitly with normalizePublishTags at the write site.
 *
 * The raw bound is deliberately looser than the stored one. normalizePublishTag trims and collapses
 * whitespace first, so a 40-character tag pasted with a trailing space is 41 raw and would 400 on a
 * value that stores perfectly in range. Letting the normalizer be the single authority on shape
 * means the schema only has to reject the absurd; it drops anything still over the real limit.
 */
const RAW_TAG_SLACK = 20;
export const PublishTagsSchema = z.array(z.string().max(PUBLISH_TAG_MAX_LENGTH + RAW_TAG_SLACK)).max(PUBLISH_TAGS_MAX);

/** How many UTC days of `dailyViews` a published page keeps. */
export const DAILY_VIEWS_KEPT = 30;

export const DailyViewBucketSchema = z.object({
  /** `YYYY-MM-DD`, UTC. */
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  count: z.int().nonnegative(),
});
export type DailyViewBucket = z.infer<typeof DailyViewBucketSchema>;

/** The `dailyViews` key of the UTC day `date` falls on. */
export function utcDayKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/**
 * Views per day for the `days` UTC days ending today, oldest first, zero where no bucket exists.
 * Buckets outside the window are ignored.
 */
export function viewsForLastDays(
  buckets: readonly DailyViewBucket[] | null | undefined,
  now: Date,
  days: number
): number[] {
  const byDay = new Map((buckets ?? []).map(bucket => [bucket.day, bucket.count]));
  const series: number[] = [];
  for (let offset = days - 1; offset >= 0; offset -= 1) {
    const day = new Date(now.getTime() - offset * 86_400_000);
    series.push(byDay.get(utcDayKey(day)) ?? 0);
  }
  return series;
}

/** Who Explore shows a listed page to: signed-in users only, or signed-out visitors too. Absent reads as `members`. */
export const ExploreAudienceSchema = z.enum(['members', 'everyone']);
export type ExploreAudience = z.infer<typeof ExploreAudienceSchema>;

/** Where a page lives: the key behind `/p/u/...`, `/p/pj/...` and `/p/o/...`. */
export const PublishedAddressSchema = z.object({
  tier: PublishScopeTierSchema,
  scopeId: z.string(),
  slug: z.string(),
});
export type PublishedAddress = z.infer<typeof PublishedAddressSchema>;

export const PublishedArtifactSchema = z.object({
  /** Short opaque id for short URLs (`/p/r/{publicId}`, `/p/f/{publicId}`) and lookups. */
  publicId: z.string(),

  // Compound primary key: { tier, scopeId, slug }
  tier: PublishScopeTierSchema,
  scopeId: z.string(),
  slug: SlugSchema,
  publishedAs: PublishedAsSchema.nullish(),
  /** Addresses this page had before it became an official post. They redirect here and are never reused. */
  previousAddresses: z.array(PublishedAddressSchema).optional(),

  title: z.string().min(1).max(200),
  description: z.string().max(1000).optional(),
  /** Link-card image for shared links; preferred over the deploy default (PUBLISH_SHARE_IMAGE_URL).
   *  Stored normalized by parseShareImageUrl. */
  shareImageUrl: ShareImageUrlSchema.optional(),

  /** Freeform owner-supplied labels, normalized by normalizePublishTags. Shares a vocabulary
   *  with AppFile tags (see GET /api/publish/tags) so one label means one thing across the app,
   *  but stored per artifact rather than in a central tag table - there is no tag entity to keep
   *  in sync, and a tag nobody uses simply stops appearing. */
  tags: PublishTagsSchema.prefault([]),

  visibility: VisibilitySchema.prefault('private'),
  /** The organization an `organization`-visible user or project page is shared with, recorded when
   *  the page moves to that visibility (organizationAudience.ts). Null otherwise; an organization-tier
   *  page is shared with its scopeId. */
  organizationId: z.string().nullable().optional(),
  /** Group id a viewer must belong to when gated cross-scope. */
  gatedToGroupId: z.string().optional(),

  /** The page stays private to its owner: the server refuses share links, access gates and any wider
   *  visibility or scope (ownerOnlyPage.ts). Set only by server-side publishers; no request body accepts it.
   *  Publishers set it at creation, on a private user-tier page with no gate or share link: it limits later
   *  changes and does not revoke access a page already grants. */
  ownerOnly: z.boolean().optional(),

  /** The share links minted for this artifact, revoked ones included up to a cap that prunes
   *  the oldest revoked/expired entries (live ones are never pruned). THE single representation of a
   *  share link as of #3523, which dropped the `shareToken` / `shareTokenUpdatedAt` scalars
   *  that #3255 step 3 kept mirrored here for rollback safety. Unguessable capability tokens
   *  for no-sign-in `/a/<token>` links, distinct from `publicId` (which stays stable for
   *  `/p/*`) so revoking one never touches the artifact. `token` is stripped from serialized
   *  responses, so an owner-facing read sees only the metadata. */
  shareTokens: z.array(ShareTokenEntrySchema).prefault([]),

  /** Collaboration gate: who (among viewers) may annotate. Orthogonal to
   *  `visibility`. Defaults to `none` (read-only) until the owner opts in. */
  commentPolicy: CommentPolicySchema.prefault('none'),

  /** Search-engine opt-IN. `visibility: 'public'` means "anyone with the link may
   *  view"; it does NOT mean "list this in Google". Those are different promises and
   *  owners consistently read the first as the second, so indexability is a separate
   *  explicit choice that defaults OFF: every viewer surface is served `noindex`
   *  unless the owner turns this on for an open-public artifact.
   *  Independent of social unfurling - OG/Twitter cards still render either way, so a
   *  non-discoverable link previews correctly in chat without entering a search index. */
  discoverable: z.boolean().prefault(false),

  /** Owner's opt-in to the in-app Explore gallery. Separate from `discoverable` because a gallery card
   *  shows the owner's name and avatar. Only honored while the page is public with no access gate. */
  listedInExplore: z.boolean().prefault(false),

  /** Who Explore shows a listed page to. Absent reads as `members`. Cleared whenever the listing is. */
  exploreAudience: ExploreAudienceSchema.optional(),

  /** Shown to the owning organization's members in Explore. Independent of `listedInExplore`; only true
   *  while the page is a Team page. */
  listedForTeam: z.boolean().prefault(false),

  /** The owner's standing permission for their own API keys to republish, restore and comment on this page
   *  without a browser confirmation. Honored only while the page is at the visibility it was granted at
   *  (see isAgentUpdatePermissionLive): a visibility change pauses it with no write, and returning to that
   *  visibility resumes it. A grant made below public is cleared by the page's first live share link, at
   *  whatever visibility the page then has (shareLinks.ts). Only the owner grants; any manager may revoke.
   *  Set only through the session-only `/api/v1/published-pages/{public_id}/agent-permission` route. */
  agentUpdatePermission: AgentUpdatePermissionSchema.nullish(),

  /** Exact external origins permitted to embed this artifact (frame-ancestors
   *  grants). Publication-level; empty/absent means app host only. Uses the same
   *  normalizing/deduping EmbedOriginsSchema as the write path so the stored
   *  contract enforces the canonical-origin invariant, not just `string[]`. */
  embedOrigins: EmbedOriginsSchema.optional(),

  ownerId: z.string(),
  lastPublishedBy: z.string().optional(),

  source: PublishSourceSchema,

  /** Canonical blob prefix '{tier}/{scopeId}/{slug}/'. Empty for non-bundle sources. */
  storageKeyPrefix: z.string(),
  size: z.object({ totalBytes: z.int().nonnegative(), fileCount: z.int().nonnegative() }),
  sha256Index: z.string().optional(),
  manifest: z.array(ArtifactFileSchema).prefault([]),
  declaredApiEndpoints: z.array(z.string()).prefault([]),

  /** Rendered body snapshot for reply/fabfile viewer pages (markdown or text). */
  renderedBody: z.string().optional(),
  /** Snapshot of the source reply's citables (reply source only), so a `b4m_map` fence in
   *  `renderedBody` can still resolve its place ids after the source Quest is edited or deleted. */
  citables: z.array(CitableSourceSchema).optional(),

  publishedAt: z.date(),
  previousVersionMeta: ArtifactVersionMetaSchema.optional(),
  /** Full version history (oldest to newest); each entry's bytes are archived at
   *  `{storageKeyPrefix}versions/{sha256Index}.html`. */
  versions: z.array(ArtifactVersionMetaSchema).prefault([]),
  viewCount: z.int().nonnegative().prefault(0),
  /** When a counted view last landed. Null until the first one. */
  lastViewedAt: z.date().nullish(),
  /** Counted views per UTC day (`YYYY-MM-DD`), oldest first, the last DAILY_VIEWS_KEPT days only. */
  dailyViews: z.array(DailyViewBucketSchema).optional(),
  /** Visitor events an artifact reports through the wrapper (see /api/publish/event). Owner and crawlers excluded. */
  saveImageCount: z.int().nonnegative().optional(),
  searchCount: z.int().nonnegative().optional(),
  /** Per-place search counts, normalized and capped at PUBLISHED_SEARCH_TERMS_CAP distinct terms. */
  searchTerms: z.array(z.object({ term: z.string(), count: z.int().nonnegative() })).optional(),

  /** Concurrency lock for AI revise (set while a revision is in flight). */
  revisingAt: z.date().nullish(),

  /** Moderation state. */
  moderationStatus: ModerationStatusSchema.prefault('active'),
  reportCount: z.int().nonnegative().prefault(0),
  /** Set when an admin takes the page down (alongside soft-delete). */
  takedownReason: z.string().max(1000).nullish(),

  createdAt: z.date(),
  updatedAt: z.date(),
  deletedAt: z.date().nullish(),
  deletedBy: z.string().nullish(),
});
export type PublishedArtifact = z.infer<typeof PublishedArtifactSchema>;

// ─── Publish-time validation (the security contract) ───────────────────────────

export const ValidationViolationTypeSchema = z.enum([
  'csp_violation',
  'forbidden_pattern',
  'forbidden_iframe',
  'invalid_asset_url',
  'missing_index',
  'size_exceeded',
  'invalid_mime_type',
  'invalid_path',
]);
export type ValidationViolationType = z.infer<typeof ValidationViolationTypeSchema>;

export const ValidationViolationSchema = z.object({
  type: ValidationViolationTypeSchema,
  message: z.string(),
  file: z.string().optional(),
  line: z.int().optional(),
});
export type ValidationViolation = z.infer<typeof ValidationViolationSchema>;

// ─── API request/response shapes ────────────────────────────────────────────────

const FileDescriptorSchema = z.object({
  path: z.string(),
  size: z.int().nonnegative(),
  mimeType: z.string(),
});

export const UploadUrlRequestSchema = z.object({
  tier: PublishScopeTierSchema,
  scopeId: z.string(),
  slug: SlugSchema,
  publishedAs: PublishedAsSchema.optional(),
  title: z.string().min(1).max(200),
  description: z.string().max(1000).optional(),
  /** Link-card image for shared links (see parseShareImageUrl). */
  shareImageUrl: ShareImageUrlSchema.optional(),
  visibility: VisibilitySchema.optional(),
  /** Optional at publish time so a client that already knows its labels - the CLI publish
   *  skill - can set them in the same call instead of a follow-up PATCH. */
  tags: PublishTagsSchema.optional(),
  gatedToGroupId: z.string().optional(),
  /** Who may annotate the published artifact. Defaults to `none` (read-only). */
  commentPolicy: CommentPolicySchema.optional(),
  /** Origins allowed to embed this artifact (validated + host-excluded server-side). */
  embedOrigins: EmbedOriginsSchema.optional(),
  source: PublishSourceSchema.optional(),
  files: z.array(FileDescriptorSchema).min(1).max(PUBLISH_LIMITS.maxFiles),
});
export type UploadUrlRequest = z.infer<typeof UploadUrlRequestSchema>;

export const UploadUrlResponseSchema = z.object({
  draftId: z.uuid(),
  uploadUrls: z.array(
    z.object({
      path: z.string(),
      url: z.string(),
      expiresAt: z.string(),
      /** Headers the PUT must send. Absent for a presigned URL, which carries its own signature. */
      headers: z.record(z.string(), z.string()).optional(),
    })
  ),
});
export type UploadUrlResponse = z.infer<typeof UploadUrlResponseSchema>;

export const FinalizeRequestSchema = z.object({ draftId: z.uuid() });
export type FinalizeRequest = z.infer<typeof FinalizeRequestSchema>;

/** Publish a chat reply as a viewer page. */
export const PublishReplyRequestSchema = z.object({
  sessionId: z.string(),
  messageId: z.string(),
  title: z.string().min(1).max(200).optional(),
  visibility: VisibilitySchema.optional(),
  tier: PublishScopeTierSchema.prefault('user'),
  scopeId: z.string().optional(),
  publishedAs: PublishedAsSchema.optional(),
});
export type PublishReplyRequest = z.infer<typeof PublishReplyRequestSchema>;

/** Publish a FabFile as a viewer page / streamed file. */
export const PublishFabFileRequestSchema = z.object({
  fabFileId: z.string(),
  title: z.string().min(1).max(200).optional(),
  visibility: VisibilitySchema.optional(),
  tier: PublishScopeTierSchema.prefault('user'),
  scopeId: z.string().optional(),
  publishedAs: PublishedAsSchema.optional(),
});
export type PublishFabFileRequest = z.infer<typeof PublishFabFileRequestSchema>;

export const PublishResultSchema = z.object({
  publicId: z.string(),
  url: z.string(),
  tier: PublishScopeTierSchema,
  scopeId: z.string(),
  slug: z.string(),
  visibility: VisibilitySchema,
  publishedAt: z.string(),
});
export type PublishResult = z.infer<typeof PublishResultSchema>;
