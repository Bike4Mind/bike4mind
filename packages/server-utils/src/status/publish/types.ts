import { createHash } from 'node:crypto';
import {
  parsePublicFile,
  type PublicArchive,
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
  | { kind: 'uptime'; key: 'uptime.json'; data: PublicUptime };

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
  constructor(readonly kind: PublicFileKind) {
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
const CONTENT_ADDRESSED: ReadonlySet<PublicFileKind> = new Set(['incident', 'archive']);

export function isContentAddressed(kind: PublicFileKind): boolean {
  return CONTENT_ADDRESSED.has(kind);
}

/** Re-parses with the strict schema, so a field the projection never meant to emit cannot be written. */
export function serializePublicFile(file: PublicFile): SerializedPublicFile {
  const parsed = parsePublicFile(file.kind, file.data, 'strict');
  if (!parsed.ok) throw new PublishValidationError(file.kind);
  const body = JSON.stringify(parsed.data);
  const hashed = isContentAddressed(file.kind)
    ? JSON.stringify(parsed.data, (key, value: unknown) => (key === 'generatedAt' ? undefined : value))
    : body;
  return { body, etag: createHash('sha256').update(hashed).digest('hex') };
}
