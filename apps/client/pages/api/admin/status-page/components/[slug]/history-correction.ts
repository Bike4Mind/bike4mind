import { parseOrBadRequest } from '@bike4mind/server-utils/utils/errors';
import { correctHistory } from '@server/admin/statusPage/components';
import { HistoryCorrectionSchema } from '@server/admin/statusPage/schemas';
import { slugOf } from '@server/admin/statusPage/shared';
import { adminApi } from '@server/middlewares/adminApi';
import { csrfProtection } from '@server/middlewares/csrfProtection';

/** Treats a range of a component's uptime history as unknown. Full admins only. */
const handler = adminApi({
  auth: 'jwtOnly',
  maxBodySize: 64 * 1024,
  adminPermissions: { POST: 'status:manage' },
  fullAdminMethods: ['POST'],
})
  .use(csrfProtection())
  .post(async (req, res) =>
    res
      .status(201)
      .json(await correctHistory(req, slugOf(req.query), parseOrBadRequest(HistoryCorrectionSchema, req.body)))
  );

export const config = { api: { externalResolver: true, bodyParser: { sizeLimit: '64kb' } } };
export default handler;
