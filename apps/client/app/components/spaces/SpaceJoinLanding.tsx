import { useAcceptDocument, useRefuseDocument } from '@client/app/hooks/data/invites';
import {
  acceptOutcomeScreen,
  describeAcceptFailure,
  type ShareAcceptScreen,
} from '@client/app/utils/shareAcceptErrors';
import { IInviteDocumentWithDetails } from '@bike4mind/common';
import { Box, Button, Modal, ModalClose, Sheet, Typography } from '@mui/joy';
import { useNavigate } from '@tanstack/react-router';
import React from 'react';
import { toast } from 'sonner';

interface SpaceJoinLandingProps {
  inviteId: string;
  invite: IInviteDocumentWithDetails;
  onClose: () => void;
}

const TITLE_ID = 'space-join-title';

const memberCountLabel = (count: number) => `${count} ${count === 1 ? 'member' : 'members'}`;

const SpaceJoinLanding = ({ inviteId, invite, onClose }: SpaceJoinLandingProps) => {
  const navigate = useNavigate();
  const [loading, setLoading] = React.useState(false);
  const [problem, setProblem] = React.useState<ShareAcceptScreen | null>(null);
  const preview = invite.spacePreview;
  const spaceId = invite.documentId;

  const accept = useAcceptDocument({
    onSettled: () => setLoading(false),
    isPublic: true,
    toastsError: () => false,
    toastsSuccess: false,
  });

  const refuse = useRefuseDocument({ onSettled: () => setLoading(false), isPublic: true });

  const decline = async () => {
    setLoading(true);
    try {
      await refuse.mutateAsync(inviteId);
      onClose();
    } catch {
      // the hook already toasted the failure
    }
  };

  const openSpace = () => navigate({ to: '/spaces/$id', params: { id: spaceId } });

  const join = async () => {
    setLoading(true);
    try {
      const result = await accept.mutateAsync(inviteId);
      const screen = acceptOutcomeScreen(result, invite.type);
      if (screen) {
        setProblem(screen);
        return;
      }
      toast.success(`Joined ${preview?.name ?? invite.name}`);
      await openSpace();
    } catch (error) {
      setProblem(
        describeAcceptFailure(error) ?? {
          kind: 'unavailable',
          title: "Couldn't join this space",
          body: 'Something went wrong. Please try again.',
        }
      );
    } finally {
      setLoading(false);
    }
  };

  const alreadyMember = problem
    ? problem.kind === 'member' || problem.kind === 'already-member'
    : !!preview?.viewerIsMember;
  const unavailable = !preview && !problem;
  // Once the join is refused the invite itself is the problem, so the Space details no longer apply.
  const showDetails = !!preview && (!problem || alreadyMember);

  const heading =
    problem && !alreadyMember ? problem.title : unavailable ? 'This space is not available' : preview?.name;

  return (
    <Modal open sx={{ display: 'flex', justifyContent: 'center', alignItems: 'center' }} onClose={onClose}>
      <Sheet
        role="dialog"
        aria-modal="true"
        aria-labelledby={TITLE_ID}
        data-testid="space-join-dialog"
        sx={{ width: 'min(420px, 92vw)', padding: '20px', borderRadius: 'md' }}
      >
        <ModalClose variant="plain" sx={{ m: 1 }} aria-label="Close" />
        <Box display="flex" flexDirection="column" gap={1.5}>
          {showDetails && !alreadyMember && (
            <Typography level="body-sm">You have been invited to join a space</Typography>
          )}
          <Typography id={TITLE_ID} level="h3" data-testid="space-join-title" sx={{ wordBreak: 'break-word', pr: 4 }}>
            {heading}
          </Typography>

          {problem && !alreadyMember && (
            <Typography level="body-md" data-testid="space-join-error">
              {problem.body}
            </Typography>
          )}
          {unavailable && (
            <Typography level="body-md" data-testid="space-join-unavailable">
              It may have been deleted, or the person who shared this link can no longer invite people to it.
            </Typography>
          )}
          {alreadyMember && (
            <Typography level="body-md" data-testid="space-join-already-member">
              You already belong to this space.
            </Typography>
          )}

          {showDetails && (
            <>
              <Typography level="body-sm" data-testid="space-join-meta">
                {preview.ownerName ? `Owned by ${preview.ownerName} · ` : ''}
                {memberCountLabel(preview.memberCount)}
              </Typography>
              {preview.description && (
                <Typography level="body-md" data-testid="space-join-description">
                  {preview.description}
                </Typography>
              )}
            </>
          )}

          <Box display="flex" gap={1} justifyContent="flex-end" sx={{ mt: 1 }}>
            {alreadyMember ? (
              <Button data-testid="space-join-open-btn" onClick={openSpace}>
                Open Space
              </Button>
            ) : problem || unavailable ? (
              <Button data-testid="space-join-home-btn" onClick={onClose}>
                Go home
              </Button>
            ) : (
              <>
                {invite.isLinkOnly !== true && (
                  <Button
                    data-testid="space-join-refuse-btn"
                    variant="outlined"
                    color="danger"
                    disabled={loading}
                    onClick={decline}
                  >
                    Refuse
                  </Button>
                )}
                <Button
                  data-testid="space-join-cancel-btn"
                  variant="plain"
                  color="neutral"
                  disabled={loading}
                  onClick={onClose}
                >
                  Cancel
                </Button>
                <Button data-testid="space-join-btn" loading={loading} onClick={join}>
                  Join Space
                </Button>
              </>
            )}
          </Box>
        </Box>
      </Sheet>
    </Modal>
  );
};

export default SpaceJoinLanding;
