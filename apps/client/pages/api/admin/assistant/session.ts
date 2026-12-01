/**
 * GET /api/admin/assistant/session - the caller's current admin assistant conversation: their most
 * recently created live admin-assistant session, or `{ sessionId: null }` when there is none (never
 * used, started fresh, or removed by the temporary-session cleanup). Server-side so the panel shows
 * the same conversation on every admin page and device. "New conversation" creates a session
 * through POST /api/sessions/create, which then becomes the current one.
 *
 * JWT only and admin only: the same gate the admin assistant's tools and session create use.
 */
import { sessionRepository } from '@bike4mind/database';
import { ADMIN_ASSISTANT_SURFACE, ForbiddenError, isAdminAssistantGateOpen } from '@bike4mind/common';
import { baseApi } from '@server/middlewares/baseApi';

const handler = baseApi({ auth: 'jwtOnly' }).get(async (req, res) => {
  const user = req.user!;
  if (!isAdminAssistantGateOpen({ surface: ADMIN_ASSISTANT_SURFACE, userId: user.id }, user)) {
    throw new ForbiddenError('The admin assistant is available to admins only');
  }
  const session = await sessionRepository.findLatestTemporaryByUserAndSurface(user.id, ADMIN_ASSISTANT_SURFACE);
  res.setHeader('Cache-Control', 'private, no-store');
  return res.json({ sessionId: session?.id ?? null });
});

export default handler;
