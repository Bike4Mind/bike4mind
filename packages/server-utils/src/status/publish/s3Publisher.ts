import { PUBLIC_INCIDENT_ID_PATTERN, PUBLIC_SLUG_PATTERN } from '@bike4mind/common/status';
import { Logger } from '@bike4mind/observability';
import type { S3SyncStateStore } from './s3SyncState';
import {
  isContentAddressed,
  PublishDeadlineError,
  serializePublicFile,
  type PublicFile,
  type PublishBatch,
  type PublishContext,
  type PublishOutcome,
  type StatusPublisher,
} from './types';

type PublicFileKind = PublicFile['kind'];

export const SNAPSHOT_KEY_PREFIX = 'data/v1/';

const JSON_CONTENT_TYPE = 'application/json; charset=utf-8';
const STALE_IF_ERROR = 'stale-if-error=86400';

export const CONTENT_TYPE: Record<PublicFileKind, string> = {
  summary: JSON_CONTENT_TYPE,
  statusJson: JSON_CONTENT_TYPE,
  incidents: JSON_CONTENT_TYPE,
  incident: JSON_CONTENT_TYPE,
  archive: JSON_CONTENT_TYPE,
  uptime: JSON_CONTENT_TYPE,
  ecosystemIndex: JSON_CONTENT_TYPE,
  ecosystemProduct: JSON_CONTENT_TYPE,
  feedAtom: 'application/atom+xml; charset=utf-8',
  feedRss: 'application/rss+xml; charset=utf-8',
  ecosystemFeedAtom: 'application/atom+xml; charset=utf-8',
  ecosystemFeedRss: 'application/rss+xml; charset=utf-8',
  ecosystemBadge: 'image/svg+xml',
  ecosystemBadgeUnknown: 'image/svg+xml',
  ecosystemUnfurl: 'text/html; charset=utf-8',
};

export const CACHE_CONTROL: Record<PublicFileKind, string> = {
  summary: `public, max-age=15, ${STALE_IF_ERROR}`,
  statusJson: 'public, max-age=15',
  incidents: `public, max-age=60, ${STALE_IF_ERROR}`,
  incident: `public, max-age=60, ${STALE_IF_ERROR}`,
  archive: 'public, max-age=300',
  uptime: `public, max-age=60, ${STALE_IF_ERROR}`,
  ecosystemIndex: `public, max-age=60, ${STALE_IF_ERROR}`,
  ecosystemProduct: `public, max-age=60, ${STALE_IF_ERROR}`,
  feedAtom: `public, max-age=60, ${STALE_IF_ERROR}`,
  feedRss: `public, max-age=60, ${STALE_IF_ERROR}`,
  ecosystemFeedAtom: `public, max-age=60, ${STALE_IF_ERROR}`,
  ecosystemFeedRss: `public, max-age=60, ${STALE_IF_ERROR}`,
  // No stale-if-error: an outage must let a badge age into unknown rather than keep the last state.
  ecosystemBadge: 'public, max-age=60',
  ecosystemBadgeUnknown: 'public, max-age=60',
  ecosystemUnfurl: `public, max-age=300, ${STALE_IF_ERROR}`,
};

/** Lower writes first, so the summary and status files never point at objects not yet written. */
const WRITE_RANK: Record<PublicFileKind, number> = {
  // Badges point at nothing, and the unknown badge must exist before a stale badge redirects to it.
  ecosystemBadgeUnknown: -4,
  ecosystemBadge: -3,
  ecosystemUnfurl: -3,
  // The hub files never point at the ecosystem files; only the index points at the product summaries.
  ecosystemProduct: -2,
  ecosystemIndex: -1,
  incident: 0,
  archive: 1,
  incidents: 2,
  // Feed entries link to incident pages, which read the per-incident files written above.
  feedAtom: 3,
  feedRss: 3,
  ecosystemFeedAtom: 3,
  ecosystemFeedRss: 3,
  uptime: 4,
  summary: 5,
  statusJson: 6,
};

const SLUG_SOURCE = PUBLIC_SLUG_PATTERN.source.replace(/^\^|\$$/g, '');
const productKeyPattern = (extension: string) => new RegExp(`^ecosystem/products/${SLUG_SOURCE}\\.${extension}$`);

const KEY_PATTERN: Record<PublicFileKind, RegExp> = {
  summary: /^summary\.json$/,
  statusJson: /^status\.json$/,
  incidents: /^incidents\.json$/,
  incident: new RegExp(`^incidents/${PUBLIC_INCIDENT_ID_PATTERN.source.replace(/^\^|\$$/g, '')}\\.json$`),
  archive: /^archive\/\d{4}\.json$/,
  uptime: /^uptime\.json$/,
  ecosystemIndex: /^ecosystem\/index\.json$/,
  ecosystemProduct: productKeyPattern('json'),
  feedAtom: /^feed\.atom$/,
  feedRss: /^feed\.rss$/,
  ecosystemFeedAtom: productKeyPattern('atom'),
  ecosystemFeedRss: productKeyPattern('rss'),
  ecosystemBadge: new RegExp(`^ecosystem/badges/${SLUG_SOURCE}\\.svg$`),
  ecosystemBadgeUnknown: /^ecosystem\/badges\/_unknown\.svg$/,
  ecosystemUnfurl: new RegExp(`^ecosystem/unfurl/${SLUG_SOURCE}\\.html$`),
};

export class PublishKeyRefusedError extends Error {
  constructor() {
    super('a status file key is outside the published set');
    this.name = 'PublishKeyRefusedError';
  }
}

