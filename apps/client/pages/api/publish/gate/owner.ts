import { ApiKeyScope } from '@bike4mind/common';
import { baseApi } from '@server/middlewares/baseApi';
import { createOptionalAuth } from '@server/middlewares/optionalAuth';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import { z } from 'zod';
import { PublishedArtifact, shareTokenFilter } from '@bike4mind/database';
import { parsePublishPath, segmentsFromViewerPathname } from '@server/services/publish/parsePublishPath';
import {
  GATE_TOKEN_TTL_SECONDS,
  setGateProofCookie,
  TEAM_GATE_TOKEN_TTL_SECONDS,
} from '@bike4mind/server-utils/services/publish/publishGateToken';
import { TEAM_SHARE_FIELDS, teamShareAdmits, teamShareFields } from '@server/services/publish/teamShare';
import { ownerHoldsPublication } from '@server/services/publish/publicationControl';
import type { PublishedAs, PublishScopeTier, PublishVisibility } from '@bike4mind/common';

/**
 * POST /api/publish/gate/owner - mint the passphrase proof cookie for a viewer the gate would
 * already admit on identity alone: the artifact's owner, an admin, or a member of the team the owner
 * shows the page to (teamShareAdmits), whose proof is short-lived because their access can end.
 *
 * This grants NO new authority. checkVisibility already lets them through ahead of any
 * proof check ("Owner/admin never gate themselves out of their own artifact"), but that bypass
 * is guarded on `user?.id` and a top-level navigation to /p/... carries no Authorization header,
 * so it could never fire on the one path that matters - and the owner was asked for the
 * passphrase they set themselves. The prompt shell calls this with a recovered access token and
 * reloads on 204, after which the normal serve path renders the artifact with its normal CSP
 * and wrapper. Minting the cookie rather than rendering in place is what keeps this change out
 * of the viewer pipeline entirely.
 *
 * Deliberately a SEPARATE route from gate/passphrase: that endpoint is anonymous by design and
 * carries the brute-force controls (per-IP rate limit + per-artifact lockout) that bound
 * guessing. Owner admission is a different question with a different answer, and folding it in
 * would entangle the two.
 */

const BodySchema = z.object({
  /** Browser location.pathname of the viewer page: /p/..., /uc/..., or /a/<token>. */
  path: z.string().min(3).max(512),
});

type GatedLean = {
  publicId: string;
  ownerId: string;
  tier: PublishScopeTier;
  scopeId: string;
  publishedAs: PublishedAs | null | undefined;
  visibility: PublishVisibility;
  listedForTeam?: boolean;
  teamOrganizationId?: string | null;
  accessGate?: { kind: 'passphrase' | 'domain' } | null;
} | null;

const handler = baseApi({ auth: false })
  .use(createOptionalAuth([ApiKeyScope.ARTIFACTS_PUBLISH, ApiKeyScope.ADMIN], { grandfatherLegacyKeys: true }))
  // Abuse bound only - a caller who is not the owner learns nothing and gets nothing. Generous
  // because a legitimate owner may open several of their own artifacts in quick succession.
  .use(rateLimit({ limit: 60, windowMs: 60_000, bucket: 'publish-gate-owner' }))
  .post(async (req, res) => {
    const parsed = BodySchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Invalid request' });

    // No credential -> nothing to check. The prompt shell treats this as "show the form",
    // which is the right destination for every anonymous viewer.
    //
    // A pre-MFA (mfaPending) session OR a relying-party OAuth access token (oauthGrant) is degraded
    // to anonymous here. optionalAuth now filters both at the middleware (via admitsOptionalAuthUser),
    // but this route keeps its own belt-and-suspenders check because it is `auth: false`, so the
    // full-auth chain's mfaPending gate and oauthRouteGate never run on it: without the check, an
    // admitted first-factor-only session OR an openid-only OAuth token could mint a proof cookie
    // that then needs NO credential at all - it outlives the short-lived source token by two hours
    // and carries no identity, so a tokenVersion bump (this codebase's revocation mechanism) could
    // not reach it. For an admin principal that would be every passphrase-gated artifact in the system.
    const principal = req.user;
    if (!principal?.id || principal.mfaPending || principal.oauthGrant) {
      return res.status(401).json({ error: 'Authentication required' });
    }

    const segments = segmentsFromViewerPathname(parsed.data.path);
    const resolved = segments ? parsePublishPath(segments) : null;
    if (!resolved) return res.status(404).json({ error: 'Not found' });

    const query =
      resolved.kind === 'bundle'
        ? { tier: resolved.tier, scopeId: resolved.scopeId, slug: resolved.slug, deletedAt: null }
        : resolved.kind === 'share'
          ? { ...shareTokenFilter(resolved.shareToken), deletedAt: null }
          : { publicId: resolved.publicId, 'source.kind': resolved.kind, deletedAt: null };

    // Only the gate KIND is needed - never the hash. This route does not compare a passphrase,
    // so it has no business loading one (passphraseHash stays select:false and unread here).
    const artifact = await PublishedArtifact.findOne(query)
      .select(`publicId ownerId tier scopeId publishedAs visibility accessGate.kind ${TEAM_SHARE_FIELDS}`)
      .lean<GatedLean>();

    // Terse, and identical in shape to the anonymous route: an unknown or ungated artifact is
    // simply not found, so this endpoint confirms nothing a caller could not learn from the URL.
    if (!artifact || artifact.accessGate?.kind !== 'passphrase') {
      return res.status(404).json({ error: 'Not found' });
    }

    const isOwner = await ownerHoldsPublication(
      {
        ownerId: String(artifact.ownerId),
        tier: artifact.tier,
        scopeId: String(artifact.scopeId),
        publishedAs: artifact.publishedAs,
      },
      String(principal.id)
    );
    const holdsGate = isOwner || !!principal.isAdmin;
    // Not for a share link: only the page's own address is shown to the team.
    const admittedByTeam =
      !holdsGate &&
      resolved.kind !== 'share' &&
      (await teamShareAdmits(
        {
          ownerId: String(artifact.ownerId),
          tier: artifact.tier,
          visibility: artifact.visibility,
          ...teamShareFields(artifact),
        },
        {
          id: String(principal.id),
          organizationId: principal.organizationId ? String(principal.organizationId) : null,
        }
      ));
    if (!holdsGate && !admittedByTeam) {
      return res.status(403).json({ error: 'Passphrase required' });
    }

    if (!setGateProofCookie(res, artifact.publicId, holdsGate ? GATE_TOKEN_TTL_SECONDS : TEAM_GATE_TOKEN_TTL_SECONDS)) {
      // publicId failed the cookie-name safety check - treat as unservable.
      return res.status(500).json({ error: 'Unable to grant access' });
    }
    return res.status(204).end();
  });

export const config = {
  api: { externalResolver: true },
};

export default handler;
