import { STATUS_PAGE_READ } from '@bike4mind/common';
import { listComponents } from '@server/admin/statusPage/components';
import { adminApi } from '@server/middlewares/adminApi';

const handler = adminApi({
  auth: 'jwtOnly',
  maxBodySize: 64 * 1024,
  adminPermissions: { GET: STATUS_PAGE_READ },
}).get(async (_req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  return res.json(await listComponents());
});

export const config = { api: { externalResolver: true, bodyParser: { sizeLimit: '64kb' } } };
export default handler;
