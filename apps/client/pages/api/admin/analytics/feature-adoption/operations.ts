import { adoptionReceiptsQuerySchema } from '@client/app/utils/featureAdoption';
import { adminApi } from '@server/middlewares/adminApi';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import {
  FeatureAdoptionNotFoundError,
  FeatureAdoptionQueryError,
  getAdoptionReceipts,
} from '@server/analytics/featureAdoption';

export default adminApi({ auth: 'jwtOnly', adminPermissions: { GET: 'support:read' } })
  .use(rateLimit({ limit: 60, windowMs: 60_000, bucket: 'admin-feature-adoption-receipts' }))
  .get(async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    const parsed = adoptionReceiptsQuerySchema.safeParse(req.query);
    if (!parsed.success)
      return res.status(400).json({ message: parsed.error.issues[0]?.message ?? 'Invalid receipts query.' });
    try {
      return res.json(await getAdoptionReceipts(parsed.data));
    } catch (error) {
      if (error instanceof FeatureAdoptionQueryError) return res.status(400).json({ message: error.message });
      if (error instanceof FeatureAdoptionNotFoundError) return res.status(404).json({ message: error.message });
      throw error;
    }
  });

export const config = { api: { externalResolver: true } };
