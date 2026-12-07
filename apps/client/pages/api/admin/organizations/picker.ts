import { CREDITS_ANALYTICS_READ } from '@bike4mind/common';
import { organizationRepository } from '@bike4mind/database/models/infra/admin/OrganizationModel';
import { adminApi } from '@server/middlewares/adminApi';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { z } from 'zod';

const pickerQuerySchema = z.object({
  query: z.string().max(100).optional(),
  limit: z.coerce.number().int().positive().max(50).prefault(20),
});

// Id and name of team organizations only, for the Credits tab's organization pickers. Unlike
// GET /api/organizations it never returns members, billing or credit fields, so a delegate who
// can read org credits can choose an org without being handed the organization records.
const handler = adminApi({
  auth: 'jwtOnly',
  adminPermissions: { GET: CREDITS_ANALYTICS_READ },
}).get(
  asyncHandler(async (req, res) => {
    const parsed = pickerQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return res.status(400).json({ message: parsed.error.issues[0]?.message ?? 'Invalid query.' });
    }
    const { query = '', limit } = parsed.data;

    const result = await organizationRepository.search(
      query,
      { personal: false },
      { page: 1, limit },
      { field: 'name', direction: 'asc' }
    );

    res.setHeader('Cache-Control', 'private, no-store');
    return res.json({
      data: result.data.map(org => ({ id: String(org.id), name: org.name })),
      hasMore: result.hasMore,
    });
  })
);

export const config = { api: { externalResolver: true } };

export default handler;
