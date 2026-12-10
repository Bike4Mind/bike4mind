/**
 * DELETE /api/v1/sessions/{id}/invites/{invite_id} - the public twin of DELETE /api/invites/[id], scoped
 * to one session so an invite id from another document is a 404 rather than a cross-document cancel.
 */
import {
  InviteEvents,
  InviteType,
  isLinkOnlyInvite,
  NotFoundError,
  revokeSessionInviteContract,
} from '@bike4mind/common';
import {
  fabFileRepository,
  Group,
  inviteRepository,
  organizationRepository,
  projectRepository,
  sessionRepository,
  spaceRepository,
  withTransaction,
} from '@bike4mind/database';
import { sharingService } from '@bike4mind/services';
import { logEvent } from '@bike4mind/server-utils/utils/analyticsLog';
import { isValidObjectId } from '@bike4mind/server-utils/utils/objectId';
import { nextRouteForContract } from '@server/middlewares/defineNextRoute';
import { dispatchByMethod } from '@server/middlewares/dispatchByMethod';
import { perUserRateLimit } from '@server/middlewares/perUserRateLimit';

const revokeRoute = nextRouteForContract(revokeSessionInviteContract, {
  rateLimit: perUserRateLimit('DELETE /api/v1/sessions/[id]/invites/[invite_id]'),
}).delete(async (req, res) => {
  const { id, invite_id: inviteId } = req.validatedParams;
  if (!isValidObjectId(id) || !isValidObjectId(inviteId)) throw new NotFoundError('Invite not found');

  const session = await sessionRepository.shareable.findShareAccessById(req.user, id);
  if (!session) throw new NotFoundError('Session not found');
  const invite = await inviteRepository.findById(inviteId);
  if (!invite || invite.type !== InviteType.Session || String(invite.documentId) !== String(session.id)) {
    throw new NotFoundError('Invite not found');
  }

  await withTransaction(async () => {
    await sharingService.cancelInviteById(
      req.user,
      { id: invite.id },
      {
        db: {
          invites: inviteRepository,
          fabFiles: fabFileRepository,
          sessions: sessionRepository,
          projects: projectRepository,
          organizations: organizationRepository,
          groups: Group,
          spaces: spaceRepository,
        },
      }
    );
    // closeInvite alone leaves revokedAt unset, and canViewInvite needs it to tell a share link's holder
    // it was revoked. Judged on the pre-cancel row: closeInvite empties `pending`, which would make a
    // pre-flag named invite read as link-only. Same rule as DELETE /api/invites/[id].
    if (isLinkOnlyInvite(invite)) await inviteRepository.markRevoked(invite.id);
  });

  try {
    await logEvent(
      {
        userId: req.user.id,
        type: InviteEvents.DELETE_INVITE,
        metadata: { documentId: session.id, documentType: InviteType.Session },
      },
      { ability: req.ability }
    );
  } catch (error) {
    req.logger?.warn('[invites] revoke analytics failed', { inviteId: invite.id, error });
  }

  return res.status(204).end();
});

export const config = {
  api: { externalResolver: true },
};

export default dispatchByMethod({ DELETE: revokeRoute });
