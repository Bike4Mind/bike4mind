import { STATUS_PAGE_READ } from '@bike4mind/common';
import { parseOrBadRequest } from '@bike4mind/server-utils/utils/errors';
import { createIncidentDraft, listIncidents } from '@server/admin/statusPage/incidents';
import { IncidentCreateSchema, IncidentListQuerySchema } from '@server/admin/statusPage/schemas';
import { adminApi } from '@server/middlewares/adminApi';
import { csrfProtection } from '@server/middlewares/csrfProtection';

/** Incidents and maintenance by state (GET), or a new draft (POST). A draft never reaches a public file. */
const handler = adminApi({
  auth: 'jwtOnly',
  maxBodySize: 64 * 1024,
  adminPermissions: { GET: STATUS_PAGE_READ, POST: 'status:manage' },
})
  .use(csrfProtection())
  .get(async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    return res.json(await listIncidents(req, parseOrBadRequest(IncidentListQuerySchema, req.query)));
  })
  .post(async (req, res) =>
    res.status(201).json(await createIncidentDraft(req, parseOrBadRequest(IncidentCreateSchema, req.body)))
  );

export const config = { api: { externalResolver: true, bodyParser: { sizeLimit: '64kb' } } };
export default handler;
