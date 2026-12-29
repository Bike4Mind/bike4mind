import { Fragment, useState, type ReactNode } from 'react';
import { Box, Stack, Tooltip, Typography } from '@mui/joy';
import type { DetectionAccountActivityRow } from '@client/app/hooks/data/shadowDetections';
import { formatCredits, withCreditUnit } from '@client/app/utils/formatUsd';
import { StatusChip, formatUtc, relativeTime } from './shared';

const muted = { color: 'admin.inkMuted' } as const;

/**
 * What a detection's account has had and done, on one muted line under its link: balance, 30-day spend,
 * latest API key use, a marker when its staged signup grant never paid and one when it was charged credits
 * after an unreviewed detection (`spentSinceDetection`). Each part needs its own read,
 * so a missing `spent30d` (no case brief) or `activity` (that read failed) drops only its parts, down to
 * the balance alone. A zero stays neutral: it is a fact, not a warning.
 */
export const AccountSpendLine: React.FC<{
  balance: number | null;
  spent30d: number | undefined;
  activity: DetectionAccountActivityRow | undefined;
  spentSinceDetection?: number;
  testId: string;
}> = ({ balance, spent30d, activity, spentSinceDetection, testId }) => {
  const [now] = useState(Date.now);
  const parts: { key: string; node: ReactNode }[] = [];
  if (balance !== null) parts.push({ key: 'balance', node: `balance ${withCreditUnit(balance.toLocaleString())}` });
  if (spent30d !== undefined) parts.push({ key: 'spent', node: `spent ${spent30d.toLocaleString()} in 30d` });
  if (activity) parts.push({ key: 'key', node: <KeyUse at={activity.lastApiKeyUseAt} now={now} testId={testId} /> });
  const noGrant = activity?.receivedSignupGrant === false;
  const spendingNow = spentSinceDetection !== undefined && spentSinceDetection > 0;
  if (parts.length === 0 && !noGrant && !spendingNow) return null;
  return (
    <Stack direction="row" gap={0.75} alignItems="center" flexWrap="wrap" sx={{ minWidth: 0 }} data-testid={testId}>
      {parts.length > 0 && (
        <Typography level="body-xs" sx={muted} data-testid={`${testId}-text`}>
          {parts.map((part, index) => (
            <Fragment key={part.key}>
              {index > 0 && ' | '}
              {part.node}
            </Fragment>
          ))}
        </Typography>
      )}
      {noGrant && (
        <Box component="span">
          <StatusChip tone="warn" label="No signup grant" data-testid={`${testId}-no-grant`} />
        </Box>
      )}
      {spendingNow && (
        <Tooltip
          describeChild
          title={`Credits were charged to this account after this detection. ${withCreditUnit(formatCredits(spentSinceDetection))} since detection.`}
        >
          <Box component="span" tabIndex={0} aria-label="Spending now" data-testid={`${testId}-spending-now`}>
            <StatusChip tone="warn" dot label="Spending now" />
          </Box>
        </Tooltip>
      )}
    </Stack>
  );
};

const KeyUse: React.FC<{ at: string | null; now: number; testId: string }> = ({ at, now, testId }) => {
  const date = at ? new Date(at) : null;
  if (!date || !Number.isFinite(date.getTime())) return <span data-testid={`${testId}-key`}>key never used</span>;
  return (
    <Tooltip title={formatUtc(date)}>
      <time dateTime={date.toISOString()} tabIndex={0} data-testid={`${testId}-key`}>
        key used {relativeTime(date, now)}
      </time>
    </Tooltip>
  );
};
