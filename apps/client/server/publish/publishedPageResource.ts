import type { PublishedPageDetail, PublishedPageResource } from '@bike4mind/common';
import { buildPublishUrlPath } from '@bike4mind/server-utils/services/publish/paths';
import { absolutePublishUrl } from '@server/services/publish/publishStoredArtifact';

type PageDoc = Record<string, unknown>;

const iso = (v: unknown): string | null => (v instanceof Date ? v.toISOString() : typeof v === 'string' ? v : null);

/** The SPA-shaped page document (as the manage services return it) as the public snake_case resource. */
export function toPublishedPageResource(doc: PageDoc): PublishedPageResource {
  const tier = doc.tier as PublishedPageResource['tier'];
  const gate = doc.accessGate as { kind?: 'passphrase' | 'domain' } | null | undefined;
  const size = (doc.size ?? {}) as { totalBytes?: number; fileCount?: number };
  return {
    public_id: String(doc.publicId),
    url: absolutePublishUrl(buildPublishUrlPath(tier, String(doc.scopeId), String(doc.slug))),
    tier,
    scope_id: String(doc.scopeId),
    slug: String(doc.slug),
    title: String(doc.title),
    description: typeof doc.description === 'string' ? doc.description : null,
    tags: Array.isArray(doc.tags) ? (doc.tags as string[]) : [],
    visibility: doc.visibility as PublishedPageResource['visibility'],
    comment_policy: (doc.commentPolicy as PublishedPageResource['comment_policy']) ?? 'none',
    discoverable: doc.discoverable === true,
    embed_origins: Array.isArray(doc.embedOrigins) ? (doc.embedOrigins as string[]) : [],
    access_gate: gate?.kind ? { kind: gate.kind } : null,
    size_bytes: size.totalBytes ?? 0,
    file_count: size.fileCount ?? 0,
    published_at: iso(doc.publishedAt) ?? '',
    updated_at: iso(doc.updatedAt) ?? iso(doc.publishedAt) ?? '',
  };
}

/** History only grows; the detail body carries the newest this many (see PublishedPageDetailSchema.versions). */
export const PAGE_DETAIL_MAX_VERSIONS = 50;

/**
 * The single-page GET body: the resource plus what an incremental republish needs. Provenance is limited to the
 * kind, artifact id and type; session, message and fabfile ids stay server-side.
 */
export function toPublishedPageDetail(doc: PageDoc, openCommentCount: number): PublishedPageDetail {
  const manifest = Array.isArray(doc.manifest)
    ? (doc.manifest as { path: string; size: number; mimeType: string; sha256: string }[])
    : [];
  const source = (doc.source ?? {}) as { kind?: string; artifactId?: string; artifactType?: string };
  const versions = Array.isArray(doc.versions)
    ? (doc.versions as {
        sha256Index: string;
        publishedAt: unknown;
        size?: { totalBytes?: number; fileCount?: number };
      }[])
    : [];
  return {
    ...toPublishedPageResource(doc),
    open_comment_count: openCommentCount,
    sha256_index: typeof doc.sha256Index === 'string' && doc.sha256Index ? doc.sha256Index : null,
    files: manifest.map(f => ({ path: f.path, size: f.size, mime_type: f.mimeType, sha256: f.sha256 })),
    // Stored oldest first; the route answers the newest PAGE_DETAIL_MAX_VERSIONS first.
    versions: versions
      .slice(-PAGE_DETAIL_MAX_VERSIONS)
      .map(v => ({
        sha256_index: v.sha256Index,
        published_at: iso(v.publishedAt) ?? '',
        size_bytes: v.size?.totalBytes ?? 0,
        file_count: v.size?.fileCount ?? 0,
      }))
      .reverse(),
    source: {
      kind: (source.kind as PublishedPageDetail['source']['kind']) ?? 'bundle',
      artifact_id: source.artifactId ?? null,
      artifact_type: source.artifactType ?? null,
    },
  };
}
