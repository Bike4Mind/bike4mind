import { ApiKeyScope } from '@bike4mind/common';
import { adminApi } from '@server/middlewares/adminApi';
import { BadRequestError } from '@bike4mind/server-utils/utils/errors';
import { parseQaFilters, parseQaTimeZone } from '@server/qa/filters';
import { listQaRuns } from '@server/qa/reads';

/**
 * GET /api/admin/qa/runs?<filters>&before=<iso>&beforeId=<id>&tz=<IANA zone>.
 * Newest first, 50 per page. The first page also carries per-day totals.
 */
const handler = adminApi({
  adminPermissions: { GET: 'support:read' },
  requiredScopes: [ApiKeyScope.ADMIN],
}).get(async (req, res) => {
  const filters = parseQaFilters(req.query);
  let before: Date | undefined;
  if (typeof req.query.before === 'string') {
    before = new Date(req.query.before);
    if (Number.isNaN(before.getTime())) throw new BadRequestError('before must be an ISO timestamp');
  }
  const beforeId = req.query.beforeId;
  if (beforeId !== undefined && (!before || typeof beforeId !== 'string' || !/^[0-9a-f]{24}$/i.test(beforeId))) {
    throw new BadRequestError('beforeId must be a run id and requires before');
  }
  return res.json(
    await listQaRuns(
      filters,
      before ? { before, ...(beforeId ? { beforeId } : {}) } : { timeZone: parseQaTimeZone(req.query.tz) }
    )
  );
});

export default handler;
