import { parseOrBadRequest } from '@bike4mind/server-utils/utils/errors';
import { attachIncidentPostmortem } from '@server/admin/statusPage/incidents';
import { IncidentPostmortemSchema } from '@server/admin/statusPage/schemas';
import { incidentIdOf } from '@server/admin/statusPage/shared';
import { adminApi } from '@server/middlewares/adminApi';
import { csrfProtection } from '@server/middlewares/csrfProtection';

/** Attaches a postmortem link or body to a closed incident. */
const handler = adminApi({
  auth: 'jwtOnly',
  maxBodySize: 64 * 1024,
  adminPermissions: { POST: 'status:manage' },
})
  .use(csrfProtection())
  .post(async (req, res) =>
    res.json(
      await attachIncidentPostmortem(
        req,
        incidentIdOf(req.query),
        parseOrBadRequest(IncidentPostmortemSchema, req.body)
      )
    )
  );

export const config = { api: { externalResolver: true, bodyParser: { sizeLimit: '64kb' } } };
export default handler;
