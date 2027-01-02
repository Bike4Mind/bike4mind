import { Box, Tooltip } from '@mui/joy';
import { paidStandingOf, type AccountPaidByUserId } from '@bike4mind/common';
import { StatusChip } from './shared';

/** What the chip says; undefined means no chip. */
export type PaidChip = { status: 'paid' | 'flagged'; explanation: string };

/** For the accounts of one row or header: only when all of them have paid. */
export const paidChipOf = (userIds: readonly string[], paid: AccountPaidByUserId): PaidChip | undefined => {
  const status = paidStandingOf(userIds, paid);
  if (!status) return undefined;
  const single = new Set(userIds).size === 1;
  if (status === 'paid') {
    return {
      status,
      explanation: `${single ? 'This account' : 'Each of these accounts'} bought credits or paid for a subscription.`,
    };
  }
  return {
    status,
    explanation: single
      ? 'This account paid, but a payment was refunded, disputed or flagged as risky.'
      : 'These accounts paid, but a payment was refunded, disputed or flagged as risky.',
  };
};

/** Marks accounts that have paid, or paid with a payment refunded, disputed or flagged as risky. */
export const HasPaidChip: React.FC<{ paid: PaidChip; testId: string }> = ({ paid, testId }) => {
  const flagged = paid.status === 'flagged';
  const label = flagged ? 'Paid, flagged' : 'Has paid';
  return (
    <Tooltip describeChild title={paid.explanation} sx={{ maxWidth: '20rem' }}>
      <Box component="span" tabIndex={0} aria-label={label} sx={{ display: 'inline-flex' }} data-testid={testId}>
        <StatusChip tone={flagged ? 'warn' : 'good'} label={label} />
      </Box>
    </Tooltip>
  );
};
