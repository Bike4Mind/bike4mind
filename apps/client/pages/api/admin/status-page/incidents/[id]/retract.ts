import { parseOrBadRequest } from '@bike4mind/server-utils/utils/errors';
import { retractIncidentRoute } from '@server/admin/statusPage/incidents';
import { IncidentRetractSchema } from '@server/admin/statusPage/schemas';
import { incidentIdOf } from '@server/admin/statusPage/shared';
import { adminApi } from '@server/middlewares/adminApi';
import { csrfProtection } from '@server/middlewares/csrfProtection';

/** Removes an incident from every future public file. Full admins only. */
const handler = adminApi({
  auth: 'jwtOnly',
  maxBodySize: 64 * 1024,
  adminPermissions: { POST: 'status:manage' },
  fullAdminMethods: ['POST'],
})
  .use(csrfProtection())
  .post(async (req, res) =>
    res.json(
      await retractIncidentRoute(req, incidentIdOf(req.query), parseOrBadRequest(IncidentRetractSchema, req.body))
    )
  );

export const config = { api: { externalResolver: true, bodyParser: { sizeLimit: '64kb' } } };
export default handler;