const isSafeKey = (key: string): boolean =>
  key.length > 0 && !key.startsWith('/') && key.split('/').every(part => part !== '' && part !== '.' && part !== '..');

const DELETABLE: readonly PublicFileKind[] = [
  'incident',
  'archive',
  'ecosystemProduct',
  'ecosystemFeedAtom',
  'ecosystemFeedRss',
  'ecosystemBadge',
  'ecosystemUnfurl',
];

function assertKnownKey(kind: PublicFileKind | undefined, key: string): PublicFileKind {
  const kinds = kind ? [kind] : DELETABLE;
  const match = isSafeKey(key) ? kinds.find(candidate => KEY_PATTERN[candidate]?.test(key)) : undefined;
  if (!match) throw new PublishKeyRefusedError();
  return match;
}

export interface S3PublisherOptions {
  bucket: string;
  region: string;
  state: S3SyncStateStore;
}

const errorClass = (error: unknown): string => (error instanceof Error ? error.name : 'UnknownError');

function assertBeforeDeadline(ctx: PublishContext): void {
  if (ctx.nowMs() >= ctx.deadlineAt) throw new PublishDeadlineError();
}

const byKey = (a: { key: string }, b: { key: string }) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

/** Longest a single request may run before the abort signal fires, bounded to what a timer accepts. */
const MAX_TIMER_MS = 2_147_483_647;

/**
 * PUTs and DELETEs the public files under data/v1/ in an order a reader never sees ahead of what it points at.
 * Content-addressed objects already written with the same etag are skipped, and what each attempt wrote is
 * recorded even when it fails, so a publish that keeps hitting the deadline still finishes the set.
 */
export function createS3Publisher(options: S3PublisherOptions): StatusPublisher {
  const { bucket, state: store } = options;
  let clientPromise:
    Promise<{ send(command: unknown, options?: { abortSignal?: AbortSignal }): Promise<unknown> }> | undefined;
  const client = () => {
    clientPromise ??= import('@bike4mind/fab-pipeline').then(({ createS3Client }) =>
      createS3Client({ region: options.region })
    );
    return clientPromise;
  };

  return {
    name: 's3',
    lastSyncedAt: async () => (await store.read(bucket)).syncedAt,
    async publish(batch: PublishBatch, ctx: PublishContext): Promise<PublishOutcome> {
      const writes = batch.files
        .map((file: PublicFile) => {
          assertKnownKey(file.kind, file.key);
          return { file, key: file.key, ...serializePublicFile(file) };
        })
        .sort((a, b) => WRITE_RANK[a.file.kind] - WRITE_RANK[b.file.kind] || byKey(a, b));
      const deletes = [...new Set(batch.deleteKeys)].map(key => {
        assertKnownKey(undefined, key);
        return { key };
      });
      deletes.sort(byKey);

      const { PutObjectCommand, DeleteObjectCommand } = await import('@aws-sdk/client-s3');
      const s3 = await client();
      const previous = await store.read(bucket);
      const etags = new Map(previous.etags);
      const outcome: PublishOutcome = { written: 0, skipped: 0, deleted: 0 };
      let changed = false;
      let finished = false;

      const run = async (key: string, command: unknown) => {
        assertBeforeDeadline(ctx);
        const controller = new AbortController();
        const timer = setTimeout(
          () => controller.abort(),
          Math.min(Math.max(ctx.deadlineAt - ctx.nowMs(), 0), MAX_TIMER_MS)
        );
        try {
          await s3.send(command, { abortSignal: controller.signal });
        } catch (error) {
          if (controller.signal.aborted) throw new PublishDeadlineError();
          Logger.error('[status] s3 publish failed', { key, errorClass: errorClass(error) });
          throw error;
        } finally {
          clearTimeout(timer);
        }
      };

      try {
        for (const { key } of deletes) {
          await run(key, new DeleteObjectCommand({ Bucket: bucket, Key: `${SNAPSHOT_KEY_PREFIX}${key}` }));
          outcome.deleted += 1;
          changed = etags.delete(key) || changed;
        }
        for (const { file, key, body, etag } of writes) {
          if (etags.get(key) === etag) {
            outcome.skipped += 1;
            continue;
          }
          await run(
            key,
            new PutObjectCommand({
              Bucket: bucket,
              Key: `${SNAPSHOT_KEY_PREFIX}${key}`,
              Body: body,
              ContentType: CONTENT_TYPE[file.kind],
              CacheControl: CACHE_CONTROL[file.kind],
              // The status site's edge function (badgeEdgeResponse) reads these back as x-amz-meta-* headers.
              ...(file.kind === 'ecosystemBadge'
                ? {
                    Metadata: {
                      'generated-at': file.data.generatedAt,
                      'hard-stale-after-seconds': String(file.data.hardStaleAfterSeconds),
                    },
                  }
                : {}),
            })
          );
          outcome.written += 1;
          // Only content-addressed etags are worth keeping: the others change on every publish.
          if (isContentAddressed(file.kind)) {
            etags.set(key, etag);
            changed = true;
          }
        }
        finished = true;
      } finally {
        // Only a full run carries every changed per-incident and archive file; a summary-only run must not advance the time.
        const completes = finished && batch.files.some(file => file.kind === 'incidents');
        if (changed || completes) {
          try {
            await store.save(bucket, { syncedAt: completes ? ctx.now : previous.syncedAt, etags }, ctx.seq);
          } catch (error) {
            Logger.error('[status] s3 sync state was not saved', { errorClass: errorClass(error) });
          }
        }
      }
      return outcome;
    },
  };
}
