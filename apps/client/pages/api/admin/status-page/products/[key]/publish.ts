import { parseOrBadRequest } from '@bike4mind/server-utils/utils/errors';
import { publishProduct } from '@server/admin/statusPage/products';
import { ProductPublishSchema } from '@server/admin/statusPage/schemas';
import { productKeyOf } from '@server/admin/statusPage/shared';
import { adminApi } from '@server/middlewares/adminApi';
import { csrfProtection } from '@server/middlewares/csrfProtection';

/**
 * Moves a pending product to published (step-up). Refused while its monitoring still needs egress.
 * The body is only a version number, so the cap is deliberately tighter than the 64KB the rest of
 * this directory uses; keep it in step with the `sizeLimit` below.
 */
const handler = adminApi({
  auth: 'jwtOnly',
  maxBodySize: 4 * 1024,
  adminPermissions: { POST: 'status:manage' },
})
  .use(csrfProtection())
  .post(async (req, res) =>
    res.json(await publishProduct(req, productKeyOf(req.query), parseOrBadRequest(ProductPublishSchema, req.body)))
  );

export const config = { api: { externalResolver: true, bodyParser: { sizeLimit: '4kb' } } };
export default handler;
