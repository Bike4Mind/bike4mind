import { asyncHandler } from '@server/middlewares/asyncHandler';
import { baseApi } from '@server/middlewares/baseApi';
import { researchTaskService } from '@bike4mind/services';
import { requestOrigin } from '@bike4mind/server-utils/generationJobs/requestOrigin';
import { researchTaskJobsStartedFrom } from '@bike4mind/server-utils/utils/researchTasks';
import { assertOwnerCanAfford } from '@bike4mind/server-utils/billing/meterPlatformCompletion';
import { resolveSelectedBillingOrgId } from '@bike4mind/server-utils/billing/resolveRequestPayer';
import { admitRequestCompletion } from '@bike4mind/server-utils/utils/untrustedCompletionQuota';
import { researchTaskRepository, withTransaction } from '@bike4mind/database';

const handler = baseApi({ auth: true }).post(
  asyncHandler(async (req, res) => {
    const { taskId } = req.query as any;
    await admitRequestCompletion(req, { holdSlot: false });
    const payer = await resolveSelectedBillingOrgId(req);
    await assertOwnerCanAfford(req.user, payer);
    const result = await researchTaskService.retry(
      { id: taskId, userId: req.user.id },
      {
        db: {
          transaction: withTransaction,
          researchTasks: researchTaskRepository,
        },
        jobs: {
          researchTasks: researchTaskJobsStartedFrom(requestOrigin(req), payer),
        },
      }
    );

    return res.json(result);
  })
);

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
