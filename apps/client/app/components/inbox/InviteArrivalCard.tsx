import { FC, useEffect, useMemo, useRef, useState } from 'react';
import { Avatar, Box, Button, Typography } from '@mui/joy';
import { Permission, type IInviteDocumentWithDetails } from '@bike4mind/common';
import { useUser } from '@client/app/contexts/UserContext';
import { useGetUserInvites } from '@client/app/hooks/data/invites';
import { initialsOf, useCollaborator } from '@client/app/hooks/useCollaborator';
import { useJoinSessionInvite } from '@client/app/hooks/useJoinSessionInvite';
import { arrivedSessionInvites } from './arrivedInvites';

/**
 * Shows an invite to a shared notebook the moment it arrives, over whatever page is open, with a
 * way straight in. Invites the page loaded with are left to the inbox and the lists that show them.
 */
const InviteArrivalCard: FC = () => {
  const currentUser = useUser(s => s.currentUser);
  const { data: invites, isSuccess } = useGetUserInvites(currentUser?.id ?? '');
  const known = useRef<Set<string> | null>(null);
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(new Set());

  // The first list this page reads is what was already waiting; only later arrivals get a card.
  useEffect(() => {
    if (isSuccess && !known.current) known.current = new Set((invites ?? []).map(invite => invite.id));
  }, [isSuccess, invites]);

  const arrived = useMemo(
    () => (known.current ? arrivedSessionInvites(invites, currentUser?.email, known.current, dismissed) : []),
    [invites, currentUser?.email, dismissed]
  );
  const invite = arrived[0];
  if (!invite) return null;
  return <Card key={invite.id} invite={invite} onLater={() => setDismissed(prev => new Set(prev).add(invite.id))} />;
};

const Card: FC<{ invite: IInviteDocumentWithDetails; onLater: () => void }> = ({ invite, onLater }) => {
  // Someone not yet in the notebook may not be able to look its owner up; the invite names them.
  const known = useCollaborator(invite.inviterId ?? '');
  const inviterName = known.name ?? invite.username;
  const inviter = { ...known, name: inviterName, initials: initialsOf(inviterName) };
  const { join, isPending } = useJoinSessionInvite();
  // The list an invitee reads may leave the permissions out; say nothing then rather than guess.
  const permissions = 'permissions' in invite ? invite.permissions : [];

  return (
    <Box
      role="dialog"
      aria-label="Notebook invite"
      data-testid="invite-arrival-card"
      data-invite-id={invite.id}
      sx={{
        position: 'fixed',
        right: 24,
        bottom: 24,
        // Above page chrome and drawers, below the toasts that report on the answer.
        zIndex: 1250,
        width: 318,
        maxWidth: 'calc(100vw - 32px)',
        display: 'flex',
        flexDirection: 'column',
        gap: '12px',
        p: '14px',
        bgcolor: 'background.surface',
        border: '1px solid',
        borderColor: 'divider',
        borderRadius: '12px',
        boxShadow: 'lg',
      }}
    >
      <Box sx={{ display: 'flex', alignItems: 'flex-start', gap: '11px' }}>
        <Avatar
          src={inviter.photoUrl}
          sx={{
            '--Avatar-size': '34px',
            fontSize: '12px',
            fontWeight: 600,
            backgroundColor: inviter.color,
            color: 'background.body',
          }}
        >
          {inviter.initials}
        </Avatar>
        <Box sx={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
          <Typography level="body-sm" data-testid="invite-arrival-from">
            <Typography component="span" sx={{ fontWeight: 600, color: 'text.primary' }}>
              {inviter.name ?? 'Someone'}
            </Typography>{' '}
            invited you to
          </Typography>
          <Typography level="title-sm" data-testid="invite-arrival-name" sx={{ textWrap: 'pretty' }}>
            {invite.name || 'a shared notebook'}
          </Typography>
          {permissions.length > 0 && (
            <Typography level="body-xs">
              {permissions.includes(Permission.update) ? 'You can work in it' : 'You can view it'}
            </Typography>
          )}
        </Box>
      </Box>
      <Box sx={{ display: 'flex', gap: 1, pl: '45px' }}>
        <Button
          size="sm"
          color="primary"
          loading={isPending}
          onClick={() => void join(invite.id)}
          data-testid="invite-arrival-join-btn"
        >
          Join
        </Button>
        <Button
          size="sm"
          variant="outlined"
          color="neutral"
          disabled={isPending}
          onClick={onLater}
          data-testid="invite-arrival-later-btn"
        >
          Later
        </Button>
      </Box>
    </Box>
  );
};

export default InviteArrivalCard;
