import { STATUS_PAGE_READ } from '@bike4mind/common';
import { getOverview } from '@server/admin/statusPage/reads';
import { adminApi } from '@server/middlewares/adminApi';

/** Counts, freshness and the overrides in force: the header of the status page tab. */
const handler = adminApi({
  auth: 'jwtOnly',
  maxBodySize: 64 * 1024,
  adminPermissions: { GET: STATUS_PAGE_READ },
}).get(async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  return res.json(await getOverview(req));
});

export const config = { api: { externalResolver: true, bodyParser: { sizeLimit: '64kb' } } };
export default handler;
