import { parseOrBadRequest } from '@bike4mind/server-utils/utils/errors';
import { publishDraft } from '@server/admin/statusPage/incidents';
import { IncidentPublishSchema } from '@server/admin/statusPage/schemas';
import { incidentIdOf } from '@server/admin/statusPage/shared';
import { adminApi } from '@server/middlewares/adminApi';
import { csrfProtection } from '@server/middlewares/csrfProtection';

/** Publishes a draft: step-up, and full admin for a security-classified incident. */
const handler = adminApi({
  auth: 'jwtOnly',
  maxBodySize: 64 * 1024,
  adminPermissions: { POST: 'status:manage' },
})
  .use(csrfProtection())
  .post(async (req, res) =>
    res.json(await publishDraft(req, incidentIdOf(req.query), parseOrBadRequest(IncidentPublishSchema, req.body)))
  );

export const config = { api: { externalResolver: true, bodyParser: { sizeLimit: '64kb' } } };
export default handler;
