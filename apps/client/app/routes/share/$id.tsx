import { useAcceptDocument, useRefuseDocument, useRespondToInvites } from '@client/app/hooks/data/invites';
import { fetchInvite } from '@client/app/utils/invitesAPICalls';
import {
  describeAcceptFailure,
  acceptOutcomeScreen,
  USED_UP_SCREEN,
  type ShareAcceptScreen,
} from '@client/app/utils/shareAcceptErrors';
import LinkRoundedIcon from '@mui/icons-material/LinkRounded';
import { Avatar, Box, Button, LinearProgress, Modal, Sheet, Typography } from '@mui/joy';
import { useNavigate, useParams } from '@tanstack/react-router';
import React from 'react';
import { toast } from 'sonner';
import SpaceJoinLanding from '@client/app/components/spaces/SpaceJoinLanding';
import { useUser } from '@client/app/contexts/UserContext';
import { useQuery } from '@tanstack/react-query';
import { useOpenSessionHome } from '@client/app/hooks/useJoinSessionInvite';
import { initialsOf } from '@client/app/hooks/useCollaborator';
import { markSessionJoined } from '@client/app/utils/joinedSession';

// What the invite is for, as it reads after "invited you to", and the verb on the accept button.
const INVITE_COPY: Record<string, { noun: string; accept: string }> = {
  FabFile: { noun: 'a file', accept: 'Accept' },
  Group: { noun: 'a group', accept: 'Join group' },
  Organization: { noun: 'an organization', accept: 'Join organization' },
  Session: { noun: 'a session', accept: 'Join session' },
  Tool: { noun: 'a tool', accept: 'Accept' },
  Project: { noun: 'a project', accept: 'Join project' },
  Space: { noun: 'a space', accept: 'Join space' },
};
const DEFAULT_INVITE_COPY = { noun: 'a document', accept: 'Accept' };

const CARD_SX = {
  boxSizing: 'border-box',
  width: '420px',
  maxWidth: 'calc(100vw - 32px)',
  p: '28px 28px 24px',
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  textAlign: 'center',
  border: '1px solid',
  borderColor: 'divider',
  borderRadius: '16px',
  backgroundColor: 'background.surface',
  boxShadow: '0 20px 50px rgba(0, 0, 0, 0.2)',
  outline: 'none',
} as const;

const TITLE_SX = {
  fontSize: '21px',
  lineHeight: '27px',
  fontWeight: 600,
  letterSpacing: '-0.01em',
  color: 'text.primary',
  textWrap: 'balance',
  overflowWrap: 'anywhere',
} as const;

const ACTIONS_SX = { display: 'flex', justifyContent: 'center', gap: '10px', mt: '24px', width: '100%' } as const;
const ACTION_SX = { minHeight: '42px', px: '18px', borderRadius: '10px', fontSize: '14.5px', fontWeight: 600 } as const;

const StatusModal = ({
  testId,
  title,
  body,
  actionTestId,
  actionLabel,
  onAction,
  onClose,
}: {
  testId: string;
  title: string;
  body: string;
  actionTestId: string;
  actionLabel: string;
  onAction: () => void;
  onClose: () => void;
}) => (
  <Modal open sx={{ display: 'flex', justifyContent: 'center', alignItems: 'center' }} onClose={onClose}>
    <Sheet role="dialog" aria-modal="true" aria-labelledby={`${testId}-title`} data-testid={testId} sx={CARD_SX}>
      <Typography id={`${testId}-title`} sx={TITLE_SX}>
        {title}
      </Typography>
      <Typography level="body-sm" sx={{ mt: '10px', textWrap: 'pretty' }}>
        {body}
      </Typography>
      <Box sx={ACTIONS_SX}>
        <Button data-testid={actionTestId} variant="outlined" color="neutral" onClick={onAction} sx={ACTION_SX}>
          {actionLabel}
        </Button>
      </Box>
    </Sheet>
  </Modal>
);

