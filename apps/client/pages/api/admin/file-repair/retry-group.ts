import { ApiKeyScope, FILE_REPAIR_RETRY, RetryFileRepairGroupSchema } from '@bike4mind/common';
import { adminApi } from '@server/middlewares/adminApi';
import { retryFileRepairGroup } from '@server/admin/files/fileRepair';
import { parseAdminActionReason, recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import { parseOrBadRequest } from '@bike4mind/server-utils/utils/errors';

const auditTarget = { kind: 'system', id: 'file-repair', displayName: 'File repair' } as const;

/** POST /api/admin/file-repair/retry-group { cause, reason }: retries the oldest files of one cause. */
const handler = adminApi({
  auth: 'jwtOnly',
  adminPermissions: { POST: FILE_REPAIR_RETRY },
  requiredScopes: [ApiKeyScope.ADMIN],
}).post(async (req, res) => {
  const { cause, reason: rawReason } = parseOrBadRequest(RetryFileRepairGroupSchema, req.body);
  const reason = parseAdminActionReason(rawReason);

  const result = await retryFileRepairGroup(cause, async candidateCount => {
    // Record the actor and reason before sending any jobs, including when the request cannot finish.
    await recordAdminActionFromRequest(req, {
      action: 'ops.file_repair.group_retry_requested',
      target: auditTarget,
      summary: `requested a file repair retry (${cause})`,
      reason,
      details: { cause, candidateCount },
    });
  });
  const { retried, failed } = result;

  await recordAdminActionFromRequest(req, {
    action: 'ops.file_repair.group_retried',
    target: auditTarget,
    summary: `retried ${retried} ${retried === 1 ? 'file' : 'files'} that could not be made searchable (${cause})`,
    reason,
    details: { cause, fileCount: retried, failed },
  });
  return res.json(result);
});

export const config = { api: { externalResolver: true } };
export default handler;
