import { baseApi } from '@server/middlewares/baseApi';
import { optionalJwtAuth } from '@server/middlewares/optionalJwtAuth';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import { z } from 'zod';
import { PublishedArtifact } from '@bike4mind/database';
import { toPublishUser } from '@server/services/publish';
import {
  findAdmittedViewerArtifact,
  type AdmittedViewerArtifact,
} from '@server/services/publish/findAdmittedViewerArtifact';
import { recordVerifiedView } from '@server/services/publish/recordVerifiedView';
import { hasQualifyingSocialParty } from '@server/services/gears/socialParty';

/** Record an admitted signed-in view reported by the bundle wrapper widget.
 * Navigation already records viewCount; this route records external analytics
 * and verified reward evidence without counting the navigation twice.
 */

const BodySchema = z.object({
  /** Browser location.pathname of the viewer page: /p/..., /uc/..., or /a/<token>. */
  path: z.string().min(3).max(512),
});

type ViewLean = AdmittedViewerArtifact & { verifiedExternalViewCount?: number };

// Bearer only, never X-API-Key: this exists for a browser on the viewer page, and an API key
// would add a key-reachable route with no scope posture (apiKeyScopePostureCoverage.test.ts).
const handler = baseApi({ auth: false })
  .use(optionalJwtAuth())
  // Abuse bound only: the gear needs one view, so a legitimate viewer sends one per page load.
  .use(rateLimit({ limit: 30, windowMs: 60_000, bucket: 'publish-view' }))
  .post(async (req, res) => {
    const parsed = BodySchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Invalid request' });

    // optionalJwtAuth already degrades these to anonymous; repeated because this route is
    // `auth: false`, so the full-auth chain's mfaPending gate and oauthRouteGate never run on it
    // (same belt-and-suspenders as gate/owner.ts).
    const principal = req.user;
    if (!principal?.id || principal.mfaPending || principal.oauthGrant) {
      return res.status(401).json({ error: 'Authentication required' });
    }

    // The same admission the serve route applies, so a view is only ever counted for a viewer
    // who could have seen the page. Any refusal is a plain 404: this endpoint confirms nothing
    // a caller could not learn from the URL.
    const artifact = await findAdmittedViewerArtifact<ViewLean>(
      req,
      parsed.data.path,
      toPublishUser(principal),
      'verifiedExternalViewCount'
    );
    if (!artifact) return res.status(404).json({ error: 'Not found' });

    // One qualifying-party check gates both the external count and the reward evidence.
    const viewerId = String(principal.id);
    if (
      String(artifact.ownerId) !== viewerId &&
      (await hasQualifyingSocialParty(String(artifact.ownerId), [viewerId]))
    ) {
      await PublishedArtifact.updateOne({ publicId: artifact.publicId }, { $inc: { externalViewCount: 1 } });
      await recordVerifiedView(artifact, viewerId, true);
    }
    return res.status(204).end();
  });

export const config = {
  api: { externalResolver: true },
};

export default handler;
