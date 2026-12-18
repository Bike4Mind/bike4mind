import React, { useState } from 'react';
import {
  Box,
  Button,
  Chip,
  FormControl,
  FormHelperText,
  FormLabel,
  Input,
  Stack,
  Textarea,
  Typography,
} from '@mui/joy';
import { toast } from 'sonner';
import { useTranslation } from 'react-i18next';
import { MAX_DELEGATED_USER_SEND, type DelegatedSendResult } from '@bike4mind/common';
import { useSendDelegatedInvites } from '@client/app/hooks/data/delegatedInvites';
import { useCopyToClipboard } from '@client/app/hooks/useCopyToClipboard';
import type { DelegatedAssignmentRow } from '@client/app/utils/delegatedInviteAPICalls';
import { getErrorMessage } from '@client/app/utils/error';
import { useReferralModal } from './ReferralModal';

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MESSAGE_MAX_LENGTH = 500;
const SENT_OUTCOMES = new Set<DelegatedSendResult['outcome']>(['sent', 'resent']);

const CodeCopy: React.FC<{ code: string; index: number }> = ({ code, index }) => {
  const { t } = useTranslation();
  const { copied, handleCopyToClipboard } = useCopyToClipboard();
  return (
    <Stack direction="row" spacing={1} alignItems="center">
      <Typography level="body-xs" data-testid={`referral-delegated-code-${index}`} sx={{ fontFamily: 'monospace' }}>
        {code}
      </Typography>
      <Button
        size="sm"
        variant="outlined"
        data-testid={`referral-delegated-code-copy-btn-${index}`}
        onClick={() => handleCopyToClipboard(code)}
      >
        {copied ? t('referral.delegated_code_copied') : t('referral.delegated_code_copy')}
      </Button>
    </Stack>
  );
};

const DelegatedResults: React.FC<{ results: DelegatedSendResult[]; onSendMore: () => void }> = ({
  results,
  onSendMore,
}) => {
  const { t } = useTranslation();
  const hasCode = results.some(result => result.code);
  return (
    <Box data-testid="referral-delegated-results" sx={{ mb: 2 }}>
      <Typography level="title-sm" sx={{ mb: 1 }}>
        {t('referral.delegated_results_title')}
      </Typography>
      <Stack spacing={1}>
        {results.map((result, index) => (
          <Box
            key={`${result.email}-${index}`}
            data-testid={`referral-delegated-result-${index}`}
            data-outcome={result.outcome}
          >
            <Stack direction="row" spacing={1} alignItems="center" useFlexGap flexWrap="wrap">
              <Typography level="body-sm">{result.email}</Typography>
              <Chip size="sm" variant="soft" color={SENT_OUTCOMES.has(result.outcome) ? 'success' : 'neutral'}>
                {t(`referral.delegated_outcome_${result.outcome}`)}
              </Chip>
            </Stack>
            {result.code && <CodeCopy code={result.code} index={index} />}
          </Box>
        ))}
      </Stack>
      {hasCode && (
        <Typography level="body-xs" sx={{ mt: 1 }} data-testid="referral-delegated-code-once">
          {t('referral.delegated_code_once')}
        </Typography>
      )}
      <Button
        size="sm"
        variant="plain"
        sx={{ mt: 1 }}
        data-testid="referral-delegated-send-more-btn"
        onClick={onSendMore}
      >
        {t('referral.delegated_send_more')}
      </Button>
    </Box>
  );
};

type Props = { assignment: DelegatedAssignmentRow };

/** Send form and per-address outcomes for one delegated package. Results live in the modal store so they outlive the panel. */
export const DelegatedInvitePanel: React.FC<Props> = ({ assignment }) => {
  const { t } = useTranslation();
  const send = useSendDelegatedInvites();
  const [emails, setEmails] = useState('');
  const [message, setMessage] = useState('');
  const lastSend = useReferralModal(state => state.lastSend);
  const results = lastSend?.grantPackageId === assignment.package.id ? lastSend.results : null;

  const handleSend = async () => {
    const parsed = Array.from(
      new Set(
        emails
          .split(/[,;\s]+/)
          .map(email => email.trim().toLowerCase())
          .filter(email => EMAIL_REGEX.test(email))
      )
    );
    if (parsed.length === 0) {
      toast.error(t('referral.no_valid_emails_error'));
      return;
    }
    if (parsed.length > MAX_DELEGATED_USER_SEND) {
      toast.error(t('referral.delegated_too_many_emails', { max: MAX_DELEGATED_USER_SEND }));
      return;
    }
    const { setLastSend, setDelegatedSending } = useReferralModal.getState();
    const grantPackageId = assignment.package.id;
    setLastSend(null);
    setDelegatedSending(true);
    try {
      const response = await send.mutateAsync({
        grantPackageId,
        emails: parsed,
        ...(message.trim() ? { message: message.trim() } : {}),
      });
      useReferralModal.getState().setLastSend({ grantPackageId, results: response.results });
      setEmails('');
    } catch (error) {
      toast.error(getErrorMessage(error) || t('referral.delegated_send_failed'));
    } finally {
      setDelegatedSending(false);
    }
  };

  return (
    <Box data-testid="referral-delegated-panel">
      <Typography level="body-sm" sx={{ mb: 0.5 }} data-testid="referral-delegated-pending">
        {t('referral.delegated_pending', { pending: assignment.pendingCount, cap: assignment.pendingCap })}
      </Typography>
      <Typography level="body-xs" sx={{ mb: 2 }} data-testid="referral-delegated-limit-hint">
        {t('referral.delegated_limit_hint')}
      </Typography>

      {results && (
        <DelegatedResults results={results} onSendMore={() => useReferralModal.getState().setLastSend(null)} />
      )}

      <Stack spacing={2.5} sx={{ mb: 3 }}>
        <FormControl>
          <FormLabel sx={{ mb: 0.5 }}>{t('referral.delegated_emails_label')}</FormLabel>
          <Input
            value={emails}
            onChange={e => setEmails(e.target.value)}
            slotProps={{ input: { 'data-testid': 'referral-delegated-emails-input' } }}
            sx={{ borderRadius: '4px' }}
          />
          <FormHelperText>{t('referral.delegated_emails_hint', { max: MAX_DELEGATED_USER_SEND })}</FormHelperText>
        </FormControl>
        <FormControl>
          <FormLabel sx={{ mb: 0.5 }}>{t('referral.delegated_message_label')}</FormLabel>
          <Textarea
            value={message}
            onChange={e => setMessage(e.target.value)}
            minRows={3}
            slotProps={{
              textarea: { maxLength: MESSAGE_MAX_LENGTH, 'data-testid': 'referral-delegated-message-input' },
            }}
            sx={{ borderRadius: '4px' }}
          />
        </FormControl>
      </Stack>

      <Stack direction="row" justifyContent="flex-end">
        <Button
          data-testid="referral-delegated-send-btn"
          loading={send.isPending}
          disabled={!emails.trim()}
          onClick={handleSend}
        >
          {t('referral.delegated_send')}
        </Button>
      </Stack>
    </Box>
  );
};

export default DelegatedInvitePanel;
