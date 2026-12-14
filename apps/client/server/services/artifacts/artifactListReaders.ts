import {
  SCOPE_URL_PREFIX,
  toArtifactAccessLevel,
  type ArtifactAccessGateKind,
  type ArtifactLiveState,
  type PublishScopeTier,
  type PublishVisibility,
} from '@bike4mind/common';
import { usableObjectIds } from '@bike4mind/db-core';
import { Session } from '@bike4mind/database/models/auth/SessionModel';
import { Project } from '@bike4mind/database/models/content/ProjectModel';
import { PublishedArtifact } from '@bike4mind/database/models/content/PublishedArtifactModel';
import type { artifactService } from '@bike4mind/services';
// Sibling files, not the publish barrel, which loads the @bike4mind/database root.
import { heldPublicationsFilter } from '../publish/publicationControl';
import { signOwnerThumbnailUrl } from '../publish/thumbnailUrl';

/**
 * Backs artifactService.list's live-state and source ports. "Live" means what the Live Artifacts
 * list (listPublishedPages with `mine`) shows: a published page the owner still holds, not
 * deleted, linked back through `source.artifactId` (the artifact's `id`, not its `_id`).
 */

type ArtifactLivePublication = artifactService.ArtifactLivePublication;
type ArtifactLiveStateReader = artifactService.ArtifactLiveStateReader;
type ArtifactSourceReader = artifactService.ArtifactSourceReader;

type LivePublicationRow = {
  source: { artifactId: string };
  visibility: PublishVisibility;
  accessGate?: { kind: ArtifactAccessGateKind } | null;
};

type LiveStateRow = LivePublicationRow & {
  publicId: string;
  tier: PublishScopeTier;
  scopeId: string;
  slug: string;
  viewCount?: number;
  publishedAt?: Date | null;
  thumbnail?: { key?: string } | null;
};

async function liveFilter(ownerId: string, artifactIds?: string[]): Promise<Record<string, unknown>> {
  return {
    ownerId,
    deletedAt: null,
    'source.artifactId': artifactIds ? { $in: artifactIds } : { $type: 'string' },
    ...(await heldPublicationsFilter(ownerId)),
  };
}

function gateKindOf(row: LivePublicationRow): ArtifactAccessGateKind | null {
  return row.accessGate?.kind ?? null;
}

async function toLiveState(row: LiveStateRow, liveCount: number): Promise<ArtifactLiveState> {
  const gateKind = gateKindOf(row);
  const thumbnailUrl = row.thumbnail?.key ? await signOwnerThumbnailUrl(row.publicId, row.thumbnail.key) : undefined;
  return {
    publicId: row.publicId,
    url: `${SCOPE_URL_PREFIX[row.tier]}/${row.scopeId}/${row.slug}`,
    visibility: row.visibility,
    gateKind,
    access: toArtifactAccessLevel(row.visibility, gateKind),
    viewCount: row.viewCount ?? 0,
    thumbnailUrl: thumbnailUrl ?? null,
    publishedAt: row.publishedAt ? row.publishedAt.toISOString() : null,
    liveCount,
  };
}

export const artifactLiveStateReader: ArtifactLiveStateReader = {
  async listLivePublications(ownerId): Promise<ArtifactLivePublication[]> {
    // accessGate.passphraseHash is select:false, so only the gate kind is ever read here.
    const rows = await PublishedArtifact.find(await liveFilter(ownerId))
      .select({ 'source.artifactId': 1, visibility: 1, 'accessGate.kind': 1 })
      .lean<LivePublicationRow[]>();
    return rows.map(row => ({
      artifactId: row.source.artifactId,
      access: toArtifactAccessLevel(row.visibility, gateKindOf(row)),
    }));
  },

  async findLiveStates(ownerId, artifactIds) {
    const states = new Map<string, ArtifactLiveState>();
    if (artifactIds.length === 0) return states;

    // Newest first, so the first row seen per artifact is the one the list shows.
    const rows = await PublishedArtifact.find(await liveFilter(ownerId, artifactIds))
      .select({
        publicId: 1,
        tier: 1,
        scopeId: 1,
        slug: 1,
        visibility: 1,
        'accessGate.kind': 1,
        viewCount: 1,
        publishedAt: 1,
        'thumbnail.key': 1,
        'source.artifactId': 1,
      })
      .sort({ publishedAt: -1, _id: -1 })
      .lean<LiveStateRow[]>();

    const newest = new Map<string, LiveStateRow>();
    const counts = new Map<string, number>();
    for (const row of rows) {
      const artifactId = row.source.artifactId;
      if (!newest.has(artifactId)) newest.set(artifactId, row);
      counts.set(artifactId, (counts.get(artifactId) ?? 0) + 1);
    }

    // The caller is the artifact's owner (the list is scoped to userId = ownerId), which is what
    // signOwnerThumbnailUrl requires.
    const entries = await Promise.all(
      [...newest].map(
        async ([artifactId, row]) => [artifactId, await toLiveState(row, counts.get(artifactId) ?? 1)] as const
      )
    );
    for (const [artifactId, state] of entries) states.set(artifactId, state);
    return states;
  },
};

type IdRow = { _id: unknown };

async function existingIds(
  ids: string[],
  label: string,
  findByIds: (objectIds: string[]) => Promise<IdRow[]>
): Promise<Set<string>> {
  const objectIds = usableObjectIds(ids, label);
  if (objectIds.length === 0) return new Set();
  const rows = await findByIds(objectIds);
  return new Set(rows.map(row => String(row._id)));
}

// Both models carry softDeletePlugin, whose find hook already leaves deleted rows out.
export const artifactSourceReader: ArtifactSourceReader = {
  findExistingSessionIds: ids =>
    existingIds(ids, 'artifact source sessionId', objectIds =>
      Session.find({ _id: { $in: objectIds } })
        .select('_id')
        .lean<IdRow[]>()
    ),
  findExistingProjectIds: ids =>
    existingIds(ids, 'artifact source projectId', objectIds =>
      Project.find({ _id: { $in: objectIds } })
        .select('_id')
        .lean<IdRow[]>()
    ),
};
