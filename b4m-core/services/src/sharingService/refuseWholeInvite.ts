import {
  IInviteDocument,
  IInviteRepository,
  isLinkOnlyInvite,
  IUserDocument,
  NotFoundError,
  secureParameters,
  UnprocessableEntityError,
} from '@bike4mind/common';
import { z } from 'zod';
import { authorizeByInviteType, InviteTypeAuthAdapters } from './authorizeByInviteType';
import { resolveAddressedInvite } from './resolveRedeemableInvite';

const refuseWholeInviteSchema = z.object({
  id: z.string(),
});

type RefuseWholeInviteParameters = z.infer<typeof refuseWholeInviteSchema>;

interface RefuseWholeInviteAdapters {
  db: InviteTypeAuthAdapters & {
    invites: Pick<
      IInviteRepository,
      'findById' | 'findByToken' | 'refusePendingRecipient' | 'closeInvite' | 'markRevoked'
    >;
  };
}

/**
 * Refuses an invite. A named pending recipient declining affects ONLY their own slot -
 * moved from `pending` to `refused`, `remaining` decremented by one - and must never
 * touch anyone else's slot or the invite as a whole, since a multi-recipient invite is
 * shared state across every invitee. Revoking the WHOLE invite (a link invite, or a
 * caller who is not a named pending recipient) instead requires the same share
 * authority cancelInviteById.ts enforces via `authorizeByInviteType` with
 * requireManageGroups (billing owner, org admin, or platform admin for Org/Group
 * invites; share access for FabFile/Session/Project). This replaces two holes the manager's CASL
 * `acceptOrRefuse` scope left open: any holder of a link invite id could zero it for
 * everyone, and one named recipient declining could do the same to every co-recipient.
 */
export const refuseWholeInvite = async (
  user: IUserDocument,
  parameters: RefuseWholeInviteParameters,
  { db }: RefuseWholeInviteAdapters
): Promise<IInviteDocument | null> => {
  const { id } = secureParameters(parameters, refuseWholeInviteSchema);

  // Three surfaces reach this with three different keys: the share URL carries the bearer token, the
  // inbox lists invites through a projection carrying no token and can only pass the `_id`, and the
  // document's invite list revokes by `_id` as well. So the key is an ADDRESS here, not a credential,
  // and the address door is the right one - holding it grants nothing, because both arms below
  // re-derive authority from the caller: the decline arm from their own email in `recipients.pending`
  // and the revoke arm from share authority on the underlying document. Routing this through the
  // REDEEMABLE door instead would 404 the sharer revoking their own link invite from that list.
  const invite = await resolveAddressedInvite(id, { db });
  if (!invite) throw new NotFoundError('Invite not found');

  // createInvite defaults expiresAt 100 years out, so this only bites a real expiration.
  if (invite.expiresAt && invite.expiresAt < new Date()) {
    throw new UnprocessableEntityError('Invite has expired');
  }

  const pending = invite.recipients?.pending ?? [];
  // Case-insensitive for the same reason as acceptInvite's recipient gate (accept.ts).
  const email = user.email?.toLowerCase();
  const isPendingRecipient = !!email && pending.some(p => p.toLowerCase() === email);

  if (isPendingRecipient) {
    return (await db.invites.refusePendingRecipient(invite.id, user.email as string)) ?? db.invites.findById(invite.id);
  }

  await authorizeByInviteType(user, invite.type, invite.documentId, db, { requireManageGroups: true });
  // Judged before closeInvite empties `pending`. canViewInvite reads revokedAt to tell a share link's
  // holder it was revoked; same rule as cancelInvite and DELETE /api/invites/[id].
  const wasLinkOnly = isLinkOnlyInvite(invite);
  const closed = await db.invites.closeInvite(invite.id);
  return wasLinkOnly ? ((await db.invites.markRevoked(invite.id)) ?? closed) : closed;
};
