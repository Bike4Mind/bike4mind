import { ApiKeyScope } from '@bike4mind/common';
import { adminApi } from '@server/middlewares/adminApi';
import { BadRequestError } from '@bike4mind/server-utils/utils/errors';
import { parseQaFilters, parseQaTimeZone } from '@server/qa/filters';
import { listQaRuns } from '@server/qa/reads';

/**
 * GET /api/admin/qa/runs?<filters>&before=<iso>&tz=<IANA zone>. Newest-first run list, 50 per page;
 * the first page also carries per-day totals, grouped in `tz`.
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
  const timeZone = parseQaTimeZone(req.query.tz);
  return res.json(await listQaRuns(filters, before ? { before } : { timeZone }));
});

export default handler;
