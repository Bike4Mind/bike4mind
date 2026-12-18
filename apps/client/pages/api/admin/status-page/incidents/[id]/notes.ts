import { parseOrBadRequest } from '@bike4mind/server-utils/utils/errors';
import { addNote } from '@server/admin/statusPage/incidents';
import { IncidentNoteSchema } from '@server/admin/statusPage/schemas';
import { incidentIdOf } from '@server/admin/statusPage/shared';
import { adminApi } from '@server/middlewares/adminApi';
import { csrfProtection } from '@server/middlewares/csrfProtection';

/** An internal note: admin-only text, no step-up, never public. */
const handler = adminApi({
  auth: 'jwtOnly',
  maxBodySize: 64 * 1024,
  adminPermissions: { POST: 'status:manage' },
})
  .use(csrfProtection())
  .post(async (req, res) =>
    res.json(await addNote(req, incidentIdOf(req.query), parseOrBadRequest(IncidentNoteSchema, req.body)))
  );

export const config = { api: { externalResolver: true, bodyParser: { sizeLimit: '64kb' } } };
export default handler;
