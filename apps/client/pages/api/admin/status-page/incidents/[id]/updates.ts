import { parseOrBadRequest } from '@bike4mind/server-utils/utils/errors';
import { addIncidentUpdate, correctIncidentUpdate } from '@server/admin/statusPage/incidents';
import { IncidentUpdateCorrectSchema, IncidentUpdateCreateSchema } from '@server/admin/statusPage/schemas';
import { incidentIdOf } from '@server/admin/statusPage/shared';
import { adminApi } from '@server/middlewares/adminApi';
import { csrfProtection } from '@server/middlewares/csrfProtection';

/**
 * A new public update (POST), which may carry a new impact and component list applied in the same write, or a
 * correction of a recent update's text (PATCH). Both need step-up, and full admin on a security-classified incident.
 */
const handler = adminApi({
  auth: 'jwtOnly',
  maxBodySize: 64 * 1024,
  adminPermissions: { POST: 'status:manage', PATCH: 'status:manage' },
})
  .use(csrfProtection())
  .post(async (req, res) =>
    res.json(
      await addIncidentUpdate(req, incidentIdOf(req.query), parseOrBadRequest(IncidentUpdateCreateSchema, req.body))
    )
  )
  .patch(async (req, res) =>
    res.json(
      await correctIncidentUpdate(
        req,
        incidentIdOf(req.query),
        parseOrBadRequest(IncidentUpdateCorrectSchema, req.body)
      )
    )
  );

export const config = { api: { externalResolver: true, bodyParser: { sizeLimit: '64kb' } } };
export default handler;
