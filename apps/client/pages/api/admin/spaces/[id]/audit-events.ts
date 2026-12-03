import { ApiKeyScope, BadRequestError, NotFoundError } from '@bike4mind/common';
import { SPACE_AUDIT_LIST_MAX, spaceAuditRepository, spaceRepository } from '@bike4mind/database';
import { adminApi } from '@server/middlewares/adminApi';
import { assertFullAdminForSpaces } from '@server/spaces/adminSpaces';
import mongoose from 'mongoose';
import { z } from 'zod';

const querySchema = z.object({
  id: z.string().min(1),
  limit: z.coerce.number().int().min(1).max(SPACE_AUDIT_LIST_MAX).default(50),
  cursor: z.string().min(1).max(256).optional(),
});

const decodeCursor = (cursor: string): { createdAt: Date; id: string } => {
  try {
    const { t, i } = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    const createdAt = new Date(t);
    if (
      typeof t === 'number' &&
      !Number.isNaN(createdAt.getTime()) &&
      typeof i === 'string' &&
      mongoose.isValidObjectId(i)
    ) {
      return { createdAt, id: i };
    }
  } catch {
    // falls through to the 400 below
  }
  throw new BadRequestError('Invalid cursor');
};

/** Membership and role history for one Space, newest first. Pass the returned `nextCursor` as `cursor` for the next page. */
const handler = adminApi({
  auth: 'jwtOnly',
  requiredScopes: [ApiKeyScope.ADMIN],
  adminPermissions: { GET: 'users:moderate' },
}).get(async (req, res) => {
  assertFullAdminForSpaces(req.user);
  const parsed = querySchema.safeParse(req.query);
  if (!parsed.success) throw new BadRequestError(parsed.error.issues[0]?.message || 'Invalid query');
  const { id, limit, cursor } = parsed.data;
  const before = cursor ? decodeCursor(cursor) : undefined;

  const space = await spaceRepository.findLiveById(id);
  if (!space) throw new NotFoundError('Space not found');

  const events = await spaceAuditRepository.listBySpace(space.id, { limit, before });
  res.setHeader('Cache-Control', 'private, no-store');
  const last = events[events.length - 1];
  const nextCursor =
    events.length === limit && last
      ? Buffer.from(JSON.stringify({ t: last.createdAt.getTime(), i: last.id })).toString('base64url')
      : undefined;
  return res.json({ events, nextCursor });
});

export const config = { api: { externalResolver: true } };
export default handler;
