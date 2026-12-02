import { baseApi } from '@server/middlewares/baseApi';
import { optionalAuth } from '@server/middlewares/optionalAuth';
import { Annotation, PublishedArtifact } from '@bike4mind/database';
import { UpdateAnnotationRequestSchema, type PublishScopeTier } from '@bike4mind/common';
import { toAnnotationDto, type AnnotationLean } from '@server/services/publish';
import { isValidObjectId } from '@bike4mind/server-utils/utils/objectId';
import { mayManagePublication } from '@server/services/publish/publicationControl';

/**
 * /api/publish/annotations/[publicId]/[id] - mutate a single annotation.
 *
 *   PATCH  -> edit body (author only) and/or toggle resolution (author, or anyone
 *            who may manage the artifact)
 *   DELETE -> soft-delete (author, or anyone who may manage the artifact)
 *
 * All mutations require an authenticated caller. Annotations are never
 * hard-deleted so the collection stays an audit trail for the future
 * approval/signature surfaces.
 */

async function mayModerate(publicId: string, user: { id: string; isAdmin?: boolean | null }): Promise<boolean> {
  const artifact = await PublishedArtifact.findOne({ publicId, deletedAt: null })
    .select('ownerId tier scopeId')
    .lean<{ ownerId: string; tier: PublishScopeTier; scopeId: string } | null>();
  return (
    !!artifact &&
    (await mayManagePublication(
      { ownerId: String(artifact.ownerId), tier: artifact.tier, scopeId: String(artifact.scopeId) },
      user
    ))
  );
}

const handler = baseApi({ auth: false })
  .use(optionalAuth)
  .patch(async (req, res) => {
    if (!req.user?.id) return res.status(401).json({ error: 'Authentication required' });
    const { publicId, id } = req.query as { publicId?: string; id?: string };
    if (!publicId || !id) return res.status(400).json({ error: 'Missing publicId or id' });

    const parsed = UpdateAnnotationRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid request', details: parsed.error.issues });
    }

    const ann = isValidObjectId(id) ? await Annotation.findOne({ _id: id, publicId, deletedAt: null }) : null;
    if (!ann) return res.status(404).json({ error: 'Not found' });

    const userId = String(req.user.id);
    const isAdmin = Boolean(req.user.isAdmin);
    const isAuthor = ann.authorId === userId;

    if (parsed.data.body !== undefined) {
      // Editing the text is author-only - it's their words. Admins may resolve or
      // delete (below), but not reword someone else's comment.
      if (!isAuthor) return res.status(403).json({ error: 'Only the author may edit this annotation' });
      ann.body = parsed.data.body;
    }
    if (parsed.data.resolved !== undefined) {
      // Resolving is author, artifact owner, or admin.
      const isOwner = isAuthor || isAdmin || (await mayModerate(publicId, { id: userId, isAdmin }));
      if (!isOwner) return res.status(403).json({ error: 'Not authorized to resolve this annotation' });
      if (parsed.data.resolved) {
        ann.resolvedAt = new Date();
        ann.resolvedBy = userId;
      } else {
        ann.resolvedAt = null;
        ann.resolvedBy = null;
      }
    }

    await ann.save();
    return res.status(200).json(toAnnotationDto(ann.toObject() as unknown as AnnotationLean));
  })
  .delete(async (req, res) => {
    if (!req.user?.id) return res.status(401).json({ error: 'Authentication required' });
    const { publicId, id } = req.query as { publicId?: string; id?: string };
    if (!publicId || !id) return res.status(400).json({ error: 'Missing publicId or id' });

    const ann = isValidObjectId(id) ? await Annotation.findOne({ _id: id, publicId, deletedAt: null }) : null;
    if (!ann) return res.status(404).json({ error: 'Not found' });

    const userId = String(req.user.id);
    const isAdmin = Boolean(req.user.isAdmin);
    const allowed = ann.authorId === userId || isAdmin || (await mayModerate(publicId, { id: userId, isAdmin }));
    if (!allowed) return res.status(403).json({ error: 'Not authorized to delete this annotation' });

    await ann.softDelete(userId);
    req.logger.info(`[ANNOTATE] delete publicId=${publicId} id=${id} by=${userId}`);
    return res.status(204).end();
  });

export const config = {
  api: { externalResolver: true, bodyParser: { sizeLimit: '64kb' } },
};

export default handler;
