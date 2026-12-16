import { baseApi } from '@server/middlewares/baseApi';
import { DATA_LAKE_WRITE_SCOPES } from '@bike4mind/server-utils/dataLakes/dataLakeScopes';
import { requireFeatureEnabled } from '@bike4mind/server-utils/middlewares/featureFlag';
import { dataLakeService } from '@bike4mind/services';
import { withTransaction, dataLakeRepository, dataLakeAccessGrantRepository } from '@bike4mind/database';
import { Request } from 'express';
import { z } from 'zod';
import { dataLakeResponseSchema, ForbiddenError } from '@bike4mind/common';
import { toAccessContext } from '@bike4mind/server-utils/dataLakes/toAccessContext';
import { lakeConfigAuditDb } from '@bike4mind/server-utils/dataLakes/lakeConfigAuditDb';
import { respond } from '@server/utils/respond';

const Input = z
  .object({
    isPublic: z.boolean().optional(),
    requiredUserTag: z.string().max(200).nullable().optional(),
    requiredEntitlement: z.string().max(200).nullable().optional(),
  })
  .refine(v => Object.values(v).some(x => x !== undefined), { message: 'Provide at least one access setting' });

/**
 * POST /api/data-lakes/:id/platform-access  { isPublic?, requiredUserTag?, requiredEntitlement? }
 * Platform admin only, platform lakes only. Sets who may read the lake; the settings take effect once
 * the lake is released. A lake with a gate cannot be public.
 */
const handler = baseApi({ requiredScopes: DATA_LAKE_WRITE_SCOPES })
  .use(requireFeatureEnabled('EnableDataLakes'))
  .post(async (req: Request, res) => {
    const { id } = req.query as { id: string };
    const input = Input.parse(req.body);
    const ctx = await toAccessContext(req);
    if (!ctx.isAdmin) {
      throw new ForbiddenError('Only a platform admin can change a platform lake');
    }

    const lake = await dataLakeService.assertLakeAccessById(id, ctx, {
      db: { dataLakes: dataLakeRepository, dataLakeAccessGrants: dataLakeAccessGrantRepository },
    });
    dataLakeService.assertLakeWritable(lake);
    const actor = {
      userId: ctx.userId,
      isAdmin: ctx.isAdmin,
      administeredOrgIds: ctx.administeredOrgIds,
    };

    const result = await withTransaction(() =>
      dataLakeService.setPlatformLakeAccess(actor, lake.id, input, {
        db: {
          dataLakes: dataLakeRepository,
          dataLakeAccessGrants: dataLakeAccessGrantRepository,
          ...lakeConfigAuditDb,
        },
        logger: req.logger,
      })
    );
    return respond(res, dataLakeResponseSchema, result);
  });

export const config = {
  api: { externalResolver: true },
};

export default handler;
