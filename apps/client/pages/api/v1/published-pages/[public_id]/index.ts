/**
 * GET    /api/v1/published-pages/{public_id} - management metadata of a page the caller manages.
 * PATCH  /api/v1/published-pages/{public_id} - update it.
 * DELETE /api/v1/published-pages/{public_id} - take it down.
 *
 * A page the caller does not manage is a 404 on all three, never the public-viewer view.
 */

import { deletePublishedPageContract, getPublishedPageContract, updatePublishedPageContract } from '@bike4mind/common';
import { nextRouteForContract } from '@server/middlewares/defineNextRoute';
import { dispatchByMethod } from '@server/middlewares/dispatchByMethod';
import { perUserRateLimit } from '@server/middlewares/perUserRateLimit';
import {
  deletePublishedPage,
  updatePublishedPage,
  type PublishedPagePatch,
} from '@server/services/publish/managePublishedPages';
import { countOpenComments } from '@server/services/publish/commentInbox';
import { toPublishedPageDetail, toPublishedPageResource } from '@server/publish/publishedPageResource';
import { declaredStatuses, withStatusMap } from '@server/publish/v1PublishedPageRoute';
import { asPageNotFound, loadManagedPage } from '@server/publish/publishedPageSubresources';
import { publicationCredential } from '@server/publish/publicationCredential';

const getRoute = nextRouteForContract(getPublishedPageContract, {
  exemptReadsFromDailyRateLimit: true,
  rateLimit: perUserRateLimit('GET /api/v1/published-pages/[public_id]'),
}).get(async (req, res) => {
  const { public_id } = req.validatedParams;
  const artifact = await loadManagedPage(req.user, public_id);
  const openCounts = await countOpenComments([public_id]);

  res.setHeader('Cache-Control', 'private, no-store');
  return res.json(toPublishedPageDetail(artifact, openCounts.get(public_id) ?? 0));
});

const patchRoute = nextRouteForContract(updatePublishedPageContract, {
  rateLimit: perUserRateLimit('PATCH /api/v1/published-pages/[public_id]'),
}).patch(async (req, res) => {
  const { public_id } = req.validatedParams;
  await loadManagedPage(req.user, public_id);
  const body = req.validated;
  const gate = body.access_gate;

  const patch: PublishedPagePatch = {
    title: body.title,
    description: body.description,
    tags: body.tags,
    visibility: body.visibility,
    commentPolicy: body.comment_policy,
    discoverable: body.discoverable,
    embedOrigins: body.embed_origins,
  };
  if (gate !== undefined) {
    patch.accessGate =
      gate === null || gate.kind === 'passphrase' ? gate : { kind: 'domain', allowedDomains: gate.allowed_domains };
  }

  // Widening is checked for outbound-action trust inside the service; narrowing is never blocked. The page
  // is already proven managed, so a service 403 other than a plain ownership refusal is the trust refusal and stays 403, not "not found".
  const toDeclared = declaredStatuses([404, 422]);
  const updated = await withStatusMap(
    () =>
      updatePublishedPage({
        user: req.user,
        logger: req.logger,
        publicId: public_id,
        patch,
        request: req,
        credential: publicationCredential(req),
      }),
    error =>
      error.statusCode === 403 && error.additionalInfo?.errorCode !== 'forbidden' ? undefined : toDeclared(error)
  );

  return res.json(toPublishedPageResource(updated));
});

const deleteRoute = nextRouteForContract(deletePublishedPageContract, {
  rateLimit: perUserRateLimit('DELETE /api/v1/published-pages/[public_id]'),
}).delete(async (req, res) => {
  const { public_id } = req.validatedParams;
  // No loadManagedPage here: who may unpublish an official post is wider than who may manage it.
  await withStatusMap(
    () =>
      deletePublishedPage({
        user: req.user,
        logger: req.logger,
        publicId: public_id,
        credential: publicationCredential(req),
      }).catch(asPageNotFound),
    declaredStatuses([404])
  );
  return res.status(204).end();
});

export const config = {
  api: {
    externalResolver: true,
  },
};

export default dispatchByMethod({ GET: getRoute, PATCH: patchRoute, DELETE: deleteRoute });
