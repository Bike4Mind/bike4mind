import { parseOrBadRequest } from '@bike4mind/server-utils/utils/errors';
import { reopenIncidentRoute } from '@server/admin/statusPage/incidents';
import { IncidentReopenSchema } from '@server/admin/statusPage/schemas';
import { incidentIdOf } from '@server/admin/statusPage/shared';
import { adminApi } from '@server/middlewares/adminApi';
import { csrfProtection } from '@server/middlewares/csrfProtection';

/** Reopens an incident within 24 hours of its resolution. */
const handler = adminApi({
  auth: 'jwtOnly',
  maxBodySize: 64 * 1024,
  adminPermissions: { POST: 'status:manage' },
})
  .use(csrfProtection())
  .post(async (req, res) =>
    res.json(await reopenIncidentRoute(req, incidentIdOf(req.query), parseOrBadRequest(IncidentReopenSchema, req.body)))
  );

export const config = { api: { externalResolver: true, bodyParser: { sizeLimit: '64kb' } } };
export default handler;
