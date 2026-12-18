import { parseOrBadRequest } from '@bike4mind/server-utils/utils/errors';
import { resolveIncidentRoute } from '@server/admin/statusPage/incidents';
import { IncidentResolveSchema } from '@server/admin/statusPage/schemas';
import { incidentIdOf } from '@server/admin/statusPage/shared';
import { adminApi } from '@server/middlewares/adminApi';
import { csrfProtection } from '@server/middlewares/csrfProtection';

/** Resolves an incident, or completes or cancels a maintenance. */
const handler = adminApi({
  auth: 'jwtOnly',
  maxBodySize: 64 * 1024,
  adminPermissions: { POST: 'status:manage' },
})
  .use(csrfProtection())
  .post(async (req, res) =>
    res.json(
      await resolveIncidentRoute(req, incidentIdOf(req.query), parseOrBadRequest(IncidentResolveSchema, req.body))
    )
  );

export const config = { api: { externalResolver: true, bodyParser: { sizeLimit: '64kb' } } };
export default handler;
