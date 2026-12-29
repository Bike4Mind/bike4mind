/**
 * GET  /api/v1/projects/{id}/invites - the public, cursor-paginated twin of GET /api/projects/[id]/invites.
 * POST /api/v1/projects/{id}/invites - the public twin of POST /api/projects/[id]/invites.
 *
 * Both render invites through toSharerInviteViews, so withheld recipient addresses and the token stay
 * off the wire; the token reaches the caller only as the create response's `link`.
 */
import {
  createProjectInviteContract,
  InviteType,
  listProjectInvitesContract,
  NotFoundError,
  Permission,
} from '@bike4mind/common';
import { inviteRepository, projectRepository } from '@bike4mind/database';
import { assertOutboundActionAllowed } from '@server/auth/assertOutboundActionAllowed';
import { toSharerInviteViews } from '@server/managers/inviteManager';
import { recordRequestFeatureUsed } from '@bike4mind/server-utils/analytics/featureUsed';
import { nextRouteForContract } from '@server/middlewares/defineNextRoute';
import { dispatchByMethod } from '@server/middlewares/dispatchByMethod';
import { perUserRateLimit } from '@server/middlewares/perUserRateLimit';
import { createProjectInvite } from '@server/projects/projectSharingMutations';
import { enforceExposureCeiling, inviteAudience, requestExposureCeiling } from '@server/sharing/exposureCeiling';
import { toPublicProjectInvite } from '@server/projects/toPublicProjectInvite';
import { decodeCursor, encodeCursor } from '@server/utils/cursorPagination';
import { isValidObjectId } from '@bike4mind/server-utils/utils/objectId';
import { UnprocessableEntityError } from '@bike4mind/server-utils/utils/errors';

const CURSOR_SCOPE = 'v1.projects.invites';

const listRoute = nextRouteForContract(listProjectInvitesContract, {
  rateLimit: perUserRateLimit('GET /api/v1/projects/[id]/invites'),
}).get(async (req, res) => {
  const { id } = req.validatedParams;
  const { limit, cursor, status } = req.validatedQuery;
  if (!isValidObjectId(id)) throw new NotFoundError('Project not found');

  // Share-level, like the SPA list: it names pending invitees, so a plain member must not reach it.
  const project = await projectRepository.shareable.findShareAccessById(req.user, id);
  if (!project) throw new NotFoundError('Project not found');

  const afterId = cursor === undefined ? undefined : decodeCursor(cursor, CURSOR_SCOPE);
  if (afterId !== undefined && !/^[0-9a-f]{24}$/.test(afterId)) {
    throw new UnprocessableEntityError('Invalid cursor');
  }
  const invites = await inviteRepository.findPageByDocumentId(project.id, {
    type: InviteType.Project,
    status,
    afterId,
    limit: limit + 1,
  });
  const page = invites.slice(0, limit);
  const views = await toSharerInviteViews(page, req.user);
  const nextCursor = invites.length > limit ? encodeCursor(CURSOR_SCOPE, String(page[page.length - 1].id)) : null;

  return res.json({ data: views.map(toPublicProjectInvite), next_cursor: nextCursor });
});

const createRoute = nextRouteForContract(createProjectInviteContract, {
  rateLimit: perUserRateLimit('POST /api/v1/projects/[id]/invites'),
}).post(async (req, res) => {
  await assertOutboundActionAllowed(req.user, req);
  await enforceExposureCeiling(
    requestExposureCeiling(req),
    'Inviting people to this project',
    inviteAudience(req.validated.recipients)
  );
  const { permissions, recipients, description, expires_at: expiresAt } = req.validated;
  if (expiresAt !== undefined && new Date(expiresAt) <= new Date()) {
    throw new UnprocessableEntityError('expires_at must be in the future');
  }

  const { view, link } = await createProjectInvite(
    { user: req.user, ability: req.ability, logger: req.logger },
    req.validatedParams.id,
    {
      permissions: permissions as Permission[],
      recipients,
      description,
      expiresAt: expiresAt === undefined ? undefined : new Date(expiresAt),
    }
  );

  await recordRequestFeatureUsed(req, 'project_shared');
  return res.json({ ...toPublicProjectInvite(view), link });
});

export const config = {
  api: { externalResolver: true },
};

export default dispatchByMethod({ GET: listRoute, POST: createRoute });
