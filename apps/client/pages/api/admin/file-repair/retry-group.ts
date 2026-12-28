import { ApiKeyScope, FILE_REPAIR_RETRY, RetryFileRepairGroupSchema } from '@bike4mind/common';
import { adminApi } from '@server/middlewares/adminApi';
import { retryFileRepairGroup } from '@server/admin/files/fileRepair';
import { parseAdminActionReason, recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import { parseOrBadRequest } from '@bike4mind/server-utils/utils/errors';

/** POST /api/admin/file-repair/retry-group { cause, reason }: retries the oldest files of one cause. */
const handler = adminApi({
  auth: 'jwtOnly',
  adminPermissions: { POST: FILE_REPAIR_RETRY },
  requiredScopes: [ApiKeyScope.ADMIN],
}).post(async (req, res) => {
  const { cause, reason: rawReason } = parseOrBadRequest(RetryFileRepairGroupSchema, req.body);
  const reason = parseAdminActionReason(rawReason);

  const { retried, failed } = await retryFileRepairGroup(cause);

  await recordAdminActionFromRequest(req, {
    action: 'ops.file_repair.group_retried',
    target: { kind: 'system', id: 'file-repair', displayName: 'File repair' },
    summary: `retried ${retried} files that could not be made searchable (${cause})`,
    reason,
    details: { cause, fileCount: retried, failed },
  });
  return res.json({ retried });
});

export const config = { api: { externalResolver: true } };
export default handler;
