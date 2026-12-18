import React, { useState, useEffect } from 'react';
import { useUser } from '@client/app/contexts/UserContext';

import {
  DialogContent,
  Button,
  Modal,
  ModalDialog,
  Typography,
  Textarea,
  Stack,
  IconButton,
  CircularProgress,
  Box,
  Input,
  FormLabel,
  FormControl,
  Chip,
  Option,
  Select,
} from '@mui/joy';
import CloseIcon from '@mui/icons-material/Close';
import { toast } from 'sonner';
import { useSubmitUserInvitation, useSubmitReferral } from '@client/app/hooks/data/regInvites';
import { useGetReferralSummary, type InviterMilestone } from '@client/app/hooks/data/referralSummary';
import { useGetReferralLink } from '@client/app/hooks/data/referralLink';
import { useMyDelegatedAssignments } from '@client/app/hooks/data/delegatedInvites';
import { DelegatedInvitePanel } from './DelegatedInvitePanel';
import { YourInvitesList } from './YourInvitesList';
import { useCopyToClipboard } from '@client/app/hooks/useCopyToClipboard';
import type { IReferralResult } from '@client/app/utils/regInviteAPICalls';
import { getErrorMessage } from '@client/app/utils/error';
import type { DelegatedSendResult } from '@bike4mind/common';
import { create } from 'zustand';
import { Trans, useTranslation } from 'react-i18next';
import { green, blue, blackAlpha } from '@client/app/utils/themes/colors';

export enum ReferralInviteType {
  referral = 'referral',
  userInvitation = 'userInvitation',
}

interface ReferralModalProps {
  tags?: string[];
  inviteType?: ReferralInviteType;
}

const STANDARD_INVITE_TYPE = 'standard';

export const useReferralModal = create<{
  isOpen: boolean;
  /** The package to preselect on the next open; null keeps the standard referral. */
  grantPackageId: string | null;
  /** Held here so one-time codes survive the send panel unmounting mid-request. */
  lastSend: { grantPackageId: string; results: DelegatedSendResult[] } | null;
  delegatedSending: boolean;
  setLastSend: (lastSend: { grantPackageId: string; results: DelegatedSendResult[] } | null) => void;
  setDelegatedSending: (sending: boolean) => void;
  open: (options?: { grantPackageId?: string }) => void;
  close: () => void;
  toggle: () => void;
}>(set => ({
  isOpen: false,
  grantPackageId: null,
  lastSend: null,
  delegatedSending: false,
  setLastSend: lastSend => set({ lastSend }),
  setDelegatedSending: delegatedSending => set({ delegatedSending }),
  open: options => set({ isOpen: true, grantPackageId: options?.grantPackageId ?? null }),
  close: () => set({ isOpen: false }),
  toggle: () => set(state => ({ isOpen: !state.isOpen, grantPackageId: null })),
}));

