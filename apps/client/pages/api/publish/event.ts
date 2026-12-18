import { baseApi } from '@server/middlewares/baseApi';
import { optionalJwtAuth } from '@server/middlewares/optionalJwtAuth';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import { z } from 'zod';
import { normalizeSearchTerm, PublishedArtifactEventNameSchema } from '@bike4mind/common';
import { toPublishUser } from '@server/services/publish/annotations';
import { findAdmittedViewerArtifact } from '@server/services/publish/findAdmittedViewerArtifact';
import { isCrawlerUserAgent } from '@server/services/publish/isCrawlerUserAgent';
import { recordArtifactEvent, recordPageView } from '@server/services/publish/recordArtifactEvent';

/** Count a visitor event a published artifact reported through the wrapper widget
 * (save_image, search), or the page view the widget reports for a cacheable public page (view).
 * Aggregate counters only: nothing about the visitor is stored.
 */

const BodySchema = z.object({
  /** Browser location.pathname of the viewer page: /p/..., /uc/..., or /a/<token>. */
  path: z.string().min(3).max(512),
  // `view` comes from the widget itself; its artifact bridge forwards only the artifact names.
  name: z.union([PublishedArtifactEventNameSchema, z.literal('view')]),
  term: z.string().max(200).optional(),
});

// Bearer only, never X-API-Key, for the same reason as view.ts. Anonymous viewers are welcome;
// a credential only lets the owner's own events be left out.
const handler = baseApi({ auth: false })
  .use(optionalJwtAuth())
  .use(rateLimit({ limit: 30, windowMs: 60_000, bucket: 'publish-event' }))
  .post(async (req, res) => {
    const parsed = BodySchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Invalid request' });
    const { path, name } = parsed.data;
    const term = name === 'search' ? normalizeSearchTerm(parsed.data.term) : null;
    if (name === 'search' && !term) return res.status(400).json({ error: 'Invalid request' });

    // auth: false skips the full-auth chain's mfaPending and oauthRouteGate, so such a principal
    // is treated as anonymous here (same belt-and-suspenders as view.ts).
    const principal = req.user;
    const viewer = principal?.id && !principal.mfaPending && !principal.oauthGrant ? principal : undefined;

    const artifact = await findAdmittedViewerArtifact(req, path, toPublishUser(viewer));
    if (!artifact) return res.status(404).json({ error: 'Not found' });

    const isOwner = !!viewer && String(viewer.id) === String(artifact.ownerId);
    if (isOwner || isCrawlerUserAgent(req.headers['user-agent'])) return res.status(204).end();

    await (name === 'view' ? recordPageView(artifact.publicId) : recordArtifactEvent(artifact.publicId, name, term));
    return res.status(204).end();
  });

export const config = {
  api: { externalResolver: true },
};

export default handler;
