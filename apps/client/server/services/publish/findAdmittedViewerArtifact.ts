import type { Request } from 'express';
import type { PublishedAs, PublishScopeTier, PublishVisibility } from '@bike4mind/common';
import { PublishedArtifact, shareTokenFilter } from '@bike4mind/database/models/content/PublishedArtifactModel';
import { requestHasGateProof } from '@bike4mind/server-utils/services/publish/publishGateToken';
import { checkShareGrant } from './checkShareGrant';
import type { PublishUser } from './checkScopePermission';
import { checkVisibility } from './checkVisibility';
import { TEAM_SHARE_FIELDS, teamShareFields } from './teamShare';
import { parsePublishPath, segmentsFromViewerPathname } from './parsePublishPath';

export type AdmittedViewerArtifact = {
  publicId: string;
  ownerId: string;
  tier: PublishScopeTier;
  scopeId: string;
  publishedAs: PublishedAs | null | undefined;
  visibility: PublishVisibility;
  accessGate?: { kind: 'passphrase' | 'domain'; allowedDomains?: string[] } | null;
  organizationId?: string | null;
  listedForTeam?: boolean;
  teamOrganizationId?: string | null;
};

const ADMISSION_FIELDS = `publicId ownerId tier scopeId organizationId publishedAs visibility accessGate.kind accessGate.allowedDomains ${TEAM_SHARE_FIELDS}`;

/**
 * Resolve a viewer page path (/p/..., /uc/..., /a/<token>) to its live artifact and re-run the
 * serve route's admission for `user`. Null on any miss or refusal, which callers answer as a
 * plain 404. Shared by /api/publish/view and /api/publish/event.
 */
export async function findAdmittedViewerArtifact<T extends AdmittedViewerArtifact = AdmittedViewerArtifact>(
  req: Request,
  path: string,
  user: PublishUser | undefined,
  extraFields = ''
): Promise<T | null> {
  const segments = segmentsFromViewerPathname(path);
  const resolved = segments ? parsePublishPath(segments) : null;
  if (!resolved) return null;

  const isShare = resolved.kind === 'share';
  const query =
    resolved.kind === 'bundle'
      ? { tier: resolved.tier, scopeId: resolved.scopeId, slug: resolved.slug, deletedAt: null }
      : resolved.kind === 'share'
        ? { ...shareTokenFilter(resolved.shareToken), deletedAt: null }
        : { publicId: resolved.publicId, 'source.kind': resolved.kind, deletedAt: null };

  const artifact = await PublishedArtifact.findOne(query)
    .select(`${ADMISSION_FIELDS} ${extraFields}`.trim())
    .lean<T | null>();
  if (!artifact) return null;

  const gateArtifact = {
    ...artifact,
    accessGate: artifact.accessGate ?? null,
    organizationId: artifact.organizationId ?? null,
    ...teamShareFields(artifact),
  };
  const passphraseVerified =
    gateArtifact.accessGate?.kind === 'passphrase' && requestHasGateProof(req, artifact.publicId);
  const access = isShare
    ? await checkShareGrant(gateArtifact, { user, passphraseVerified })
    : await checkVisibility(gateArtifact, user, { passphraseVerified });
  return access.ok ? artifact : null;
}
