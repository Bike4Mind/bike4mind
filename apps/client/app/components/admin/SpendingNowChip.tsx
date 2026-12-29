import { Box, Tooltip } from '@mui/joy';
import type { DetectionCase } from '@bike4mind/common';
import type { ShadowDetectionListResponse, ShadowDetectionRow } from '@client/app/hooks/data/shadowDetections';
import { formatCredits, withCreditUnit } from '@client/app/utils/formatUsd';
import { StatusChip } from './shared';
import { countOf } from './detectionAccountDisplay';

/** Credits charged for an account's own usage since a detection, and the part an organization paid. */
export type SpentSinceDetection = { credits: number; organizationCredits: number };

/** What the chip says; undefined means no chip. */
export type SpendingNow = { status: 'spending'; explanation: string } | { status: 'unknown' };

/** Per unsuspended account with an unreviewed detection: its spend since the earliest one, or null when it could not be read. */
export type AccountSpending = ReadonlyMap<string, SpentSinceDetection | null>;

const MAY_BE_HIGHER = ' The total may be higher: some detections may be hidden by the filters or the list limit.';

const creditsText = (credits: number) => withCreditUnit(formatCredits(credits));

const organizationText = ({ credits, organizationCredits }: SpentSinceDetection): string => {
  if (organizationCredits <= 0) return '';
  return organizationCredits >= credits
    ? ' An organization paid for all of it.'
    : ` An organization paid ${creditsText(organizationCredits)} of that.`;
};

const suspendedText = (count: number): string =>
  count > 0 ? ` ${countOf(count, 'suspended account')} ${count === 1 ? 'is' : 'are'} not counted.` : '';

/** For one account on one unreviewed detection; null when its spend could not be read. */
export const rowSpending = (spent: SpentSinceDetection | null | undefined): SpendingNow | undefined => {
  if (spent === null) return { status: 'unknown' };
  if (!spent || spent.credits <= 0) return undefined;
  return {
    status: 'spending',
    explanation: `This account used ${creditsText(spent.credits)} after this detection.${organizationText(spent)}`,
  };
};

/**
 * The accounts named by an unreviewed row. Every window runs until now, so the largest amount is the one
 * since the account's earliest detection and already covers the others. Suspended accounts are left out: the
 * chip points an admin at accounts that may need action.
 */
export const accountSpending = (
  rows: readonly ShadowDetectionRow[],
  spendingNow: ShadowDetectionListResponse['spendingNow'],
  suspended: ReadonlySet<string>
): AccountSpending => {
  const unreviewed = rows.filter(row => !row.verdict);
  if (!spendingNow) {
    const userIds = unreviewed.flatMap(row => row.userIds).filter(userId => !suspended.has(userId));
    return new Map(userIds.map(userId => [userId, null]));
  }
  const unreviewedIds = new Set(unreviewed.map(row => row.id));
  const spending = new Map<string, SpentSinceDetection>();
  for (const { detectionId, userId, credits, organizationCredits } of spendingNow) {
    if (suspended.has(userId) || !unreviewedIds.has(detectionId)) continue;
    if (credits <= (spending.get(userId)?.credits ?? 0)) continue;
    spending.set(userId, { credits, organizationCredits });
  }
  return spending;
};

/** For an account header, over all of the account's listed detections. */
export const accountHeaderSpending = (
  userId: string,
  spending: AccountSpending,
  mayHideDetections: boolean
): SpendingNow | undefined => {
  const spent = spending.get(userId);
  if (spent === null) return { status: 'unknown' };
  if (!spent) return undefined;
  return {
    status: 'spending',
    explanation: `This account used ${creditsText(spent.credits)} after its first unreviewed detection.${organizationText(spent)}${mayHideDetections ? MAY_BE_HIGHER : ''}`,
  };
};

/**
 * For a case header: how many of the case's linked accounts are spending, each counted once. Accounts
 * listed under "Not in this case" are not counted; their own rows show the chip. Suspended accounts are left
 * out of both counts, and the text says how many.
 */
export const caseSpending = (
  accounts: DetectionCase<ShadowDetectionRow>['accounts'],
  spending: AccountSpending,
  suspended: ReadonlySet<string>,
  mayHideDetections: boolean
): SpendingNow | undefined => {
  const userIds = accounts.map(({ userId }) => userId);
  return sharedSpending(userIds, spending, suspended, {
    noun: 'linked account',
    since: spenders => `after ${spenders === 1 ? 'its' : 'their'} first unreviewed detection`,
    mayHideDetections,
  });
};

/** For one unreviewed detection naming several accounts; `spending` holds each account's spend since it. */
export const groupRowSpending = (
  userIds: readonly string[],
  spending: AccountSpending,
  suspended: ReadonlySet<string>
): SpendingNow | undefined =>
  sharedSpending(userIds, spending, suspended, {
    noun: 'account',
    since: () => 'after this detection',
    mayHideDetections: false,
  });

const sharedSpending = (
  userIds: readonly string[],
  spending: AccountSpending,
  suspended: ReadonlySet<string>,
  { noun, since, mayHideDetections }: { noun: string; since: (spenders: number) => string; mayHideDetections: boolean }
): SpendingNow | undefined => {
  const counted = userIds.filter(userId => !suspended.has(userId));
  const found = counted.map(userId => spending.get(userId));
  if (found.includes(null)) return { status: 'unknown' };
  const spenders = found.filter(spent => !!spent);
  if (spenders.length === 0) return undefined;
  const total = spenders.reduce((sum, spent) => ({
    credits: sum.credits + spent.credits,
    organizationCredits: sum.organizationCredits + spent.organizationCredits,
  }));
  return {
    status: 'spending',
    explanation:
      `${mayHideDetections ? 'At least ' : ''}${spenders.length.toLocaleString()} of ${countOf(counted.length, noun)} ` +
      `used ${creditsText(total.credits)} ${since(spenders.length)}.` +
      `${organizationText(total)}${suspendedText(userIds.length - counted.length)}${mayHideDetections ? MAY_BE_HIGHER : ''}`,
  };
};

/** Marks unsuspended accounts still being charged for usage after an unreviewed detection. */
export const SpendingNowChip: React.FC<{ spending: SpendingNow; testId: string }> = ({ spending, testId }) => {
  const isUnknown = spending.status === 'unknown';
  const label = isUnknown ? 'Spending unknown' : 'Spending now';
  return (
    <Tooltip
      describeChild
      title={isUnknown ? 'Usage since detection could not be read.' : spending.explanation}
      sx={{ maxWidth: '20rem' }}
    >
      <Box component="span" tabIndex={0} aria-label={label} sx={{ display: 'inline-flex' }} data-testid={testId}>
        <StatusChip tone={isUnknown ? 'neutral' : 'warn'} dot={!isUnknown} label={label} />
      </Box>
    </Tooltip>
  );
};
