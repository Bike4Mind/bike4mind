/**
 * POST /api/v1/published-pages/uploads - step 1 of publishing a bundle: validate the declaration and
 * return a draft id with one presigned upload URL per uploaded file. Same service as /api/publish/artifact/upload-url.
 */

import { createPublishedPageUploadContract } from '@bike4mind/common';
import { nextRouteForContract } from '@server/middlewares/defineNextRoute';
import { perUserRateLimit } from '@server/middlewares/perUserRateLimit';
import { assertOutboundActionAllowed } from '@server/auth/assertOutboundActionAllowed';
import { createBundleUpload } from '@server/services/publish/publishBundle';
import { buildPublishFileSourceResolver } from '@server/services/publish/resolvePublishFileSource';
import { toBundlePublisher, withStatusMap, declaredStatuses } from '@server/publish/v1PublishedPageRoute';
import { publicationCredential } from '@server/publish/publicationCredential';

export default nextRouteForContract(createPublishedPageUploadContract, {
  rateLimit: perUserRateLimit('POST /api/v1/published-pages/uploads'),
}).post(async (req, res) => {
  await assertOutboundActionAllowed(req.user, req);
  const body = req.validated;
  type File = (typeof body.files)[number];
  const uploaded = body.files.filter((f): f is Extract<File, { size: number }> => !('file_id' in f));
  const stored = body.files.filter((f): f is Extract<File, { file_id: string }> => 'file_id' in f);

  const result = await withStatusMap(
    () =>
      createBundleUpload({
        user: toBundlePublisher(req.user),
        logger: req.logger,
        credential: publicationCredential(req),
        tier: body.tier,
        scopeId: body.scope_id,
        slug: body.slug,
        title: body.title,
        description: body.description,
        visibility: body.visibility,
        tags: body.tags,
        gatedToGroupId: body.gated_to_group_id,
        commentPolicy: body.comment_policy,
        embedOrigins: body.embed_origins,
        files: uploaded.map(f => ({ path: f.path, size: f.size, mimeType: f.mime_type })),
        keep: body.keep,
        baseSha256Index: body.base_sha256_index,
        createOnly: body.create_only,
        ...(stored.length && {
          fileSources: {
            resolve: buildPublishFileSourceResolver(req),
            entries: stored.map(f => ({ path: f.path, fileId: f.file_id })),
          },
        }),
      }),
    declaredStatuses([403, 409, 422, 429])
  );

  res.setHeader('Cache-Control', 'private, no-store');
  return res.status(201).json({
    draft_id: result.draftId,
    upload_urls: result.uploadUrls.map(u => ({
      path: u.path,
      url: u.url,
      expires_at: u.expiresAt,
      ...(u.headers && { headers: u.headers }),
    })),
  });
});

export const config = {
  api: {
    externalResolver: true,
    bodyParser: { sizeLimit: '256kb' }, // metadata only; the files go to the presigned URLs
  },
};
