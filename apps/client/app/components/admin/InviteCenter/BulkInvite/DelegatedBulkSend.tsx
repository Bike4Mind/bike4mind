import { useId, useState } from 'react';
import {
  Alert,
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
import SendIcon from '@mui/icons-material/Send';
import { toast } from 'sonner';
import { MAX_DELEGATED_ADMIN_SEND, sanitizeLandingPath, type DelegatedSendResult } from '@bike4mind/common';
import { useAdminSendDelegatedInvites } from '@client/app/hooks/data/delegatedInvites';
import { getErrorMessage } from '@client/app/utils/error';
import UserSelector from '../../shared/UserSelector';
import CopyButton from '../shared/CopyButton';
import GrantPackageSelect, { useSelectedGrantPackage } from '../shared/GrantPackageSelect';

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const OUTCOME_LABELS: Record<DelegatedSendResult['outcome'], string> = {
  sent: 'Invite sent',
  resent: 'Invite sent again',
  has_account: 'Already has an account',
  pending_elsewhere: 'Already has a pending invite',
  cap_reached: 'Not sent: no free slots',
  package_full: 'Not sent: package is full',
  rate_limited: 'Not sent: sending limit reached',
};

const parseEmails = (text: string) =>
  Array.from(
    new Set(
      text
        .split(/[,;\s]+/)
        .map(email => email.trim().toLowerCase())
        .filter(email => EMAIL_REGEX.test(email))
    )
  );

/** Sends package invites from the admin; with "on behalf of" the invite shows in that user's list. */
const DelegatedBulkSend = () => {
  const send = useAdminSendDelegatedInvites();
  const [packageId, setPackageId] = useState<string | null>(null);
  const [onBehalfOfUserId, setOnBehalfOfUserId] = useState<string | null>(null);
  const [landingPath, setLandingPath] = useState('');
  const [emailText, setEmailText] = useState('');
  const [results, setResults] = useState<DelegatedSendResult[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const selectedPackage = useSelectedGrantPackage(packageId);
  const hintId = useId();

  const emails = parseEmails(emailText);
  const landingInvalid = landingPath.trim() !== '' && sanitizeLandingPath(landingPath.trim()) === null;
  const tooMany = emails.length > MAX_DELEGATED_ADMIN_SEND;
  const canSend = !!packageId && emails.length > 0 && !tooMany && !landingInvalid;
  const blockedHint = !packageId
    ? 'Choose a package'
    : emails.length === 0
      ? 'Add at least one address'
      : tooMany
        ? `Too many addresses: ${emails.length} entered, the limit is ${MAX_DELEGATED_ADMIN_SEND}`
        : landingInvalid
          ? 'Fix the landing path'
          : null;
  // A successful send clears the addresses; its results, not a blocked hint, explain the disabled button.
  const showHint = !canSend && !send.isPending && !!blockedHint && !(results && emails.length === 0);

  const handleSend = async () => {
    if (!packageId || !canSend) return;
    setError(null);
    try {
      const response = await send.mutateAsync({
        grantPackageId: packageId,
        emails,
        ...(onBehalfOfUserId ? { onBehalfOfUserId } : {}),
        ...(landingPath.trim() ? { landingPath: landingPath.trim() } : {}),
      });
      setResults(response.results);
      setEmailText('');
    } catch (caught) {
      const message = getErrorMessage(caught);
      setError(message);
      toast.error(message);
    }
  };

  return (
    <Stack gap={2} sx={{ maxWidth: 640 }} data-testid="bulk-invite-send-mode">
      <GrantPackageSelect
        value={packageId}
        onChange={setPackageId}
        disabled={send.isPending}
        testId="bulk-invite-send-package-select"
        required
        helperText="Invitees get this package when they register with the invite."
      />
      <UserSelector
        label="On behalf of (optional)"
        value={onBehalfOfUserId}
        onChange={setOnBehalfOfUserId}
        helperText="The invite is sent as this user, who must hold the package, and shows in their list."
      />
      <FormControl error={landingInvalid}>
        <FormLabel>Landing path override</FormLabel>
        <Input
          size="sm"
          placeholder={selectedPackage?.landingPath || '/new'}
          value={landingPath}
          onChange={e => setLandingPath(e.target.value)}
          slotProps={{ input: { 'data-testid': 'bulk-invite-send-landing-input' } }}
        />
        <FormHelperText>
          {landingInvalid ? 'Landing path must start with a single /' : "Empty uses the package's landing, or /new."}
        </FormHelperText>
      </FormControl>
      <FormControl error={tooMany}>
        <FormLabel>Email addresses</FormLabel>
        <Textarea
          minRows={4}
          value={emailText}
          onChange={e => setEmailText(e.target.value)}
          slotProps={{ textarea: { 'data-testid': 'bulk-invite-send-emails-input' } }}
        />
        <FormHelperText data-testid="bulk-invite-send-email-count">
          {tooMany
            ? `Send at most ${MAX_DELEGATED_ADMIN_SEND} addresses at a time.`
            : `${emails.length} valid address${emails.length === 1 ? '' : 'es'}. Separate with commas, spaces or new lines.`}
        </FormHelperText>
      </FormControl>
      <Stack direction="row" justifyContent="flex-end" alignItems="center" gap={1.5}>
        {showHint && (
          <Typography id={hintId} level="body-sm" data-testid="bulk-invite-send-blocked-hint">
            {blockedHint}
          </Typography>
        )}
        <Button
          startDecorator={<SendIcon />}
          loading={send.isPending}
          disabled={!canSend}
          aria-describedby={showHint ? hintId : undefined}
          onClick={() => void handleSend()}
          data-testid="bulk-invite-send-invites-btn"
        >
          Send invites
        </Button>
      </Stack>
      {error && (
        <Alert color="danger" data-testid="bulk-invite-send-error">
          {error}
        </Alert>
      )}
      {results && (
        <Box data-testid="bulk-invite-send-results">
          <Typography level="title-sm" sx={{ mb: 1 }}>
            Results
          </Typography>
          <Stack gap={1}>
            {results.map((result, index) => (
              <Stack
                key={`${result.email}-${index}`}
                direction="row"
                gap={1}
                alignItems="center"
                flexWrap="wrap"
                data-testid={`bulk-invite-send-result-${index}`}
                data-outcome={result.outcome}
              >
                <Typography level="body-sm">{result.email}</Typography>
                <Chip size="sm" variant="soft" color={result.outcome === 'sent' ? 'success' : 'neutral'}>
                  {OUTCOME_LABELS[result.outcome]}
                </Chip>
                {result.code && <CopyButton text={result.code} label="Copy code" />}
              </Stack>
            ))}
          </Stack>
        </Box>
      )}
    </Stack>
  );
};

export default DelegatedBulkSend;
