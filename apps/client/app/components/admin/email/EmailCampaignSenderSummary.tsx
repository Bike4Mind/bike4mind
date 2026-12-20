import { Alert, Chip, Stack, Typography } from '@mui/joy';
import type { ResolvedCampaignSender } from '@client/app/hooks/data/emailMarketing';

interface EmailCampaignSenderSummaryProps {
  resolvedSender?: ResolvedCampaignSender;
  /** Prefix for the data-testids, so a second copy (the send confirmation dialog) stays addressable. */
  testIdPrefix?: string;
}

/** The From and Reply-To a campaign sends with, as the server resolves them for its template. */
export default function EmailCampaignSenderSummary({
  resolvedSender,
  testIdPrefix = 'email-job-sender',
}: EmailCampaignSenderSummaryProps) {
  if (!resolvedSender) return null;
  const { from, replyTo, source, ignoredReason } = resolvedSender;
  return (
    <Stack spacing={0.5} data-testid={testIdPrefix}>
      <Stack direction="row" spacing={1} alignItems="center">
        <Typography level="body-sm">
          From: <span data-testid={`${testIdPrefix}-from`}>{from || 'Not configured'}</span>
        </Typography>
        {source === 'global' && (
          <Chip size="sm" variant="soft" data-testid={`${testIdPrefix}-global-chip`}>
            Global sender
          </Chip>
        )}
      </Stack>
      <Typography level="body-sm">
        Reply-to: <span data-testid={`${testIdPrefix}-replyto`}>{replyTo || 'Same as From'}</span>
      </Typography>
      {ignoredReason && (
        <Alert size="sm" color="warning" variant="soft" data-testid={`${testIdPrefix}-ignored`}>
          The template&apos;s sender is ignored: {ignoredReason}
        </Alert>
      )}
    </Stack>
  );
}
