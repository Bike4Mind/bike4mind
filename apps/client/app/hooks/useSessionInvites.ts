import { useMemo } from 'react';
import type { IInviteDocumentWithDetails, Permission } from '@bike4mind/common';
import { pendingSessionInvites } from '@client/app/components/inbox/arrivedInvites';
import { useUser } from '@client/app/contexts/UserContext';
import { useGetUserInvites } from '@client/app/hooks/data/invites';
import { initialsOf, useCollaborator, type Collaborator } from '@client/app/hooks/useCollaborator';

/** The invites to shared notebooks still waiting for this person's answer; `loaded` once read. */
export function usePendingSessionInvites(): { invites: IInviteDocumentWithDetails[]; loaded: boolean } {
  const viewer = useUser(s => s.currentUser);
  const { data, isSuccess } = useGetUserInvites(viewer?.id ?? '');
  const invites = useMemo(() => pendingSessionInvites(data, viewer?.email), [data, viewer?.email]);
  return { invites, loaded: isSuccess };
}

/**
 * Who sent an invite and what it grants, as the invitee can be told. Someone not yet in the
 * notebook may not be able to look its owner up, so the name falls back to the one on the invite;
 * the list an invitee reads may leave the permissions out, and they are empty then.
 */
export function useInviteSender(invite: IInviteDocumentWithDetails): {
  sender: Collaborator;
  permissions: readonly Permission[];
} {
  const known = useCollaborator(invite.inviterId ?? '');
  const name = known.name ?? invite.username ?? undefined;
  return {
    sender: known.name ? known : { ...known, name, shortName: name ?? known.shortName, initials: initialsOf(name) },
    permissions: 'permissions' in invite ? invite.permissions : [],
  };
}
