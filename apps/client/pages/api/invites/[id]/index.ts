// Get or cancel a particular invite
// GET/DELETE /api/invites/[id]

import {
  inviteRepository,
  fabFileRepository,
  sessionRepository,
  projectRepository,
  organizationRepository,
  Group,
  spaceRepository,
  spaceAuditRepository,
  withTransaction,
} from '@bike4mind/database';
import {
  canViewInvite,
  getInviteDetails,
  filterInviteRecipientsToSelf,
  toSharerInviteViews,
  isDisabledSpaceInviteKey,
  getSpaceInvitePreview,
  inviterNameOf,
} from '@server/managers/inviteManager';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { baseApi } from '@server/middlewares/baseApi';
import { sharingService } from '@bike4mind/services';
import { InviteType, NotFoundError, isLinkOnlyInvite } from '@bike4mind/common';
import { recordOrganizationAuditEventSafe } from '@bike4mind/server-utils/utils/organizationAudit';

const handler = baseApi()
  /**
   * Get a particular invite
   */
  .get(
    asyncHandler<{}, unknown, unknown, { id?: string }>(async (req, res) => {
      // Response depends on who asks, so a shared CDN cache must never store it.
      res.setHeader('Cache-Control', 'private, no-store');

      const id = req.query.id;

      if (!id) {
        return res.status(400).json({ message: 'Invite Share request' });
      }

      // The share-link landing page reaches this with the invite's bearer TOKEN; a legacy link
      // still carries an `_id`. resolveRedeemableInvite admits the token always and the id only
      // while the invite has no token of its own, so a tokenized invite cannot be opened by
      // guessing ObjectIds around a real one.
      const invite = await sharingService.resolveRedeemableInvite(id, { db: { invites: inviteRepository } });
      // Strangers and bad ids get the same 404 so ids cannot be probed; an expired invite returns
      // 410 only to callers who could otherwise view it (see canViewInvite).
      if (!invite) {
        return res.status(404).json({ message: 'Invite Not Found' });
      }
      const access = await canViewInvite(req.user, invite);
      if (access === 'expired') {
        return res.status(410).json({ message: 'Invite has expired' });
      }
      if (access === 'revoked') {
        return res.status(410).json({ message: 'Invite has been revoked', revoked: true });
      }
      if (access === 'exhausted') {
        return res.status(410).json({ message: 'Invite has no remaining uses', exhausted: true });
      }
      if (access !== 'allowed') {
        return res.status(404).json({ message: 'Invite Not Found' });
      }

      // Invitee-facing view: strip other recipients' emails, keep the caller's own.
      const details = await getInviteDetails(invite, true);
      const view = filterInviteRecipientsToSelf(details, req.user.email);
      view.inviterName = await inviterNameOf(invite);
      if (invite.type === InviteType.Space) {
        // A redeemable link, a still-pending named invite, or a current member may see the Space;
        // someone who accepted and was later removed may not.
        const email = req.user.email?.toLowerCase();
        const stillPending = !!email && (invite.recipients?.pending ?? []).some(r => r.toLowerCase() === email);
        const preview = await getSpaceInvitePreview(invite.documentId, req.user.id);
        view.spacePreview =
          preview && (isLinkOnlyInvite(invite) || stillPending || preview.viewerIsMember) ? preview : null;
      }
      return res.json(view);
    })
  )
  /**
   * Delete (cancel) a particular invite by its invite id. Share-scoped auth lives
   * in the service, which loads the invite, resolves its document, and checks the
   * caller's share access before cancelling.
   */
  .delete(
    asyncHandler<{}, unknown, unknown, { id?: string }>(async (req, res) => {
      const id = req.query.id;

      if (!id) {
        return res.status(400).json({ message: 'Invalid delete invite request' });
      }

      if (await isDisabledSpaceInviteKey(id)) throw new NotFoundError('Invite not found');

      const updatedInvite = await withTransaction(async () => {
        // Judged before the cancel: closeInvite empties `pending`, which would make a pre-flag named
        // invite read as link-only.
        const before = await inviteRepository.findById(id);
        const wasLinkOnly = !!before && isLinkOnlyInvite(before);
        let cancelled = await sharingService.cancelInviteById(
          req.user,
          { id },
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
        // closeInvite alone leaves revokedAt unset; canViewInvite needs it to tell a share link's
        // holder it was revoked. Same rule as cancelInvite, refuseWholeInvite and the v1 sessions revoke,
        // and as the Space/Organization invite-links revokes, which stamp every link they close.
        if (cancelled && wasLinkOnly) {
          cancelled = (await inviteRepository.markRevoked(cancelled.id)) ?? cancelled;
        }
        if (cancelled?.type === InviteType.Space) {
          await spaceAuditRepository.record({
            spaceId: cancelled.documentId,
            actorUserId: req.user.id,
            action: isLinkOnlyInvite(cancelled) ? 'invite_link.revoked' : 'member.invite_cancelled',
            targetLinkId: cancelled.id,
          });
        }
        return cancelled;
      });

      const [view] = await toSharerInviteViews([updatedInvite], req.user);
      if (updatedInvite?.type === InviteType.Organization) {
        await recordOrganizationAuditEventSafe({
          organizationId: updatedInvite.documentId,
          actorUserId: req.user.id,
          action: 'invite.revoked',
          targetId: updatedInvite.id,
        });
      }
      return res.json(view);
    })
  );

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
