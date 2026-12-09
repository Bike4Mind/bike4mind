import { STATUS_PAGE_READ } from '@bike4mind/common';
import { getPreview } from '@server/admin/statusPage/reads';
import { adminApi } from '@server/middlewares/adminApi';

/** The public files a publish would write now, each marked new, changed or unchanged against the stored copy. */
const handler = adminApi({
  auth: 'jwtOnly',
  maxBodySize: 64 * 1024,
  adminPermissions: { GET: STATUS_PAGE_READ },
}).get(async (_req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  return res.json(await getPreview());
});

export const config = { api: { externalResolver: true, bodyParser: { sizeLimit: '64kb' } } };
export default handler;