const SharePage = () => {
  const [loading, setLoading] = React.useState<boolean>(false);
  const [acceptScreen, setAcceptScreen] = React.useState<
    (ShareAcceptScreen & { documentId?: string; inviteType?: string }) | null
  >(null);
  const navigate = useNavigate();
  const { id } = useParams({ strict: false });
  const { currentUser } = useUser();
  const goHome = () => navigate({ to: '/' });
  const openSession = useOpenSessionHome();

  // Parse multiple IDs from URL (comma-separated)
  const inviteIds = React.useMemo(() => {
    if (!id) return [];
    const ids = (id as string)
      .split(',')
      .map(i => i.trim())
      .filter(Boolean);
    return [...new Set(ids)];
  }, [id]);

  // Fetch multiple invites
  const query = useQuery({
    queryKey: ['invites', 'multiple', [...inviteIds].sort()],
    queryFn: async () => {
      const results = await Promise.allSettled(inviteIds.map(inviteId => fetchInvite(inviteId)));
      const isPastExpiry = (inv: { expiresAt?: Date | string | null }) =>
        !!inv.expiresAt && new Date(inv.expiresAt).getTime() <= Date.now();
      const items = results.flatMap((r, i) =>
        r.status === 'fulfilled' &&
        r.value &&
        r.value !== 'expired' &&
        r.value !== 'revoked' &&
        r.value !== 'used' &&
        !isPastExpiry(r.value)
          ? [{ id: inviteIds[i], invite: r.value }]
          : []
      );
      const expired = results.some(
        r =>
          r.status === 'fulfilled' &&
          r.value &&
          r.value !== 'revoked' &&
          r.value !== 'used' &&
          (r.value === 'expired' || isPastExpiry(r.value))
      );
      const revoked = results.some(r => r.status === 'fulfilled' && r.value === 'revoked');
      const used = results.some(r => r.status === 'fulfilled' && r.value === 'used');
      const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
      if (!items.length && !expired && !revoked && !used && failed) {
        console.error('Failed to load invite', failed.reason);
        throw failed.reason;
      }
      return { items, expired, revoked, used };
    },
    enabled: inviteIds.length > 0,
  });

  const invites = query.data?.items ?? [];
  const isMultiple = invites.length > 1;
  const isSpaceInvite = invites.length > 0 && invites.every(item => item.invite?.type === 'Space');

  const isOrgShareLink = (item: (typeof invites)[number]) =>
    (item.invite?.type === 'Organization' || item.invite?.type === 'Space') && item.invite?.isLinkOnly === true;
  // An org or Space share link's username is its minter, who following it is usually already a member;
  // the accept route reports that, so it is not treated as "your own invite".
  const isOwnInvite = (item: (typeof invites)[number]) =>
    !isOrgShareLink(item) && item.invite?.username === currentUser?.username;
  // Only a link that is all your own gets the own-link card; mixed with someone else's invites,
  // the others stay answerable and yours are left out of the answer.
  const hasOwnInvite = invites.length > 0 && invites.every(isOwnInvite);
  const skipsOwnInvites = !hasOwnInvite && invites.some(isOwnInvite);
  // An Organization or Space share link names nobody, so there is no pending entry for Refuse to clear.
  const allShareLinks = invites.every(isOrgShareLink);

  // No navigate on success: handleBulkAction decides between going home and the already-member screen.
  const acceptInvite = useAcceptDocument({
    onSettled: () => setLoading(false),
    isPublic: true,
    toastsError: error => !describeAcceptFailure(error),
  });

  const refuseInvite = useRefuseDocument({
    onSuccess: () => {
      navigate({ to: '/' });
    },
    onSettled: () => setLoading(false),
    isPublic: true,
  });

  const respondToInvites = useRespondToInvites();

  const handleBulkAction = async (action: 'accept' | 'refuse') => {
    setLoading(true);

    const validInvites = invites.filter(item => !isOwnInvite(item));

    try {
      // A single accept's mapped failure or already-member outcome gets a screen (and no toast); anything
      // else is toasted by the hooks and the page goes home.
      const respond = async () => {
        if (validInvites.length > 1) {
          return respondToInvites.mutateAsync({ action, ids: validInvites.map(item => item.id) });
        }
        if (validInvites.length === 1) {
          const { id } = validInvites[0];
          return action === 'accept' ? acceptInvite.mutateAsync(id) : refuseInvite.mutateAsync(id);
        }
      };
      const [outcome] = await Promise.allSettled([respond()]);
      const single = action === 'accept' && validInvites.length === 1;
      const screen = !single
        ? null
        : outcome.status === 'rejected'
          ? describeAcceptFailure(outcome.reason)
          : acceptOutcomeScreen(outcome.value, validInvites[0].invite?.type);
      if (screen) {
        setAcceptScreen({
          ...screen,
          documentId: validInvites[0].invite?.documentId,
          inviteType: validInvites[0].invite?.type,
        });
        return;
      }
      const joined = single && outcome.status === 'fulfilled' ? validInvites[0].invite : undefined;
      if (joined?.type === 'Session' && joined.documentId) {
        markSessionJoined(joined.documentId);
        await openSession(joined.documentId);
        return;
      }
      goHome();
    } finally {
      setLoading(false);
    }
  };

  if (query.isLoading) return null;
  if (acceptScreen) {
    const { kind, title, body, documentId, inviteType } = acceptScreen;
    const isSpace = inviteType === 'Space';
    const openDocument = (kind === 'member' || kind === 'already-member') && documentId;
    return (
      <StatusModal
        testId={`share-accept-${kind}-modal`}
        title={title}
        body={body}
        actionTestId={`share-accept-${kind}-btn`}
        actionLabel={openDocument ? (isSpace ? 'Open space' : 'Open organization') : 'Go home'}
        onAction={
          openDocument
            ? () =>
                isSpace
                  ? navigate({ to: '/spaces/$id', params: { id: documentId } })
                  : navigate({ to: '/organizations/$id', params: { id: documentId } })
            : goHome
        }
        onClose={goHome}
      />
    );
  }
  if (query.isError) {
    return (
      <StatusModal
        testId="share-error-modal"
        title="Couldn't load this invite"
        body="Something went wrong. Please try again."
        actionTestId="share-error-retry-btn"
        actionLabel="Retry"
        onAction={() => query.refetch()}
        onClose={goHome}
      />
    );
  }
  if (invites.length === 0 && query.data?.used && !query.data.expired && !query.data.revoked) {
    return (
      <StatusModal
        testId="share-accept-used-modal"
        title={USED_UP_SCREEN.title}
        body={USED_UP_SCREEN.body}
        actionTestId="share-accept-used-btn"
        actionLabel="Go home"
        onAction={goHome}
        onClose={goHome}
      />
    );
  }
  if (invites.length === 0) {
    const expired = query.data?.expired;
    const revoked = !expired && query.data?.revoked;
    const kind = expired ? 'expired' : revoked ? 'revoked' : 'unavailable';
    return (
      <StatusModal
        testId={`share-${kind}-modal`}
        title={
          expired
            ? 'This invite has expired'
            : revoked
              ? 'This invite was revoked'
              : 'This invite is no longer available'
        }
        body={
          expired || revoked
            ? 'Ask the person who shared it to send you a new one.'
            : 'It may have expired, been revoked, or already been used.'
        }
        actionTestId={`share-${kind}-home-btn`}
        actionLabel="Go home"
        onAction={goHome}
        onClose={goHome}
      />
    );
  }
  // Your own Space link keeps the card below, which offers it for copying.
  if (isSpaceInvite && invites.length === 1 && !hasOwnInvite && !query.isFetching) {
    return <SpaceJoinLanding inviteId={invites[0].id} invite={invites[0].invite} onClose={goHome} />;
  }
  const first = (invites.find(item => !isOwnInvite(item)) ?? invites[0])?.invite;
  const copy = (!isMultiple && INVITE_COPY[first?.type ?? '']) || DEFAULT_INVITE_COPY;
  const inviter = first?.inviterName || first?.username || 'Someone';
  const me = currentUser?.name || currentUser?.username;
  const note = invites.find(item => item.invite?.description)?.invite?.description;

  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(window.location.href);
      toast.success('Link copied');
    } catch {
      toast.error('Could not copy the link');
    }
  };

  return (
    <Modal open sx={{ display: 'flex', justifyContent: 'center', alignItems: 'center' }} onClose={goHome}>
      <Sheet data-testid="share-invite-card" sx={CARD_SX}>
        {query.isFetching ? (
          <LinearProgress sx={{ width: '100%' }} />
        ) : (
          <>
            <Box sx={{ display: 'flex', alignItems: 'center' }}>
              {!hasOwnInvite && (
                <Avatar variant="outlined" color="neutral" sx={{ '--Avatar-size': '44px', fontWeight: 600 }}>
                  {initialsOf(inviter)}
                </Avatar>
              )}
              <Avatar
                variant="solid"
                color="primary"
                src={currentUser?.photoUrl ?? undefined}
                sx={{
                  '--Avatar-size': '44px',
                  fontWeight: 600,
                  ...(!hasOwnInvite && {
                    ml: '-8px',
                    boxSizing: 'content-box',
                    border: '3px solid',
                    borderColor: 'background.surface',
                  }),
                }}
              >
                {initialsOf(me)}
              </Avatar>
            </Box>

            <Typography level="body-sm" sx={{ mt: '16px', fontSize: '14px', lineHeight: '20px' }}>
              {hasOwnInvite ? (
                isMultiple ? (
                  'These are your own share links for'
                ) : (
                  'This is your own share link for'
                )
              ) : (
                <>
                  <Typography component="span" sx={{ fontWeight: 600, color: 'text.primary' }}>
                    {inviter}
                  </Typography>{' '}
                  {isSpaceInvite
                    ? 'invited you to join a space'
                    : isMultiple
                      ? `invited you to ${invites.length} documents`
                      : `invited you to ${copy.noun}`}
                </>
              )}
            </Typography>

            <Box sx={{ mt: '4px', display: 'flex', flexDirection: 'column', gap: '2px', maxWidth: '100%' }}>
              {invites.map(({ id: inviteId, invite }) =>
                invite ? (
                  <Typography
                    key={inviteId}
                    sx={isMultiple ? { ...TITLE_SX, fontSize: '17px', lineHeight: '24px' } : TITLE_SX}
                  >
                    {invite.name}
                  </Typography>
                ) : null
              )}
            </Box>

            {(hasOwnInvite || note) && (
              <Typography level="body-sm" sx={{ mt: '10px', textWrap: 'pretty', overflowWrap: 'anywhere' }}>
                {hasOwnInvite ? 'Send it to someone else. You cannot accept an invite you created.' : note}
              </Typography>
            )}
            {skipsOwnInvites && (
              <Typography level="body-sm" data-testid="share-own-skipped-note" sx={{ mt: '10px' }}>
                Invites you created yourself are left out.
              </Typography>
            )}

            <Box sx={ACTIONS_SX}>
              {hasOwnInvite ? (
                <>
                  <Button
                    variant="outlined"
                    color="neutral"
                    startDecorator={<LinkRoundedIcon />}
                    onClick={copyLink}
                    data-testid="share-copy-link-btn"
                    sx={ACTION_SX}
                  >
                    Copy link
                  </Button>
                  <Button color="primary" onClick={goHome} data-testid="share-own-home-btn" sx={ACTION_SX}>
                    Go home
                  </Button>
                </>
              ) : (
                <>
                  {!allShareLinks && (
                    <Button
                      variant="outlined"
                      color="neutral"
                      disabled={loading}
                      onClick={() => handleBulkAction('refuse')}
                      data-testid="share-decline-btn"
                      sx={ACTION_SX}
                    >
                      Decline
                    </Button>
                  )}
                  <Button
                    color="primary"
                    loading={loading}
                    onClick={() => handleBulkAction('accept')}
                    data-testid="share-accept-btn"
                    sx={ACTION_SX}
                  >
                    {copy.accept}
                  </Button>
                </>
              )}
            </Box>

            {!hasOwnInvite && (currentUser?.email || currentUser?.username) && (
              <Typography level="body-xs" sx={{ mt: '14px', fontSize: '12.5px', lineHeight: '18px' }}>
                Joining as{' '}
                <Typography component="span" sx={{ fontWeight: 500, color: 'text.secondary' }}>
                  {currentUser.email || currentUser.username}
                </Typography>
              </Typography>
            )}
          </>
        )}
      </Sheet>
    </Modal>
  );
};

export default SharePage;
