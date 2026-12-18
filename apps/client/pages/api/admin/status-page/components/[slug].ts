import { STATUS_PAGE_READ } from '@bike4mind/common';
import { parseOrBadRequest } from '@bike4mind/server-utils/utils/errors';
import { getComponentDetail, patchComponent } from '@server/admin/statusPage/components';
import { ComponentPatchSchema } from '@server/admin/statusPage/schemas';
import { slugOf } from '@server/admin/statusPage/shared';
import { adminApi } from '@server/middlewares/adminApi';
import { csrfProtection } from '@server/middlewares/csrfProtection';

/** One component with its probes and override history (GET), or an edit of its display fields (PATCH, step-up). */
const handler = adminApi({
  auth: 'jwtOnly',
  maxBodySize: 64 * 1024,
  adminPermissions: { GET: STATUS_PAGE_READ, PATCH: 'status:manage' },
})
  .use(csrfProtection())
  .get(async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    return res.json(await getComponentDetail(slugOf(req.query)));
  })
  .patch(async (req, res) =>
    res.json(await patchComponent(req, slugOf(req.query), parseOrBadRequest(ComponentPatchSchema, req.body)))
  );

export const config = { api: { externalResolver: true, bodyParser: { sizeLimit: '64kb' } } };
export default handler;
