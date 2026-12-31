import { z } from 'zod';
import { Request } from 'express';
import { Session, sessionRepository } from '@bike4mind/database/models/auth/SessionModel';
import { spaceRepository } from '@bike4mind/database/models/infra/admin/SpaceModel';
import { BadRequestError, NotFoundError } from '@bike4mind/server-utils/utils/errors';
import { requireFeatureEnabled } from '@bike4mind/server-utils/middlewares/featureFlag';
import { firstQueryValue } from '@bike4mind/server-utils/dataLakes/firstQueryValue';
import { baseApi } from '@server/middlewares/baseApi';
import { loadSpaceForMember } from '@server/spaces/spaceAccess';
import { rescopeUserSubscriptions } from '@server/websocket/rescopeUserSubscriptions';

// Space ids are lowercase hex; stored shares and Space reach compare the canonical string.
const spaceIdSchema = z.string().trim().toLowerCase().min(1);
const bodySchema = z.object({ spaceId: spaceIdSchema });

type SpaceSharesQuery = { id?: string; spaceId?: string | string[] };

const sessionIdOf = (req: Request<{}, unknown, unknown, SpaceSharesQuery>) => {
  const id = req.query.id;
  if (typeof id !== 'string' || !id) throw new BadRequestError('Invalid session id');
  return id;
};

const spacesOf = async (id: string) =>
  ((await Session.findById(id, { spaces: 1 }).lean())?.spaces ?? []).map(({ spaceId, permissions }) => ({
    spaceId,
    permissions,
  }));

/**
 * POST /api/sessions/[id]/space-shares `{ spaceId }` shares a notebook read-only with a Space.
 * DELETE /api/sessions/[id]/space-shares?spaceId= removes that share.
 *
 * Who may add: anyone with share access on the notebook (owner or a `share` grant) who is a live
 * member of the Space. An org notebook goes only to a Space inside that org; members outside the org
 * do not reach it either (spaceShareReadCondition). Who may remove: the same people, or the Space's
 * owner. Internal web route, not a public contract.
 */
const handler = baseApi({ auth: 'jwtOnly' })
  .use(requireFeatureEnabled('EnableSpaces'))
  .post(async (req: Request<{}, unknown, unknown, SpaceSharesQuery>, res) => {
    const id = sessionIdOf(req);
    const { spaceId } = bodySchema.parse(req.body);

    const session = await sessionRepository.shareable.findShareAccessById(req.user!, id);
    if (!session) throw new NotFoundError('Session not found');

    const space = await loadSpaceForMember(req.user!, spaceId);
    if (session.organizationId && space.parentOrganizationId !== session.organizationId) {
      throw new BadRequestError("An organization's notebook can only be shared with a Space inside that organization");
    }

    // The $ne guard makes a repeat share a no-op instead of a second row. space.id is canonical; reach compares it.
    await Session.updateOne(
      { _id: id, 'spaces.spaceId': { $ne: space.id } },
      { $push: { spaces: { spaceId: space.id, permissions: ['read'] } } },
      { runValidators: true }
    );
    return res.json({ spaces: await spacesOf(id) });
  })
  .delete(async (req: Request<{}, unknown, unknown, SpaceSharesQuery>, res) => {
    const id = sessionIdOf(req);
    const spaceId = spaceIdSchema.parse(firstQueryValue(req.query.spaceId));

    const canShare = !!(await sessionRepository.shareable.findShareAccessById(req.user!, id));
    if (!canShare) {
      const [space, shared] = await Promise.all([
        spaceRepository.findLiveById(spaceId),
        Session.exists({ _id: id, 'spaces.spaceId': spaceId }),
      ]);
      if (!shared || space?.ownerUserId !== req.user!.id) throw new NotFoundError('Session not found');
    }

    const { modifiedCount } = await Session.updateOne(
      { _id: id, 'spaces.spaceId': spaceId },
      { $pull: { spaces: { spaceId } } },
      { runValidators: true }
    );
    if (modifiedCount > 0) {
      const space = await spaceRepository.findLiveById(spaceId);
      if (space) {
        await rescopeUserSubscriptions([space.ownerUserId, ...space.members.map(m => m.userId)], req.logger);
      }
    }
    // This response lists the other Spaces only for a caller with share access.
    return res.json({ spaces: canShare ? await spacesOf(id) : [] });
  });

export default handler;
