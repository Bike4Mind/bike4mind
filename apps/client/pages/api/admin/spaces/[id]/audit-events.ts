import { ApiKeyScope, BadRequestError, NotFoundError } from '@bike4mind/common';
import { SPACE_AUDIT_LIST_MAX, spaceAuditRepository, spaceRepository } from '@bike4mind/database';
import { adminApi } from '@server/middlewares/adminApi';
import { assertFullAdminForSpaces } from '@server/spaces/adminSpaces';
import { z } from 'zod';

const querySchema = z.object({
  id: z.string().min(1),
  limit: z.coerce.number().int().min(1).max(SPACE_AUDIT_LIST_MAX).default(50),
  before: z.coerce.date().optional(),
});

/** Membership and role history for one Space, newest first. Page backwards with `before`. */
const handler = adminApi({
  auth: 'jwtOnly',
  requiredScopes: [ApiKeyScope.ADMIN],
  adminPermissions: { GET: 'users:moderate' },
}).get(async (req, res) => {
  assertFullAdminForSpaces(req.user);
  const parsed = querySchema.safeParse(req.query);
  if (!parsed.success) throw new BadRequestError(parsed.error.issues[0]?.message || 'Invalid query');
  const { id, limit, before } = parsed.data;

  const space = await spaceRepository.findLiveById(id);
  if (!space) throw new NotFoundError('Space not found');

  const events = await spaceAuditRepository.listBySpace(space.id, { limit, before });
  res.setHeader('Cache-Control', 'private, no-store');
  return res.json({ events });
});

export const config = { api: { externalResolver: true } };
export default handler;
