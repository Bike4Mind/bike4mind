import { STATUS_PAGE_READ } from '@bike4mind/common';
import { parseOrBadRequest } from '@bike4mind/server-utils/utils/errors';
import { createProduct, listProducts } from '@server/admin/statusPage/products';
import { ProductCreateSchema } from '@server/admin/statusPage/schemas';
import { adminApi } from '@server/middlewares/adminApi';
import { csrfProtection } from '@server/middlewares/csrfProtection';

/** The product registry (GET), or a new pending product (POST). Egress is set separately, by a full admin. */
const handler = adminApi({
  auth: 'jwtOnly',
  maxBodySize: 64 * 1024,
  adminPermissions: { GET: STATUS_PAGE_READ, POST: 'status:manage' },
})
  .use(csrfProtection())
  .get(async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    return res.json(await listProducts(req));
  })
  .post(async (req, res) =>
    res.status(201).json(await createProduct(req, parseOrBadRequest(ProductCreateSchema, req.body)))
  );

export const config = { api: { externalResolver: true, bodyParser: { sizeLimit: '64kb' } } };
export default handler;
