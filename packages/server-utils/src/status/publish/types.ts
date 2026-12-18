import { createHash } from 'node:crypto';
import {
  parsePublicFile,
  STRICT_ECOSYSTEM_SCHEMAS,
  type PublicArchive,
  type PublicEcosystemIndex,
  type PublicEcosystemProduct,
  type PublicFileKind,
  type PublicIncidentDetail,
  type PublicIncidentsIndex,
  type PublicStatusJson,
  type PublicSummary,
  type PublicUptime,
} from '@bike4mind/common/status';

export type PublicFile =
  | { kind: 'summary'; key: 'summary.json'; data: PublicSummary }
  | { kind: 'statusJson'; key: 'status.json'; data: PublicStatusJson }
  | { kind: 'incidents'; key: 'incidents.json'; data: PublicIncidentsIndex }
  | { kind: 'incident'; key: string; data: PublicIncidentDetail }
  | { kind: 'archive'; key: string; data: PublicArchive }
  | { kind: 'uptime'; key: 'uptime.json'; data: PublicUptime }
  | { kind: 'ecosystemIndex'; key: string; data: PublicEcosystemIndex }
  | { kind: 'ecosystemProduct'; key: string; data: PublicEcosystemProduct }
  | { kind: 'feedAtom'; key: 'feed.atom'; data: string }
  | { kind: 'feedRss'; key: 'feed.rss'; data: string }
  | { kind: 'ecosystemFeedAtom'; key: string; data: string }
  | { kind: 'ecosystemFeedRss'; key: string; data: string }
  | { kind: 'ecosystemBadge'; key: string; data: { svg: string; generatedAt: string; hardStaleAfterSeconds: number } }
  | { kind: 'ecosystemBadgeUnknown'; key: typeof UNKNOWN_BADGE_KEY; data: string }
  | { kind: 'ecosystemUnfurl'; key: string; data: string };

export type PublishFileKind = PublicFile['kind'];
export type FeedFileKind = Extract<PublishFileKind, 'feedAtom' | 'feedRss' | 'ecosystemFeedAtom' | 'ecosystemFeedRss'>;

/** Feed files are XML built from the other files. */
export function isFeedKind(kind: PublishFileKind): kind is FeedFileKind {
  return kind === 'feedAtom' || kind === 'feedRss' || kind === 'ecosystemFeedAtom' || kind === 'ecosystemFeedRss';
}

/**
 * Kinds only a status site serves, from the bucket: the Mongo store and the preview never hold them,
 * and the in-app routes build their own copies on read.
 */
export type S3OnlyFileKind = FeedFileKind | BadgeFileKind | 'ecosystemUnfurl';

export function isS3OnlyKind(kind: PublishFileKind): kind is S3OnlyFileKind {
  return isFeedKind(kind) || isBadgeKind(kind) || kind === 'ecosystemUnfurl';
}

// Must stay in sync with UNFURL_PATH_PREFIX in b4m-core/common/src/status/productUnfurlEdge.ts.
export const productUnfurlKey = (slug: string): string => `ecosystem/unfurl/${slug}.html`;

export type BadgeFileKind = Extract<PublishFileKind, 'ecosystemBadge' | 'ecosystemBadgeUnknown'>;

export function isBadgeKind(kind: PublishFileKind): kind is BadgeFileKind {
  return kind === 'ecosystemBadge' || kind === 'ecosystemBadgeUnknown';
}

export const productBadgeKey = (slug: string): string => `ecosystem/badges/${slug}.svg`;
// The leading underscore keeps it outside PUBLIC_SLUG_PATTERN, so no product badge can overwrite it.
// Must stay in sync with UNKNOWN_BADGE_PATH in b4m-core/common/src/status/badgeEdge.ts.
export const UNKNOWN_BADGE_KEY = 'ecosystem/badges/_unknown.svg';

export type ProductFeedFormat = 'atom' | 'rss';

export const productFeedKey = (slug: string, format: ProductFeedFormat): string =>
  `ecosystem/products/${slug}.${format}`;

export type EcosystemFileKind = Extract<PublishFileKind, 'ecosystemIndex' | 'ecosystemProduct'>;

export function isEcosystemKind(kind: PublishFileKind): kind is EcosystemFileKind {
  return kind === 'ecosystemIndex' || kind === 'ecosystemProduct';
}

export const incidentFileKey = (publicId: string): string => `incidents/${publicId}.json`;
export const archiveFileKey = (year: string | number): string => `archive/${year}.json`;