export const ReferralModal: React.FC<ReferralModalProps> = ({
  tags = [],
  inviteType = ReferralInviteType.referral,
}) => {
  const { isOpen, close: onClose, grantPackageId: preselectedPackageId, delegatedSending } = useReferralModal();

  const submitUserInvitation = useSubmitUserInvitation();
  const submitReferral = useSubmitReferral();
  // Select by mode, not truthiness: inviteType is always a truthy enum string, so the old
  // `inviteType ? ...` ternary always picked submitReferral and the userInvitation branch was
  // dead. Equality makes the modal's dual-mode (referral vs userInvitation) real.
  // The /api/reg-invites/user-invite endpoint isn't implemented yet, so userInvitation mode is
  // wired but not yet served - no current caller passes it (all use referral).
  const userInvitation = inviteType === ReferralInviteType.referral ? submitReferral : submitUserInvitation;

  const currentUser = useUser(s => s.currentUser);
  const userId = currentUser?.id;
  const userName = currentUser?.name;

  // Disabled by the server while the reward amounts are 0, so the section stays out of sight until launch.
  const { data: referralSummary } = useGetReferralSummary({ enabled: isOpen && !!userId });
  const { data: referralLink } = useGetReferralLink({
    enabled: isOpen && !!userId && inviteType === ReferralInviteType.referral,
  });
  const { copied: linkCopied, handleCopyToClipboard } = useCopyToClipboard();

  const { data: assignments = [] } = useMyDelegatedAssignments({ enabled: isOpen && !!userId });
  const [pickedInviteType, setPickedInviteType] = useState<string | null>(null);
  useEffect(() => {
    if (!isOpen) setPickedInviteType(null);
  }, [isOpen]);
  const inviteTypeChoice = pickedInviteType ?? preselectedPackageId ?? STANDARD_INVITE_TYPE;
  // A choice that is not (or no longer) an assignment falls back to the standard referral.
  const delegatedAssignment = assignments.find(row => row.package.id === inviteTypeChoice);
  const delegated = !!delegatedAssignment;

  const [friendEmail, setFriendEmail] = useState<string>('');
  const [numReferralsAvailable, setNumReferralsAvailable] = useState<number>(0);
  const { t, i18n } = useTranslation();
  const [loading, setLoading] = React.useState<boolean>(false);

  const [emailTitle, setEmailTitle] = useState<string>(t('referral.email_title_default'));
  const [emailBody, setEmailBody] = useState<string>(
    t('referral.email_body_default').replace('USER_NAME', currentUser?.name || '')
  );

  useEffect(() => {
    if (!currentUser) return;

    const fetchReferralInfo = async () => {
      setNumReferralsAvailable(currentUser.numReferralsAvailable || 0);
    };

    fetchReferralInfo();
  }, [currentUser, userId]);

  const handleClose = (event: {}, reason: 'backdropClick' | 'escapeKeyDown' | 'closeClick') => {
    setFriendEmail('');
    setEmailBody(t('referral.email_body_default').replace('USER_NAME', currentUser?.name || ''));
    if (reason === 'closeClick') onClose();
  };

  const handleReferralSubmit = async () => {
    if (!friendEmail.trim()) {
      console.error('Friend email is empty');
      return;
    }

    const emailArray = friendEmail.split(/[,; ]+/).filter(email => email.trim());

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

    const validEmailArray = emailArray.filter(email => emailRegex.test(email));

    if (validEmailArray.length === 0) {
      console.error('No valid email addresses provided');
      toast.error(t('referral.no_valid_emails_error'));
      return;
    }

    if (validEmailArray.length === 0) {
      console.error('Friend email is empty');
      toast.error(t('referral.no_valid_emails_error'));
      return;
    }

    if (!userId || !userName) {
      console.error('User ID or name is not available');
      toast.error(t('referral.no_valid_emails_error'));
      return;
    }

    try {
      setLoading(true);
      userInvitation.mutate(
        {
          userName,
          friendEmail: validEmailArray,
          emailTitle,
          emailBody,
          tags,
        },
        {
          // Losing the quota race is a designed outcome (the server answers 400 with the
          // reason), so the sender has to see it rather than watch the spinner stop.
          onError: (error: unknown) => {
            setLoading(false);
            toast.error(getErrorMessage(error));
          },
          // Partial, not full IReferralResult: the referral endpoint returns the complete
          // per-email summary, but the (future) user-invitation endpoint does not. The
          // Array.isArray guards below treat every field as optional, so the type matches
          // the real runtime contract across both modes.
          onSuccess: (result: Partial<IReferralResult> | undefined) => {
            setLoading(false);

            // The referral endpoint reports accepted-vs-failed so we can warn the sender
            // about invites that could not be processed, rather than reporting a blanket
            // success. There is deliberately no "skipped" bucket: singling out addresses
            // that already have an account made the endpoint an existence oracle. Fall back
            // gracefully for the user-invitation endpoint, which returns no summary.
            const sent = Array.isArray(result?.sent) ? result.sent : validEmailArray;
            const failed = Array.isArray(result?.failed) ? result.failed : [];

            if (sent.length > 0) {
              toast.success(t('referral.send_referral_success', { count: sent.length }));
            }
            if (failed.length > 0) {
              toast.error(t('referral.send_referral_failed', { count: failed.length }));
            }

            onClose();
            setFriendEmail('');
            setEmailBody(t('referral.email_body_default').replace('USER_NAME', currentUser?.name || ''));
            if (inviteType === ReferralInviteType.userInvitation) {
              setNumReferralsAvailable(Math.max(0, numReferralsAvailable - sent.length));
            }
          },
        }
      );
    } catch (error) {
      console.error('Failed to submit referral:', error);
      setLoading(false);
    }
  };

  return (
    <Modal open={isOpen} onClose={(_, reason) => reason === 'backdropClick' && onClose()}>
      <ModalDialog
        variant="outlined"
        size="sm"
        sx={theme => ({
          maxWidth: '680px',
          borderRadius: '8px',
          boxShadow: `0 4px 30px ${blackAlpha[0][50]}`,
          position: 'relative',
        })}
      >
        <IconButton
          variant="plain"
          color="neutral"
          onClick={() => handleClose({}, 'closeClick')}
          sx={{
            position: 'absolute',
            top: '12px',
            right: '12px',
          }}
        >
          <CloseIcon />
        </IconButton>

        <DialogContent sx={{ mt: 4, pb: 3, px: 2 }}>
          <Typography
            level="h3"
            sx={{
              mb: 2,
              textAlign: 'center',
              fontWeight: 600,
            }}
          >
            {inviteType === ReferralInviteType.referral
              ? `Refer a friend to ${t('app_name')}!`
              : `Invite a friend to ${t('app_name')}!`}
          </Typography>

          {assignments.length > 0 && (
            <FormControl sx={{ mb: 2 }}>
              <FormLabel sx={{ mb: 0.5 }}>{t('referral.delegated_type_label')}</FormLabel>
              <Select
                value={delegatedAssignment ? inviteTypeChoice : STANDARD_INVITE_TYPE}
                onChange={(_, next) => next && setPickedInviteType(String(next))}
                disabled={delegatedSending}
                slotProps={{ button: { 'data-testid': 'referral-invite-type-select' } }}
              >
                <Option value={STANDARD_INVITE_TYPE} data-testid="referral-invite-type-option-standard">
                  {t('referral.delegated_type_standard')}
                </Option>
                {assignments.map(row => (
                  <Option
                    key={row.package.id}
                    value={row.package.id}
                    label={row.package.name}
                    data-testid={`referral-invite-type-option-${row.package.id}`}
                  >
                    {row.package.name} (
                    {t('referral.delegated_pending', { pending: row.pendingCount, cap: row.pendingCap })})
                  </Option>
                ))}
              </Select>
            </FormControl>
          )}

          {!delegated && (
            <Typography
              level="body-md"
              sx={{
                mb: 3,
                textAlign: 'center',
              }}
            >
              Enter the email of the person you want to refer to {t('app_name')}
            </Typography>
          )}

          {!delegated && referralSummary?.enabled && referralSummary.rewards && (
            <Box data-testid="referral-modal-rewards" sx={{ mb: 2, textAlign: 'center' }}>
              {[
                {
                  testId: 'first-answer',
                  i18nKey: 'referral.reward_first_answer',
                  credits: referralSummary.rewards.firstAnswer,
                },
                {
                  testId: 'first-payment',
                  i18nKey: 'referral.reward_first_payment',
                  credits: referralSummary.rewards.firstPayment,
                },
                {
                  testId: 'second-payment',
                  i18nKey: 'referral.reward_second_payment',
                  credits: referralSummary.rewards.secondPayment,
                },
              ]
                .filter(({ credits }) => credits > 0)
                .map(({ testId, i18nKey, credits }) => (
                  <Typography key={testId} level="body-sm" data-testid={`referral-modal-reward-${testId}`}>
                    <Trans
                      i18nKey={i18nKey}
                      values={{ credits: credits.toLocaleString(i18n.language) }}
                      components={{ strong: <strong /> }}
                    />
                  </Typography>
                ))}
            </Box>
          )}

          {!delegated && referralSummary?.enabled && referralSummary.milestones.length > 0 && (
            <ReferralMilestones milestones={referralSummary.milestones} active={referralSummary.active} />
          )}

          {referralSummary?.enabled && (
            <Box
              data-testid="referral-summary"
              sx={{
                display: 'grid',
                gridTemplateColumns: 'repeat(4, 1fr)',
                gap: 1,
                mb: 3,
                textAlign: 'center',
              }}
            >
              {[
                { testId: 'invited', label: 'Invited', value: referralSummary.invited },
                { testId: 'active', label: 'Active', value: referralSummary.active },
                { testId: 'subscribed', label: 'Subscribed', value: referralSummary.subscribed },
                { testId: 'credits', label: 'Credits earned', value: referralSummary.creditsEarned },
              ].map(({ testId, label, value }) => (
                <Box key={testId}>
                  <Typography level="title-lg" data-testid={`referral-summary-${testId}`}>
                    {value.toLocaleString('en-US')}
                  </Typography>
                  <Typography level="body-xs">{label}</Typography>
                </Box>
              ))}
            </Box>
          )}

          {referralLink && !delegated && (
            <FormControl data-testid="referral-link" sx={{ mb: 3 }}>
              <FormLabel sx={{ mb: 0.5 }}>{t('referral.share_link_label')}</FormLabel>
              <Stack direction="row" spacing={1}>
                <Input
                  readOnly
                  value={referralLink.url}
                  onFocus={e => e.target.select()}
                  slotProps={{ input: { 'data-testid': 'referral-link-input' } }}
                  sx={{ flex: 1, borderRadius: '4px' }}
                />
                <Button
                  variant="outlined"
                  data-testid="referral-link-copy-btn"
                  onClick={() => handleCopyToClipboard(referralLink.url)}
                >
                  {linkCopied ? t('referral.share_link_copied') : t('referral.share_link_copy')}
                </Button>
              </Stack>
              <Typography level="body-xs" sx={{ mt: 0.5 }}>
                {t('referral.share_link_hint')}
              </Typography>
            </FormControl>
          )}

          {delegatedAssignment && (
            <DelegatedInvitePanel key={delegatedAssignment.package.id} assignment={delegatedAssignment} />
          )}

          {!delegated && (
            <>
              <Stack spacing={2.5} sx={{ mb: 3 }}>
                <FormControl>
                  <FormLabel
                    sx={{
                      mb: 0.5,
                    }}
                  >
                    Friend&apos;s Email *
                  </FormLabel>
                  <Input
                    slotProps={{ input: { 'data-testid': 'referral-email-input' } }}
                    value={friendEmail}
                    autoFocus
                    onChange={e => setFriendEmail(e.target.value)}
                    sx={{
                      borderRadius: '4px',
                      '&:focus-within': {
                        borderColor: 'primary.500',
                      },
                    }}
                  />
                </FormControl>

                <FormControl>
                  <FormLabel
                    sx={{
                      mb: 0.5,
                    }}
                  >
                    Email Topic
                  </FormLabel>
                  <Input
                    value={emailTitle}
                    onChange={e => setEmailTitle(e.target.value)}
                    placeholder="Message"
                    sx={{
                      borderRadius: '4px',
                      '&:focus-within': {
                        borderColor: 'primary.500',
                      },
                    }}
                  />
                </FormControl>

                <FormControl>
                  <FormLabel
                    sx={{
                      mb: 0.5,
                    }}
                  >
                    Message
                  </FormLabel>
                  <Textarea
                    value={emailBody}
                    onChange={e => setEmailBody(e.target.value)}
                    minRows={4}
                    placeholder="Lorem ipsum dolor sit amet consectetur. Massa nisi mi arcu enim pellentesque tempus diam adipiscing. Tempus eu ac amet vestibulum odio vitae viverra. Sed turpis ullamcorper laoreet consequat egestas dignissim sed."
                    sx={{
                      borderRadius: '4px',
                      '&:focus-within': {
                        borderColor: 'primary.500',
                      },
                    }}
                  />
                </FormControl>
              </Stack>

              <Stack direction="row" justifyContent="space-between" alignItems="center" sx={{ mt: 2 }}>
                <Box sx={{ display: 'flex', alignItems: 'center' }}>
                  <Typography
                    level="body-sm"
                    sx={{
                      mr: 1,
                    }}
                  >
                    Referrals available:
                  </Typography>
                  <Typography
                    level="body-sm"
                    sx={{
                      color: green[600],
                      fontWeight: 'bold',
                    }}
                  >
                    <span data-testid="referral-quota-count">{numReferralsAvailable}</span>
                  </Typography>
                </Box>

                <Button
                  data-testid="referral-submit-button"
                  disabled={!friendEmail || numReferralsAvailable === 0}
                  onClick={handleReferralSubmit}
                  sx={{
                    backgroundColor: blue[775],
                    borderRadius: '4px',
                    px: 3,
                    py: 1,
                    '&:hover': {
                      backgroundColor: blue[750],
                    },
                  }}
                >
                  {loading && (
                    <CircularProgress data-testid="referral-submit-spinner" variant="plain" size="sm" sx={{ mr: 1 }} />
                  )}
                  Invite a User
                </Button>
              </Stack>
            </>
          )}

          {assignments.length > 0 && <YourInvitesList />}
        </DialogContent>
      </ModalDialog>
    </Modal>
  );
};

