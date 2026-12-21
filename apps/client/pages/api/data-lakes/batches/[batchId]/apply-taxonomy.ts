import { refuseMcpKeyLakeJoin } from '@server/dataLakes/mcpKeyLakeJoin';
import { baseApi } from '@server/middlewares/baseApi';
import { DATA_LAKE_WRITE_SCOPES } from '@bike4mind/server-utils/dataLakes/dataLakeScopes';
import { requireFeatureEnabled } from '@bike4mind/server-utils/middlewares/featureFlag';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import {
  dataLakeBatchRepository,
  dataLakeRepository,
  dataLakeAccessGrantRepository,
  fabFileRepository,
} from '@bike4mind/database';
import { dataLakeService } from '@bike4mind/services';
import { ApplyTaxonomyRequestInput } from '@bike4mind/common';
import { Request } from 'express';
import { toAccessContext } from '@bike4mind/server-utils/dataLakes/toAccessContext';
import { recordTaxonomyTagsApplySkipped } from '@bike4mind/server-utils/utils/cloudwatch';
import { serializeLakeClaim } from '@bike4mind/server-utils/dataLakes/serializeLakeClaim';

// The guarded 'ready' -> 'applying' claim already means only one apply per completed
// analysis can succeed, but a rejected call still costs a batch + lake lookup, and this
// can be combined with reanalyze-taxonomy's daily cap to repeat a full-batch write many
// times a day. Matches the sibling reanalyze-taxonomy endpoint's rate-limit pattern.
const APPLY_TAXONOMY_HOURLY_CAP = 60;
const HOUR_MS = 60 * 60 * 1000;

const handler = baseApi({ requiredScopes: DATA_LAKE_WRITE_SCOPES })
  .use(requireFeatureEnabled('EnableDataLakes'))
  .use(rateLimit({ limit: APPLY_TAXONOMY_HOURLY_CAP, windowMs: HOUR_MS, bucket: 'data-lakes/apply-taxonomy' }))
  // POST: apply the reviewed/edited AI tag suggestions to every matching file in the batch.
  .post(async (req: Request, res) => {
    const { batchId } = req.query as { batchId: string };
    const data = ApplyTaxonomyRequestInput.parse(req.body);
    refuseMcpKeyLakeJoin(req.apiKeyInfo);

    const ctx = await toAccessContext(req);
    const result = await dataLakeService.applyTaxonomySuggestions(
      ctx,
      batchId,
      data.tags.filter(t => !t.deleted),
      {
        db: {
          dataLakes: dataLakeRepository,
          dataLakeAccessGrants: dataLakeAccessGrantRepository,
          batches: dataLakeBatchRepository,
          fabFiles: fabFileRepository,
        },
        logger: console,
        metrics: { recordTagsApplySkipped: recordTaxonomyTagsApplySkipped },
        serializeClaim: serializeLakeClaim,
      }
    );

    return res.json(result);
  });

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
