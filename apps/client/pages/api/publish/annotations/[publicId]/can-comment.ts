import { TEAM_SHARE_FIELDS, teamShareFields } from '@server/services/publish/teamShare';
import { baseApi } from '@server/middlewares/baseApi';
import { optionalAuth } from '@server/middlewares/optionalAuth';
import { Annotation, PublishedArtifact } from '@bike4mind/database';
import type {
  CanCommentResponse,
  CommentPolicy,
  PublishedAs,
  PublishScopeTier,
  PublishVisibility,
} from '@bike4mind/common';
import {
  checkVisibility,
  canAnnotate,
  toPublishUser,
  requestHasGateProof,
  loadLivePublisher,
} from '@server/services/publish';

/**
 * GET /api/publish/annotations/[publicId]/can-comment - the PER-VIEWER comment
 * capability, split out of the list GET so that list can be CDN-cached while
 * this stays no-store. The widget fetches it when the comment panel is OPENED
 * (and on tab-refocus once capability is known), not on load and not on every
 * poll - the composer is the only thing that needs it, so a reader who never
 * opens the panel costs nothing here. Anonymous viewers get `false`.
 */

interface ArtifactGateLean {
  publicId: string;
  visibility: PublishVisibility;
  ownerId: string;
  tier: PublishScopeTier;
  scopeId: string;
  publishedAs: PublishedAs | null | undefined;
  commentPolicy: CommentPolicy;
  // Required (explicit null) to match VisibilityCheckArtifact; a lean read of a
  // pre-gate doc may omit it, so it's coerced `?? null` at the call below.
  accessGate: { kind: 'passphrase' | 'domain'; allowedDomains?: string[] } | null;
  organizationId: string | null;
  listedForTeam: boolean;
  teamOrganizationId: string | null;
}

const handler = baseApi({ auth: false })
  .use(optionalAuth)
  .get(async (req, res) => {
    // Per-viewer - never cacheable. Set no-store BEFORE the gate so error
    // responses (400/401/403/404) are non-cacheable too.
    res.setHeader('Cache-Control', 'private, no-store');

    const publicId = String(req.query.publicId ?? '');
    if (!publicId) return res.status(400).json({ error: 'Missing publicId' });

    const doc = await PublishedArtifact.findOne({ publicId, deletedAt: null })
      .select(
        `publicId visibility ownerId tier scopeId organizationId publishedAs commentPolicy accessGate ${TEAM_SHARE_FIELDS}`
      )
      .lean<
        Omit<ArtifactGateLean, 'accessGate' | 'organizationId' | keyof ReturnType<typeof teamShareFields>> & {
          accessGate?: ArtifactGateLean['accessGate'];
          organizationId?: string | null;
          listedForTeam?: boolean;
          teamOrganizationId?: string | null;
        }
      >();
    // Same owner check as the serve route and the list: a page that 404s answers nothing here either.
    if (!doc || !(await loadLivePublisher(doc))) return res.status(404).json({ error: 'Not found' });
    const artifact: ArtifactGateLean = {
      ...doc,
      accessGate: doc.accessGate ?? null,
      organizationId: doc.organizationId ?? null,
      ...teamShareFields(doc),
    };

    const publishUser = toPublishUser(req.user);
    const vis = await checkVisibility(artifact, publishUser, {
      passphraseVerified: artifact.accessGate?.kind === 'passphrase' && requestHasGateProof(req, artifact.publicId),
    });
    if (!vis.ok) return res.status(vis.status).json({ error: vis.error });

    const mine = publishUser?.id
      ? await Annotation.find({ publicId, authorId: publishUser.id, deletedAt: null })
          .select('_id')
          .lean<{ _id: unknown }[]>()
      : [];
    const response: CanCommentResponse = {
      commentPolicy: artifact.commentPolicy,
      canComment: await canAnnotate(artifact, publishUser, true),
      mineIds: mine.map(row => String(row._id)),
    };
    return res.status(200).json(response);
  });

export const config = {
  api: { externalResolver: true },
};

export default handler;
