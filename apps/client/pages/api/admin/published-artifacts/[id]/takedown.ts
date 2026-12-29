import { Request } from 'express';
import { z } from 'zod';
import { deletePublishThumbnail, enqueuePublishThumbnail } from '@bike4mind/server-utils/utils/publishThumbnails';
import { ApiKeyScope, assertCanActOnAdminTarget, isFullAdmin, NotFoundError } from '@bike4mind/common';
import { adminApi } from '@server/middlewares/adminApi';
import { PublishedArtifact, PublishedArtifactReport, User, withTransaction } from '@bike4mind/database';
import { invalidatePublishCdn, toCacheTarget } from '@server/services/publish';
import { findPostByFormerAddress } from '@server/services/publish/formerAddress';
import { ConflictError } from '@bike4mind/server-utils/utils/errors';
import { recordAdminActionFromRequest, userAuditTarget } from '@bike4mind/server-utils/utils/adminAudit';

/**
 * Admin takedown / restore for a public page.
 *   POST   -> take the page down: soft-delete it, mark moderationStatus
 *            'taken_down' with a reason, resolve its open reports, purge
 *            the CDN so it stops serving immediately, and delete its
 *            owner-only thumbnail.
 *   DELETE -> restore a taken-down page (un-delete, back to 'active'), purge
 *            the CDN so the cached 404 stops serving immediately, and queue a
 *            fresh thumbnail for a bundle.
 *
 * State changes use a single atomic findOneAndUpdate (not load-mutate-save) so
 * concurrent admin actions can't clobber each other.
 */

const TakedownSchema = z.object({ reason: z.string().max(1000).optional() });

const auditDetails = (artifact: { publicId: string; tier: string; scopeId: string; slug: string; title: string }) => ({
  publicId: artifact.publicId,
  tier: artifact.tier,
  scopeId: artifact.scopeId,
  slug: artifact.slug,
  title: artifact.title,
});

/** Strip CR/LF from admin-supplied free text before it reaches the log line. */
const oneLine = (s: string) => s.replace(/[\r\n]+/g, ' ').trim();

/** Read the owner inside the lifecycle transaction and bind the write to that checked owner. */
const checkedOwnerFilter = async (actor: Request['user'], publicId: string) => {
  if (isFullAdmin(actor)) return {};
  const artifact = await PublishedArtifact.findOne({ publicId }).select('ownerId publishedAs').lean();
  if (!artifact) throw new NotFoundError('Artifact not found');
  const owner = await User.findById(artifact.ownerId).select('isAdmin adminPermissions adminRoleIds').lean();
  // An official post outlives its author's account, so a missing author must not block moderating it.
  if (!owner && artifact.publishedAs !== 'organization') throw new NotFoundError('Artifact owner not found');
  if (owner) assertCanActOnAdminTarget(actor, owner, 'moderate published pages owned by');
  return { ownerId: artifact.ownerId };
};