const ReferralMilestones: React.FC<{ milestones: InviterMilestone[]; active: number }> = ({ milestones, active }) => {
  const { t, i18n } = useTranslation();
  const next = milestones.find(milestone => !milestone.reached);
  const credits = (amount: number) => amount.toLocaleString(i18n.language);
  return (
    <Box data-testid="referral-modal-milestones" sx={{ mb: 2, textAlign: 'center' }}>
      <Typography level="body-sm" data-testid="referral-modal-milestone-next">
        {next ? (
          <Trans
            i18nKey="referral.milestone_next"
            count={Math.max(1, next.friends - active)}
            values={{ credits: credits(next.credits) }}
            components={{ strong: <strong /> }}
          />
        ) : (
          t('referral.milestone_all_reached')
        )}
      </Typography>
      <Stack direction="row" spacing={1} useFlexGap justifyContent="center" flexWrap="wrap" sx={{ mt: 1 }}>
        {milestones.map(milestone => (
          <Chip
            key={milestone.friends}
            size="sm"
            variant={milestone.reached ? 'solid' : 'outlined'}
            color={milestone.reached ? 'success' : 'neutral'}
            data-testid={`referral-modal-milestone-${milestone.friends}`}
            data-reached={milestone.reached}
          >
            {t('referral.milestone_chip', { count: milestone.friends, credits: credits(milestone.credits) })}
          </Chip>
        ))}
      </Stack>
    </Box>
  );
};

export default ReferralModal;
