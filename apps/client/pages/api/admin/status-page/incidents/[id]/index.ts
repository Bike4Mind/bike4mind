import { STATUS_PAGE_READ } from '@bike4mind/common';
import { parseOrBadRequest } from '@bike4mind/server-utils/utils/errors';
import { getIncidentDetail, patchIncident } from '@server/admin/statusPage/incidents';
import { IncidentPatchSchema } from '@server/admin/statusPage/schemas';
import { incidentIdOf } from '@server/admin/statusPage/shared';
import { adminApi } from '@server/middlewares/adminApi';
import { csrfProtection } from '@server/middlewares/csrfProtection';

/** One incident (GET), or an edit of a draft and its classification (PATCH). Lowering a classification is full admin. */
const handler = adminApi({
  auth: 'jwtOnly',
  maxBodySize: 64 * 1024,
  adminPermissions: { GET: STATUS_PAGE_READ, PATCH: 'status:manage' },
})
  .use(csrfProtection())
  .get(async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    return res.json(await getIncidentDetail(req, incidentIdOf(req.query)));
  })
  .patch(async (req, res) =>
    res.json(await patchIncident(req, incidentIdOf(req.query), parseOrBadRequest(IncidentPatchSchema, req.body)))
  );

export const config = { api: { externalResolver: true, bodyParser: { sizeLimit: '64kb' } } };
export default handler;
