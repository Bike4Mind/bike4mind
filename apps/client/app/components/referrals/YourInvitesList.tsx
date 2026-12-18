import React from 'react';
import { Box, Button, Chip, CircularProgress, Stack, Typography } from '@mui/joy';
import { toast } from 'sonner';
import { useTranslation } from 'react-i18next';
import type { DelegatedInviteState } from '@bike4mind/common';
import {
  useCancelDelegatedInvite,
  useMyDelegatedInvites,
  useResendDelegatedInvite,
} from '@client/app/hooks/data/delegatedInvites';
import { getErrorMessage } from '@client/app/utils/error';

const STATE_COLORS: Record<DelegatedInviteState, 'primary' | 'success' | 'neutral'> = {
  open: 'primary',
  joined: 'success',
  redeemed: 'success',
  cancelled: 'neutral',
  closed: 'neutral',
  expired: 'neutral',
};

/** The sender's delegated invites with cancel and resend. Codes are never listed; they show once at send. */
export const YourInvitesList: React.FC = () => {
  const { t } = useTranslation();
  const { data: invites, isPending, isError } = useMyDelegatedInvites();
  const cancel = useCancelDelegatedInvite();
  const resend = useResendDelegatedInvite();

  const run = (action: typeof cancel | typeof resend, id: string, success: string) =>
    action.mutate(id, {
      onSuccess: () => toast.success(success),
      onError: error => toast.error(getErrorMessage(error) || t('referral.mine_action_failed')),
    });

  return (
    <Box data-testid="referral-your-invites" sx={{ mt: 3 }}>
      <Typography level="title-sm" sx={{ mb: 1 }}>
        {t('referral.mine_title')}
      </Typography>
      {isPending ? (
        <Stack direction="row" spacing={1} alignItems="center" data-testid="referral-your-invites-loading">
          <CircularProgress size="sm" />
          <Typography level="body-sm">{t('referral.mine_loading')}</Typography>
        </Stack>
      ) : isError ? (
        <Typography level="body-sm" color="danger" data-testid="referral-your-invites-error">
          {t('referral.mine_error')}
        </Typography>
      ) : invites.length === 0 ? (
        <Typography level="body-sm" data-testid="referral-your-invites-empty">
          {t('referral.mine_empty')}
        </Typography>
      ) : (
        <Stack spacing={1}>
          {invites.map(invite => {
            const live = invite.state === 'open' || invite.state === 'joined';
            return (
              <Stack
                key={invite.id}
                direction="row"
                spacing={1}
                alignItems="center"
                useFlexGap
                flexWrap="wrap"
                data-testid={`referral-invite-row-${invite.id}`}
              >
                <Typography level="body-sm" sx={{ flex: 1, minWidth: 160 }}>
                  {invite.email ?? ''}
                </Typography>
                {invite.packageName && (
                  <Chip size="sm" variant="outlined" data-testid={`referral-invite-package-${invite.id}`}>
                    {invite.packageName}
                  </Chip>
                )}
                <Chip
                  size="sm"
                  variant="soft"
                  color={STATE_COLORS[invite.state]}
                  data-testid={`referral-invite-state-${invite.id}`}
                  data-state={invite.state}
                >
                  {t(`referral.state_${invite.state}`)}
                </Chip>
                {invite.sentByAdmin && (
                  <Chip size="sm" variant="soft" data-testid={`referral-invite-by-admin-${invite.id}`}>
                    {t('referral.mine_by_admin')}
                  </Chip>
                )}
                {live && (
                  <>
                    {invite.state === 'open' && (
                      <Button
                        size="sm"
                        variant="plain"
                        disabled={resend.isPending}
                        data-testid={`referral-invite-resend-btn-${invite.id}`}
                        onClick={() => run(resend, invite.id, t('referral.mine_resent'))}
                      >
                        {t('referral.mine_resend')}
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="plain"
                      color="danger"
                      disabled={cancel.isPending}
                      data-testid={`referral-invite-cancel-btn-${invite.id}`}
                      onClick={() => run(cancel, invite.id, t('referral.mine_cancelled'))}
                    >
                      {t('referral.mine_cancel')}
                    </Button>
                  </>
                )}
              </Stack>
            );
          })}
        </Stack>
      )}
    </Box>
  );
};

export default YourInvitesList;
