import { STATUS_PAGE_READ } from '@bike4mind/common';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import mongoose from 'mongoose';
import { getDatabaseView } from '@server/admin/statusPage/databaseView';
import { defaultAtlasReader } from '@server/admin/statusPage/atlasReader';
import { adminApi, requireAdminPermission } from '@server/middlewares/adminApi';

/**
 * Ping latency, topology, database size and driver checks for the status page tab. Connection details are a
 * settings concern, so on top of reading the status page it needs `settings:manage`. Stages with an Atlas service
 * account also get cluster state, metrics, alerts and backups (see atlasAdapter.ts).
 */
const handler = adminApi({
  auth: 'jwtOnly',
  maxBodySize: 64 * 1024,
  adminPermissions: { GET: 'settings:manage' },
})
  .use((req, _res, next) => {
    requireAdminPermission(req, STATUS_PAGE_READ);
    next();
  })
  .use(rateLimit({ limit: 12, windowMs: 60_000, bucket: 'admin-status-database' }))
  .get(async (_req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    return res.json(await getDatabaseView(mongoose.connection, new Date(), defaultAtlasReader()));
  });

export const config = { api: { externalResolver: true, bodyParser: { sizeLimit: '64kb' } } };
export default handler;
