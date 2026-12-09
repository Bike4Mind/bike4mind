import { STATUS_PAGE_READ } from '@bike4mind/common';
import { parseOrBadRequest } from '@bike4mind/server-utils/utils/errors';
import { getProductDetail, patchProduct, retireProduct } from '@server/admin/statusPage/products';
import { ProductPatchSchema, ProductVersionReasonSchema } from '@server/admin/statusPage/schemas';
import { productKeyOf } from '@server/admin/statusPage/shared';
import { adminApi } from '@server/middlewares/adminApi';
import { csrfProtection } from '@server/middlewares/csrfProtection';

/** One product (GET), an edit of everything but egress (PATCH), or its retirement (DELETE). */
const handler = adminApi({
  auth: 'jwtOnly',
  maxBodySize: 64 * 1024,
  adminPermissions: { GET: STATUS_PAGE_READ, PATCH: 'status:manage', DELETE: 'status:manage' },
})
  .use(csrfProtection())
  .get(async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    return res.json(await getProductDetail(req, productKeyOf(req.query)));
  })
  .patch(async (req, res) =>
    res.json(await patchProduct(req, productKeyOf(req.query), parseOrBadRequest(ProductPatchSchema, req.body)))
  )
  .delete(async (req, res) =>
    res.json(await retireProduct(req, productKeyOf(req.query), parseOrBadRequest(ProductVersionReasonSchema, req.body)))
  );

export const config = { api: { externalResolver: true, bodyParser: { sizeLimit: '64kb' } } };
export default handler;
