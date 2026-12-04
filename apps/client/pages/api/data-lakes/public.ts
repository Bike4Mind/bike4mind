import { baseApi } from '@server/middlewares/baseApi';
import { DATA_LAKE_READ_SCOPES } from '@bike4mind/server-utils/dataLakes/dataLakeScopes';
import { requireFeatureEnabled } from '@bike4mind/server-utils/middlewares/featureFlag';
import { Request } from 'express';
import { z } from 'zod';
import { toAccessContext } from '@bike4mind/server-utils/dataLakes/toAccessContext';
import { browsePublicLakes } from '@server/dataLakes/browsePublicLakes';

// Coerce + clamp the browse query. Strings arrive from the query string; empty search is
// dropped so it isn't sent to the repo as a no-op regex. Paging bounds mirror the repo clamp.
const BrowseQuery = z.object({
  q: z.string().trim().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(60).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});

const handler = baseApi({ requiredScopes: DATA_LAKE_READ_SCOPES })
  .use(requireFeatureEnabled('EnableDataLakes'))
  // GET /api/data-lakes/public - browse the public-lake discovery catalog (search + paging).
  // "Public" = readable by any SIGNED-IN user, not open to the world: baseApi() authenticates
  // by default, so an unauthenticated caller is rejected with 401 before this handler runs.
  .get(async (req: Request, res) => {
    const { q, limit, offset } = BrowseQuery.parse(req.query);
    const result = await browsePublicLakes(req, await toAccessContext(req), { search: q, limit, offset });
    return res.json(result);
  });

export const config = {
  api: { externalResolver: true },
};

export default handler;
