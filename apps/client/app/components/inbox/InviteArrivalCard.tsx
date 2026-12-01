import { FC, useEffect, useMemo, useRef, useState } from 'react';
import { Box, Button, Typography } from '@mui/joy';
import { Permission, type IInviteDocumentWithDetails } from '@bike4mind/common';
import CollaboratorAvatar from '@client/app/components/Session/CollaboratorAvatar';
import { useJoinSessionInvite } from '@client/app/hooks/useJoinSessionInvite';
import { useInviteSender, usePendingSessionInvites } from '@client/app/hooks/useSessionInvites';
import { arrivedSessionInvites } from './arrivedInvites';

/**
 * Shows an invite to a shared notebook the moment it arrives, over whatever page is open, with a
 * way straight in. Invites the page loaded with are left to the inbox and the lists that show them.
 */
const InviteArrivalCard: FC = () => {
  const { invites, loaded } = usePendingSessionInvites();
  const known = useRef<Set<string> | null>(null);
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(new Set());

  // The first list this page reads is what was already waiting; only later arrivals get a card.
  useEffect(() => {
    if (loaded && !known.current) known.current = new Set(invites.map(invite => invite.id));
  }, [loaded, invites]);

  const arrived = useMemo(
    () => (known.current ? arrivedSessionInvites(invites, known.current, dismissed) : []),
    [invites, dismissed]
  );
  const invite = arrived[0];
  if (!invite) return null;
  return <Card key={invite.id} invite={invite} onLater={() => setDismissed(prev => new Set(prev).add(invite.id))} />;
};

const Card: FC<{ invite: IInviteDocumentWithDetails; onLater: () => void }> = ({ invite, onLater }) => {
  const { sender, permissions } = useInviteSender(invite);
  const { join, isPending } = useJoinSessionInvite();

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
        <CollaboratorAvatar person={sender} size={34} />
        <Box sx={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
          <Typography level="body-sm" data-testid="invite-arrival-from">
            <Typography component="span" sx={{ fontWeight: 600, color: 'text.primary' }}>
              {sender.name ?? 'Someone'}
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
