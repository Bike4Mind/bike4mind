import { parseOrBadRequest } from '@bike4mind/server-utils/utils/errors';
import { clearProductEgress, setProductEgress } from '@server/admin/statusPage/products';
import { ProductEgressSchema, ProductVersionReasonSchema } from '@server/admin/statusPage/schemas';
import { productKeyOf } from '@server/admin/statusPage/shared';
import { adminApi } from '@server/middlewares/adminApi';
import { csrfProtection } from '@server/middlewares/csrfProtection';

/**
 * Sets (POST) or clears (DELETE) where probe traffic for a product may go. Full admin only, with step-up.
 * Both bodies are a fixed small shape, so the cap is deliberately tighter than the 64KB the rest of
 * this directory uses; keep it in step with the `sizeLimit` below.
 */
const handler = adminApi({
  auth: 'jwtOnly',
  maxBodySize: 16 * 1024,
  adminPermissions: { POST: 'status:manage', DELETE: 'status:manage' },
  fullAdminMethods: ['POST', 'DELETE'],
})
  .use(csrfProtection())
  .post(async (req, res) =>
    res.json(await setProductEgress(req, productKeyOf(req.query), parseOrBadRequest(ProductEgressSchema, req.body)))
  )
  .delete(async (req, res) =>
    res.json(
      await clearProductEgress(req, productKeyOf(req.query), parseOrBadRequest(ProductVersionReasonSchema, req.body))
    )
  );

export const config = { api: { externalResolver: true, bodyParser: { sizeLimit: '16kb' } } };
export default handler;
