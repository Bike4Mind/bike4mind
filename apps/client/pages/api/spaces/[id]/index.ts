// GET/PATCH/DELETE /api/spaces/:id
import { dataLakeAccessGrantRepository } from '@bike4mind/database/models/ai/DataLakeAccessGrantModel';
import {
  organizationRepository,
  orgDomainClaimRepository,
  spaceRepository,
  sessionRepository,
  agentRepository,
  inviteRepository,
  withTransaction,
} from '@bike4mind/database';
import { spaceService } from '@bike4mind/services';
import { SPACE_DESCRIPTION_MAX, SPACE_NAME_MAX } from '@bike4mind/common';
import { baseApi } from '@server/middlewares/baseApi';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { requireFeatureEnabled } from '@bike4mind/server-utils/middlewares/featureFlag';
import { withdrawSpaceListings } from '@bike4mind/server-utils/skillMarket/market';
import { loadSpaceView } from '@server/spaces/spaceAccess';
import { rescopeUserSubscriptions } from '@server/websocket/rescopeUserSubscriptions';
import { z } from 'zod';

const patchBodySchema = z.object({
  name: z.string().trim().min(1).max(SPACE_NAME_MAX).optional(),
  description: z.string().max(SPACE_DESCRIPTION_MAX).nullable().optional(),
  parentOrganizationId: z.string().min(1).nullable().optional(),
});

type Query = { id?: string };

const handler = baseApi({ auth: 'jwtOnly' })
  .use(requireFeatureEnabled('EnableSpaces'))
  .get(
    asyncHandler<{}, unknown, unknown, Query>(async (req, res) => {
      res.setHeader('Cache-Control', 'private, no-store');
      res.json(await loadSpaceView(req.user!, req.query.id));
    })
  )
  .patch(
    asyncHandler<{}, unknown, unknown, Query>(async (req, res) => {
      const body = patchBodySchema.parse(req.body);
      await withTransaction(() =>
        spaceService.update(
          req.user!,
          { spaceId: req.query.id ?? '', ...body },
          { db: { spaces: spaceRepository, organizations: organizationRepository } }
        )
      );
      res.json(await loadSpaceView(req.user!, req.query.id));
    })
  )
  .delete(
    asyncHandler<{}, unknown, unknown, Query>(async (req, res) => {
      const deleted = await withTransaction(async () => {
        const space = await spaceService.remove(
          req.user!,
          { spaceId: req.query.id ?? '' },
          { db: { spaces: spaceRepository, invites: inviteRepository, orgDomainClaims: orgDomainClaimRepository } }
        );
        await withdrawSpaceListings(space.id);
        await dataLakeAccessGrantRepository.removeAllForPrincipal('space', space.id);
        await sessionRepository.removeSpaceShares(space.id);
        await agentRepository.removeSpaceShares(space.id);
        return space;
      });
      await rescopeUserSubscriptions([deleted.ownerUserId, ...deleted.members.map(m => m.userId)], req.logger);
      res.status(204).end();
    })
  );

export default handler;