export interface PublishBatch {
  /** In write order; the summary and status files come last. */
  files: PublicFile[];
  /** Keys of per-incident objects to remove. */
  deleteKeys: string[];
}

export interface PublishContext {
  /** Strictly increasing per publish; a store keeps the higher one. */
  seq: number;
  now: Date;
  probesAsOf: Date;
  /** Epoch ms after which a writer holding an expired lease must stop writing. */
  deadlineAt: number;
  /** The clock `deadlineAt` is measured on. */
  nowMs: () => number;
}

export interface PublishOutcome {
  written: number;
  skipped: number;
  deleted: number;
}

export interface StatusPublisher {
  name: string;
  /**
   * When this publisher last completed a full publish; null when it never has. A publisher that can
   * fall behind the Mongo store reports it, so the pipeline rebuilds everything changed since then.
   */
  lastSyncedAt?(): Promise<Date | null>;
  publish(batch: PublishBatch, ctx: PublishContext): Promise<PublishOutcome>;
}

export class PublishValidationError extends Error {
  constructor(readonly kind: PublishFileKind) {
    super(`public file failed the strict parse: ${kind}`);
    this.name = 'PublishValidationError';
  }
}

export class PublishDeadlineError extends Error {
  constructor() {
    super('the publish write deadline passed');
    this.name = 'PublishDeadlineError';
  }
}

export interface SerializedPublicFile {
  body: string;
  etag: string;
}

/** Content-addressed kinds hash without `generatedAt`, so an unchanged file keeps its etag. */
const CONTENT_ADDRESSED: ReadonlySet<PublishFileKind> = new Set([
  'incident',
  'archive',
  'feedAtom',
  'feedRss',
  'ecosystemFeedAtom',
  'ecosystemFeedRss',
  'ecosystemBadgeUnknown',
  'ecosystemUnfurl',
]);

export function isContentAddressed(kind: PublishFileKind): boolean {
  return CONTENT_ADDRESSED.has(kind);
}

function strictParse(file: PublicFile): { ok: true; data: unknown } | { ok: false } {
  if (isEcosystemKind(file.kind)) {
    const schema = file.kind === 'ecosystemIndex' ? STRICT_ECOSYSTEM_SCHEMAS.index : STRICT_ECOSYSTEM_SCHEMAS.product;
    const parsed = schema.safeParse(file.data);
    return parsed.success ? { ok: true, data: parsed.data } : { ok: false };
  }
  const parsed = parsePublicFile(file.kind as PublicFileKind, file.data, 'strict');
  return parsed.ok ? { ok: true, data: parsed.data } : { ok: false };
}

/** Re-parses with the strict schema, so a field the projection never meant to emit cannot be written. */
export function serializePublicFile(file: PublicFile): SerializedPublicFile {
  if (isBadgeKind(file.kind)) {
    const svg = file.kind === 'ecosystemBadge' ? file.data.svg : file.data;
    const stamped =
      file.kind === 'ecosystemBadge'
        ? Number.isFinite(Date.parse(file.data.generatedAt)) &&
          Number.isInteger(file.data.hardStaleAfterSeconds) &&
          file.data.hardStaleAfterSeconds > 0
        : true;
    if (typeof svg !== 'string' || !svg.startsWith('<svg ') || !stamped) throw new PublishValidationError(file.kind);
    return { body: svg, etag: createHash('sha256').update(svg).digest('hex') };
  }
  if (file.kind === 'ecosystemUnfurl') {
    // renderProductUnfurlHtml escapes every value itself.
    if (typeof file.data !== 'string' || !file.data.startsWith('<!DOCTYPE html>')) {
      throw new PublishValidationError(file.kind);
    }
    return { body: file.data, etag: createHash('sha256').update(file.data).digest('hex') };
  }
  if (isFeedKind(file.kind)) {
    // The feed builders escape every value themselves; the strict parse applies to their JSON inputs.
    if (typeof file.data !== 'string' || file.data.length === 0) throw new PublishValidationError(file.kind);
    return { body: file.data, etag: createHash('sha256').update(file.data).digest('hex') };
  }
  const parsed = strictParse(file);
  if (!parsed.ok) throw new PublishValidationError(file.kind);
  const body = JSON.stringify(parsed.data);
  const hashed = isContentAddressed(file.kind)
    ? JSON.stringify(parsed.data, (key, value: unknown) => (key === 'generatedAt' ? undefined : value))
    : body;
  return { body, etag: createHash('sha256').update(hashed).digest('hex') };
}
