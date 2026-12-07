import { parseOrBadRequest } from '@bike4mind/server-utils/utils/errors';
import { clearOverride, setOverride } from '@server/admin/statusPage/components';
import { ComponentOverrideClearSchema, ComponentOverrideSchema } from '@server/admin/statusPage/schemas';
import { slugOf } from '@server/admin/statusPage/shared';
import { adminApi } from '@server/middlewares/adminApi';
import { csrfProtection } from '@server/middlewares/csrfProtection';

/** Pins a component's state or suppresses its automatic state for a bounded time (POST), or clears it (DELETE). */
const handler = adminApi({
  auth: 'jwtOnly',
  maxBodySize: 64 * 1024,
  adminPermissions: { POST: 'status:manage', DELETE: 'status:manage' },
})
  .use(csrfProtection())
  .post(async (req, res) =>
    res
      .status(201)
      .json(await setOverride(req, slugOf(req.query), parseOrBadRequest(ComponentOverrideSchema, req.body)))
  )
  .delete(async (req, res) =>
    res.json(await clearOverride(req, slugOf(req.query), parseOrBadRequest(ComponentOverrideClearSchema, req.body)))
  );

export const config = { api: { externalResolver: true, bodyParser: { sizeLimit: '64kb' } } };
export default handler;
