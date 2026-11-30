import { InviteType, type IInviteDocumentWithDetails } from '@bike4mind/common';
import { isInboxInvite } from './inboxInvites';

/**
 * The notebook invites that reached this person while the page was open: pending for them, not
 * among the ones the page loaded with (`known`), and not put off (`dismissed`). Newest first.
 */
export function arrivedSessionInvites(
  invites: readonly IInviteDocumentWithDetails[] | undefined,
  userEmail: string | null | undefined,
  known: ReadonlySet<string>,
  dismissed: ReadonlySet<string>
): IInviteDocumentWithDetails[] {
  return (invites ?? [])
    .filter(invite => invite.type === InviteType.Session && isInboxInvite(invite, userEmail))
    .filter(invite => !known.has(invite.id) && !dismissed.has(invite.id))
    .reverse();
}