const handler = adminApi({
  requiredScopes: [ApiKeyScope.ADMIN],
  adminPermissions: { POST: 'users:moderate', DELETE: 'users:moderate' },
})
  .post(async (req: Request, res) => {
    const publicId = String(req.query.id);
    const parsed = TakedownSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid request', details: parsed.error.issues });
    }

    const adminId = String(req.user.id);
    const artifact = await withTransaction(async () => {
      const ownerFilter = await checkedOwnerFilter(req.user, publicId);
      // Atomic take-down: soft-delete + moderation flags in one write so two
      // concurrent admins can't race load->mutate->save (last-writer-wins).
      const takenDown = await PublishedArtifact.findOneAndUpdate(
        { publicId, deletedAt: null, ...ownerFilter },
        {
          $set: {
            moderationStatus: 'taken_down',
            takedownReason: parsed.data.reason ?? null,
            deletedAt: new Date(),
            deletedBy: adminId,
          },
          $unset: { thumbnail: 1 },
        },
        { returnDocument: 'before' }
      );
      if (!takenDown) return null;

      // Resolve any open reports against this page as actioned.
      await PublishedArtifactReport.updateMany(
        { publicId, status: 'open' },
        { $set: { status: 'actioned', resolvedBy: adminId, resolvedAt: new Date() } }
      );

      await recordAdminActionFromRequest(req, {
        action: 'moderation.published_artifact.taken_down',
        target: await userAuditTarget(takenDown.ownerId),
        summary: `took down published page ${publicId}`,
        details: auditDetails(takenDown),
        reason: parsed.data.reason,
      });
      return takenDown;
    });
    if (!artifact) {
      return res.status(404).json({ error: 'Artifact not found or already taken down' });
    }

    // Purge the CDN so the removed page stops serving from cache immediately
    // (the short Cache-Control is only the backstop). Fire-and-forget: the
    // service swallows its own errors, so awaiting would only add AWS latency.
    void invalidatePublishCdn(toCacheTarget(artifact), req.logger);

    // Delete only the record detached by this atomic write. A concurrent restore may already
    // have a new thumbnail, so a prefix sweep would delete that fresh render too.
    if (artifact.thumbnail?.key) {
      await deletePublishThumbnail(publicId, artifact.thumbnail.key, req.logger);
    }

    req.logger.info(
      `[PUBLISH] takedown ${publicId} by admin=${req.user.id} reason="${oneLine(parsed.data.reason ?? '')}"`
    );
    return res.status(200).json({ ok: true });
  })
  .delete(async (req: Request, res) => {
    const publicId = String(req.query.id);

    // Restore only a previously taken-down page, atomically. Un-deleting clears
    // deletedAt, which re-activates the partial unique index on {tier,scopeId,slug};
    // if the slug was re-published while this page was down, the update collides
    // (E11000); surface that as a 409 rather than a 500.
    let artifact;
    try {
      artifact = await withTransaction(async () => {
        const ownerFilter = await checkedOwnerFilter(req.user, publicId);
        const page = await PublishedArtifact.findOne({ publicId, moderationStatus: 'taken_down' })
          .select('tier scopeId slug')
          .lean();
        if (page && (await findPostByFormerAddress({ tier: page.tier, scopeId: page.scopeId, slug: page.slug }))) {
          throw new ConflictError('Cannot restore - this URL now belongs to an official post.');
        }
        // reportCount is intentionally NOT reset - it's an audit trail. A restored
        // page therefore re-appears (briefly) near the top of the `status=reported`
        // sort until its reports resolve organically; preferred over erasing history.
        const restored = await PublishedArtifact.findOneAndUpdate(
          { publicId, moderationStatus: 'taken_down', ...ownerFilter },
          // A pipeline, to copy reportCount: Explore counts only the reports made after this review.
          [
            {
              $set: {
                moderationStatus: 'active',
                takedownReason: null,
                deletedAt: null,
                deletedBy: null,
                reviewedReportCount: { $ifNull: ['$reportCount', 0] },
              },
            },
          ],
          { returnDocument: 'after', updatePipeline: true }
        );
        if (!restored) return null;

        await recordAdminActionFromRequest(req, {
          action: 'moderation.published_artifact.takedown_reverted',
          target: await userAuditTarget(restored.ownerId),
          summary: `restored taken-down published page ${publicId}`,
          details: auditDetails(restored),
        });
        return restored;
      });
    } catch (err) {
      if ((err as { code?: number }).code === 11000) {
        return res.status(409).json({
          error: 'Cannot restore - another page now occupies this URL or this artifact API page.',
        });
      }
      throw err;
    }
    if (!artifact) {
      return res.status(404).json({ error: 'No taken-down artifact with that id' });
    }

    // Purge the cached 404 so the restored page is reachable immediately.
    void invalidatePublishCdn(toCacheTarget(artifact), req.logger);

    // The takedown deleted the thumbnail; render the restored version again. Never throws.
    if (artifact.source?.kind === 'bundle' && artifact.sha256Index) {
      await enqueuePublishThumbnail({ publicId, versionId: artifact.sha256Index }, req.logger);
    }

    req.logger.info(`[PUBLISH] restore ${publicId} by admin=${req.user.id}`);
    return res.status(200).json({ ok: true });
  });

export const config = {
  api: { externalResolver: true },
};

export default handler;
