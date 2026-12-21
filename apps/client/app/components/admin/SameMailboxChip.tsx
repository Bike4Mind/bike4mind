import { Box, Tooltip } from '@mui/joy';
import type { ShadowDetectionAccount } from '@bike4mind/common';
import { StatusChip } from './shared';

export const SAME_MAILBOX_TOOLTIP =
  'These accounts sign in with addresses that reach the same inbox. The address is not shown.';

export const sameMailboxLabel = (count: number): string =>
  `Same mailbox as ${count.toLocaleString()} ${count === 1 ? 'account' : 'accounts'}`;

/**
 * The most other accounts any of `userIds` shares an inbox with. Accounts on one inbox form one group, so
 * the largest group is the count, and two named aliases of one inbox read as "Same mailbox as 1 account".
 */
export const sameMailboxCount = (
  userIds: readonly string[],
  accounts: ReadonlyMap<string, ShadowDetectionAccount>
): number => Math.max(0, ...userIds.map(userId => accounts.get(userId)?.sameMailboxAccounts ?? 0));

/**
 * A warn chip saying an account shares its inbox with others, by count only. Focusable so the tooltip is
 * reachable by keyboard; `label` defaults to the count copy, the user page passes its shorter badge.
 */
export const SameMailboxChip: React.FC<{ count?: number; label?: string; testId: string }> = ({
  count = 0,
  label = sameMailboxLabel(count),
  testId,
}) => (
  <Tooltip title={SAME_MAILBOX_TOOLTIP}>
    <Box component="span" role="note" tabIndex={0} aria-label={label} sx={{ display: 'inline-flex', flexShrink: 0 }}>
      <StatusChip tone="warn" dot label={label} data-testid={testId} />
    </Box>
  </Tooltip>
);
