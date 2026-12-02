import { baseApi } from '@server/middlewares/baseApi';
import { requireFeatureEnabled } from '@bike4mind/server-utils/middlewares/featureFlag';
import { toAccessContext } from '@bike4mind/server-utils/dataLakes/toAccessContext';
import { isValidObjectId } from '@bike4mind/server-utils/utils/objectId';
import { dataLakeService } from '@bike4mind/services';
import { dataLakeRepository, dataLakeAccessGrantRepository, lakeFollowRepository } from '@bike4mind/database';
import { NotFoundError } from '@bike4mind/common';
import { Request } from 'express';

/**
 * POST /api/data-lakes/:id/follow   - follow a public lake the caller can read.
 * DELETE /api/data-lakes/:id/follow - unfollow; always succeeds. Both are idempotent.
 * Following is the reader's own choice, not lake configuration, so neither writes lake History.
 */
const handler = baseApi({ auth: 'jwtOnly' })
  .use(requireFeatureEnabled('EnableDataLakes'))
  .post(async (req: Request<{}, unknown, unknown, { id: string }>, res) => {
    const { id } = req.query;
    // One 404 for a malformed id, an unknown lake, a lake the caller cannot read and a private lake.
    const notFound = () => new NotFoundError('Data lake not found');
    if (!isValidObjectId(id)) throw notFound();
    const ctx = await toAccessContext(req);
    const lake = await dataLakeService.assertLakeAccessById(id, ctx, {
      db: { dataLakes: dataLakeRepository, dataLakeAccessGrants: dataLakeAccessGrantRepository },
    });
    if (!lake.isPublic || lake.status !== 'active') throw notFound();

    await lakeFollowRepository.follow(ctx.userId, String(lake.id), 'user');
    return res.json({ data: { followed: true } });
  })
  .delete(async (req: Request<{}, unknown, unknown, { id: string }>, res) => {
    await lakeFollowRepository.unfollow(req.user!.id, req.query.id);
    return res.json({ data: { followed: false } });
  });

export const config = {
  api: { externalResolver: true },
};

export default handler;
