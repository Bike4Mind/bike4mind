import { InviteType, type IInviteDocumentWithDetails } from '@bike4mind/common';
import { isInboxInvite } from './inboxInvites';

/** The invites to shared notebooks still waiting for this person's answer. */
export function pendingSessionInvites(
  invites: readonly IInviteDocumentWithDetails[] | undefined,
  userEmail: string | null | undefined
): IInviteDocumentWithDetails[] {
  return (invites ?? []).filter(invite => invite.type === InviteType.Session && isInboxInvite(invite, userEmail));
}

/**
 * Of the pending notebook invites, the ones that reached this person while the page was open: not
 * among those the page loaded with (`known`) and not put off (`dismissed`). Newest first.
 */
export function arrivedSessionInvites(
  pending: readonly IInviteDocumentWithDetails[],
  known: ReadonlySet<string>,
  dismissed: ReadonlySet<string>
): IInviteDocumentWithDetails[] {
  return pending.filter(invite => !known.has(invite.id) && !dismissed.has(invite.id)).reverse();
}
