import { STATUS_PAGE_READ } from '@bike4mind/common';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import { getOpsSignals } from '@server/admin/statusPage/opsSignals';
import { adminApi } from '@server/middlewares/adminApi';

/**
 * Queue age, dead letters, ECS tasks, breakers, alarms, scheduled job freshness and the external check
 * history, for any status reader. The CloudWatch reads are billed, so the route is rate limited per user.
 */
const handler = adminApi({
  auth: 'jwtOnly',
  maxBodySize: 64 * 1024,
  adminPermissions: { GET: STATUS_PAGE_READ },
})
  .use(rateLimit({ limit: 12, windowMs: 60_000, bucket: 'admin-status-ops-signals' }))
  .get(async (_req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    return res.json(await getOpsSignals());
  });

export const config = { api: { externalResolver: true, bodyParser: { sizeLimit: '64kb' } } };
export default handler;
