import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import { publishSnapshotNow } from '@server/admin/statusPage/reads';
import { adminApi } from '@server/middlewares/adminApi';
import { csrfProtection } from '@server/middlewares/csrfProtection';

/** Publishes what is stored now under the publish lease, without probing. */
const handler = adminApi({
  auth: 'jwtOnly',
  maxBodySize: 64 * 1024,
  adminPermissions: { POST: 'status:manage' },
})
  .use(csrfProtection())
  .use(rateLimit({ limit: 6, windowMs: 60_000, bucket: 'admin-status-publish' }))
  .post(async (req, res) => res.json(await publishSnapshotNow(req)));

export const config = { api: { externalResolver: true, bodyParser: { sizeLimit: '64kb' } } };
export default handler;
