import { STATUS_PAGE_READ } from '@bike4mind/common';
import { getProbe } from '@server/admin/statusPage/reads';
import { adminApi } from '@server/middlewares/adminApi';

/** One probe's state and its recent results with capped, scrubbed error detail, for any status reader. */
const handler = adminApi({
  auth: 'jwtOnly',
  maxBodySize: 64 * 1024,
  adminPermissions: { GET: STATUS_PAGE_READ },
}).get(async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  return res.json(await getProbe(String(req.query.probeKey ?? '')));
});

export const config = { api: { externalResolver: true, bodyParser: { sizeLimit: '64kb' } } };
export default handler;
