/**
 * GET  /api/v1/sessions/{id}/invites - the public, cursor-paginated twin of GET /api/sessions/[id]/invites.
 * POST /api/v1/sessions/{id}/invites - the public twin of POST /api/sessions/[id]/invites.
 *
 * Both render invites through toSharerInviteViews, so withheld recipient addresses and the token stay
 * off the wire; the token reaches the caller only as the create response's `link`.
 */
import {
  createSessionInviteContract,
  InviteType,
  type IUserDocument,
  listSessionInvitesContract,
  NotFoundError,
  Permission,
} from '@bike4mind/common';
import { inviteRepository, sessionRepository } from '@bike4mind/database';
import { assertOutboundActionAllowed } from '@server/auth/assertOutboundActionAllowed';
import { createDocumentInvite } from '@server/managers/createDocumentInvite';
import { enforceExposureCeiling, inviteAudience, requestExposureCeiling } from '@server/sharing/exposureCeiling';
import { toSharerInviteViews } from '@server/managers/inviteManager';
import { nextRouteForContract } from '@server/middlewares/defineNextRoute';
import { dispatchByMethod } from '@server/middlewares/dispatchByMethod';
import { perUserRateLimit } from '@server/middlewares/perUserRateLimit';
import { toPublicSessionInvite } from '@server/sessions/toPublicSessionInvite';
import { decodeCursor, encodeCursor } from '@server/utils/cursorPagination';
import { isValidObjectId } from '@bike4mind/server-utils/utils/objectId';
import { UnprocessableEntityError } from '@bike4mind/server-utils/utils/errors';

const CURSOR_SCOPE = 'v1.sessions.invites';

/** Share-level, like the SPA routes: the list names pending invitees, so read access is not enough. */
async function findShareableSession(user: IUserDocument, id: string) {
  if (!isValidObjectId(id)) throw new NotFoundError('Session not found');
  const session = await sessionRepository.shareable.findShareAccessById(user, id);
  if (!session) throw new NotFoundError('Session not found');
  return session;
}

const listRoute = nextRouteForContract(listSessionInvitesContract, {
  rateLimit: perUserRateLimit('GET /api/v1/sessions/[id]/invites'),
}).get(async (req, res) => {
  const { limit, cursor, status } = req.validatedQuery;
  const session = await findShareableSession(req.user, req.validatedParams.id);

  const afterId = cursor === undefined ? undefined : decodeCursor(cursor, CURSOR_SCOPE);
  if (afterId !== undefined && !/^[0-9a-f]{24}$/.test(afterId)) {
    throw new UnprocessableEntityError('Invalid cursor');
  }
  const invites = await inviteRepository.findPageByDocumentId(session.id, {
    type: InviteType.Session,
    status,
    afterId,
    limit: limit + 1,
  });
  const page = invites.slice(0, limit);
  const views = await toSharerInviteViews(page, req.user);
  const nextCursor = invites.length > limit ? encodeCursor(CURSOR_SCOPE, String(page[page.length - 1].id)) : null;

  return res.json({ data: views.map(toPublicSessionInvite), next_cursor: nextCursor });
});

const createRoute = nextRouteForContract(createSessionInviteContract, {
  rateLimit: perUserRateLimit('POST /api/v1/sessions/[id]/invites'),
}).post(async (req, res) => {
  await assertOutboundActionAllowed(req.user, req);
  await enforceExposureCeiling(
    requestExposureCeiling(req),
    'Inviting people to this notebook',
    inviteAudience(req.validated.recipients)
  );
  const { permissions, recipients, description, expires_at: expiresAt } = req.validated;
  if (expiresAt !== undefined && new Date(expiresAt) <= new Date()) {
    throw new UnprocessableEntityError('expires_at must be in the future');
  }
  const session = await findShareableSession(req.user, req.validatedParams.id);

  const { link, ...view } = await createDocumentInvite(req, {
    type: InviteType.Session,
    id: session.id,
    body: {
      permissions: permissions as Permission[],
      recipients: recipients ?? [],
      description,
      expiresAt: expiresAt === undefined ? undefined : new Date(expiresAt),
    },
  });

  return res.json({ ...toPublicSessionInvite(view), link });
});

export const config = {
  api: { externalResolver: true },
};

export default dispatchByMethod({ GET: listRoute, POST: createRoute });
