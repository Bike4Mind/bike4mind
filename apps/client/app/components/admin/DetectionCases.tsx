import React, { useRef, type MouseEvent } from 'react';
import { flushSync } from 'react-dom';
import { Box, Button, Stack, Typography } from '@mui/joy';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import ChevronRightIcon from '@mui/icons-material/ChevronRight';
import type { DetectionCase, DetectionCaseAccountLink, ShadowDetectionAccount } from '@bike4mind/common';
import type { DetectionCaseAccountRow, ShadowDetectionRow } from '@client/app/hooks/data/shadowDetections';
import { StatusChip, relativeTime, type DataTableGroup } from './shared';
import { adminFocus } from './shared/adminStyles';
import { ACCOUNT_STATUS_DISPLAY, UserLink, countOf } from './detectionAccountDisplay';
import { SpendingNowChip, type SpendingNow } from './SpendingNowChip';

export type DetectionCaseRow = DetectionCase<ShadowDetectionRow>;

/** Accounts and detections an open case lists before "Show N more". */
export const CASE_PREVIEW_COUNT = 2;

/** What an open case shows; a closed case has no state. */
export type CaseView = { allAccounts: boolean; allOtherAccounts: boolean; allDetections: boolean };
export const OPENED_CASE: CaseView = { allAccounts: false, allOtherAccounts: false, allDetections: false };

/** Facts about the accounts a case names. An account missing from a map could not be read. */
export type CaseAccountFacts = {
  accounts: ReadonlyMap<string, ShadowDetectionAccount>;
  caseAccounts: ReadonlyMap<string, DetectionCaseAccountRow>;
  paid: ReadonlyMap<string, boolean>;
};

const UNKNOWN = 'Unknown';
const muted = { color: 'admin.inkMuted' } as const;
/** Below this width of the table the account grid stacks and buttons grow to a touch size. */
const NARROW = '@container (max-width: 40rem)';
/** Keeps a full-width row in view while the table scrolls sideways under it. */
const pinnedToView = { position: 'sticky', left: 0, width: '100cqw', boxSizing: 'border-box' } as const;
/** Past the chevron, in line with the title. */
const indent = { pl: 6, pr: 2, [NARROW]: { pl: 2 } } as const;

const creditsLeftOf = (userId: string, facts: CaseAccountFacts): number | null =>
  facts.accounts.get(userId)?.currentCredits ?? null;

/** Null as soon as one account's balance is unknown: a partial total would read as the whole one. */
const totalCredits = (accounts: readonly DetectionCaseAccountLink[], facts: CaseAccountFacts): number | null =>
  accounts.reduce<number | null>((total, { userId }) => {
    const credits = creditsLeftOf(userId, facts);
    return total === null || credits === null ? null : total + credits;
  }, 0);

/** The latest any of its detections saw activity: a campaign keeps being observed after it is first detected. */
const lastSeen = (detections: readonly ShadowDetectionRow[]): Date =>
  new Date(
    Math.max(
      ...detections.flatMap(row => [
        Date.parse(row.detectedAt),
        ...(row.group ? [Date.parse(row.group.lastObservedAt)] : []),
      ])
    )
  );

export const caseMetaText = (
  entry: DetectionCaseRow,
  facts: CaseAccountFacts,
  now: number,
  mayHideDetections: boolean
): string => {
  const credits = totalCredits(entry.accounts, facts);
  return [
    `${countOf(entry.detections.length, 'detection')} from ${countOf(new Set(entry.detections.map(row => row.detector)).size, 'detector')}.`,
    credits === null ? `${UNKNOWN} credits left.` : `${countOf(credits, 'credit')} left.`,
    `Last seen ${relativeTime(lastSeen(entry.detections), now)}.`,
    ...(mayHideDetections ? ['Some detections may be hidden by the filters or the list limit.'] : []),
  ].join(' ');
};

export const coreLinkText = (link: DetectionCaseAccountLink, detectionTotal: number): string =>
  `In ${link.detectionCount.toLocaleString()} of ${countOf(detectionTotal, 'detection')}, with ${link.linkedAccountCount.toLocaleString()} of the other accounts`;

export const weakLinkText = (link: DetectionCaseAccountLink): string =>
  `Shares ${countOf(link.detectionCount, 'detection')} with ${countOf(link.linkedAccountCount, 'account')}`;

const signedUpDay = (iso: string, now: number): string => {
  const date = new Date(iso);
  const sameYear = date.getUTCFullYear() === new Date(now).getUTCFullYear();
  return date.toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: sameYear ? undefined : 'numeric',
    timeZone: 'UTC',
  });
};

const accountStatusText = (userId: string, facts: CaseAccountFacts, now: number): string => {
  const account = facts.accounts.get(userId);
  const signedUpAt = facts.caseAccounts.get(userId)?.signedUpAt;
  return [
    account ? ACCOUNT_STATUS_DISPLAY[account.status].label : UNKNOWN,
    ...(signedUpAt ? [`signed up ${signedUpDay(signedUpAt, now)}`] : []),
  ].join(', ');
};

const ShowMoreButton: React.FC<{
  hiddenCount: number;
  onClick: (event: MouseEvent<HTMLElement>) => void;
  testId: string;
}> = ({ hiddenCount, onClick, testId }) => (
  <Button
    size="sm"
    variant="plain"
    onClick={onClick}
    data-testid={testId}
    sx={{ ...adminFocus, '&&&': { color: 'admin.link', px: 0, [NARROW]: { minHeight: '2.75rem' } } }}
  >
    Show {hiddenCount.toLocaleString()} more
  </Button>
);

const accountGrid = {
  display: 'grid',
  gridTemplateColumns: 'minmax(0, 1.4fr) 6.875rem 6.875rem minmax(0, 1.8fr)',
  gap: 1.5,
  alignItems: 'center',
  py: 1.25,
  ...indent,
  [NARROW]: { ...indent[NARROW], gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)', rowGap: 0.5 },
} as const;
/** Off screen but still read out, since the cells carry their own labels only for sighted users. */
const visuallyHidden = {
  position: 'absolute',
  width: '1px',
  height: '1px',
  overflow: 'hidden',
  p: 0,
  border: 0,
} as const;
const spansWhenNarrow = { minWidth: 0, [NARROW]: { gridColumn: '1 / -1' } } as const;
const ruled = { borderBottom: '1px solid', borderColor: 'admin.border' } as const;

/** The column name, repeated in front of the value where the header row is hidden. */
const NarrowLabel: React.FC<{ children: string }> = ({ children }) => (
  <Box component="span" aria-hidden sx={{ display: 'none', color: 'admin.inkMuted', [NARROW]: { display: 'inline' } }}>
    {children}{' '}
  </Box>
);

const AccountList: React.FC<{
  label: string;
  links: readonly DetectionCaseAccountLink[];
  showAll: boolean;
  onShowAll: () => void;
  whyLinked: (link: DetectionCaseAccountLink) => string;
  facts: CaseAccountFacts;
  now: number;
  testId: string;
}> = ({ label, links, showAll, onShowAll, whyLinked, facts, now, testId }) => {
  const listRef = useRef<HTMLDivElement>(null);
  const shown = showAll ? links : links.slice(0, CASE_PREVIEW_COUNT);
  const revealAll = () => {
    // The button goes away, so focus moves on to the first account it revealed.
    flushSync(onShowAll);
    listRef.current?.querySelectorAll('a')[CASE_PREVIEW_COUNT]?.focus();
  };
  return (
    <>
      <Box role="table" aria-label={label} ref={listRef} data-testid={testId}>
        <Box role="row" sx={{ ...accountGrid, ...ruled, [NARROW]: { ...visuallyHidden, clipPath: 'inset(50%)' } }}>
          {['Account', 'Credits left', 'Has paid', 'Why it is linked'].map(name => (
            <Typography key={name} role="columnheader" level="body-xs" fontWeight={500} sx={muted}>
              {name}
            </Typography>
          ))}
        </Box>
        {shown.map(link => {
          const credits = creditsLeftOf(link.userId, facts);
          const paid = facts.paid.get(link.userId);
          return (
            <Box
              key={link.userId}
              role="row"
              sx={{ ...accountGrid, ...ruled }}
              data-testid={`${testId}-${link.userId}`}
            >
              <Box role="cell" sx={spansWhenNarrow}>
                <UserLink
                  userId={link.userId}
                  label={facts.caseAccounts.get(link.userId)?.maskedEmail ?? undefined}
                  testId={`${testId}-link-${link.userId}`}
                />
                <Typography level="body-xs" sx={muted}>
                  {accountStatusText(link.userId, facts, now)}
                </Typography>
              </Box>
              <Typography role="cell" level="body-sm" sx={{ color: 'admin.ink' }}>
                <NarrowLabel>Credits left</NarrowLabel>
                {credits === null ? UNKNOWN : credits.toLocaleString()}
              </Typography>
              <Typography role="cell" level="body-sm" sx={{ color: 'admin.ink' }}>
                <NarrowLabel>Has paid</NarrowLabel>
                {paid === undefined ? UNKNOWN : paid ? 'Yes' : 'No'}
              </Typography>
              <Typography role="cell" level="body-xs" sx={{ ...muted, ...spansWhenNarrow, whiteSpace: 'normal' }}>
                {whyLinked(link)}
              </Typography>
            </Box>
          );
        })}
      </Box>
      {shown.length < links.length && (
        <Box sx={{ ...indent, ...ruled, py: 0.75 }}>
          <ShowMoreButton
            hiddenCount={links.length - shown.length}
            onClick={revealAll}
            testId={`${testId}-show-more-btn`}
          />
        </Box>
      )}
    </>
  );
};

const CaseHeading: React.FC<{ children: string; note?: string }> = ({ children, note }) => (
  <Box sx={{ ...indent, ...ruled, pt: 1.5, pb: 1 }}>
    <Typography component="h3" level="title-sm" fontWeight={600} sx={{ color: 'admin.ink' }}>
      {children}
    </Typography>
    {note && (
      <Typography level="body-xs" sx={{ ...muted, whiteSpace: 'normal' }}>
        {note}
      </Typography>
    )}
  </Box>
);

const CaseHeader: React.FC<{
  entry: DetectionCaseRow;
  view: CaseView | undefined;
  onViewChange: (view: CaseView | undefined) => void;
  facts: CaseAccountFacts;
  spending: SpendingNow | undefined;
  now: number;
  mayHideDetections: boolean;
}> = ({ entry, view, onViewChange, facts, spending, now, mayHideDetections }) => {
  const toReview = entry.detections.filter(row => !row.verdict).length;
  const testId = `detection-case-${entry.id}`;
  const panelId = `${testId}-panel`;
  const Chevron = view ? ExpandMoreIcon : ChevronRightIcon;
  return (
    <Box sx={pinnedToView} data-testid={testId}>
      <Stack
        direction="row"
        gap={1.5}
        alignItems="flex-start"
        sx={{ ...ruled, px: 2, py: 1.75, bgcolor: 'admin.surfaceSubtle' }}
      >
        <Chevron aria-hidden sx={{ ...muted, fontSize: '1.25rem', flexShrink: 0 }} />
        <Box sx={{ flex: 1, minWidth: 0 }}>
          <Stack direction="row" gap={1} alignItems="center" flexWrap="wrap">
            <Typography
              component="h2"
              level="title-sm"
              fontWeight={600}
              sx={{ color: 'admin.ink', fontSize: '0.9375rem' }}
            >
              {countOf(entry.accounts.length, 'linked account')}
            </Typography>
            <StatusChip
              tone={toReview > 0 ? 'warn' : 'neutral'}
              label={toReview > 0 ? `${toReview.toLocaleString()} to review` : 'All reviewed'}
              data-testid={`${testId}-status`}
            />
            {spending && <SpendingNowChip spending={spending} testId={`${testId}-spending-now`} />}
          </Stack>
          <Typography level="body-xs" sx={{ ...muted, mt: 0.5, whiteSpace: 'normal' }} data-testid={`${testId}-meta`}>
            {caseMetaText(entry, facts, now, mayHideDetections)}
          </Typography>
        </Box>
        <Button
          size="sm"
          variant="outlined"
          color="neutral"
          aria-expanded={!!view}
          aria-controls={panelId}
          onClick={() => onViewChange(view ? undefined : OPENED_CASE)}
          data-testid={`${testId}-toggle-btn`}
          sx={{
            ...adminFocus,
            flexShrink: 0,
            // The admin skin strips the outline from buttons in table rows; this one heads a group, not a row.
            '&&&': {
              borderColor: 'admin.borderStrong',
              bgcolor: 'admin.surface',
              '&:hover': { bgcolor: 'admin.hover' },
              [NARROW]: { minHeight: '2.75rem' },
            },
          }}
        >
          {view ? 'Hide accounts' : 'Show accounts'}
        </Button>
      </Stack>
      <Box id={panelId} hidden={!view}>
        {view && (
          <>
            <CaseHeading>{`Accounts in this case (${entry.accounts.length.toLocaleString()})`}</CaseHeading>
            <AccountList
              label="Accounts in this case"
              links={entry.accounts}
              showAll={view.allAccounts}
              onShowAll={() => onViewChange({ ...view, allAccounts: true })}
              whyLinked={link => coreLinkText(link, entry.detections.length)}
              facts={facts}
              now={now}
              testId={`${testId}-accounts`}
            />
            {entry.otherAccounts.length > 0 && (
              <>
                <CaseHeading note="Named in a detection here, but not linked strongly enough. Don't treat as abuse without checking.">
                  {`Not in this case (${entry.otherAccounts.length.toLocaleString()})`}
                </CaseHeading>
                <AccountList
                  label="Not in this case"
                  links={entry.otherAccounts}
                  showAll={view.allOtherAccounts}
                  onShowAll={() => onViewChange({ ...view, allOtherAccounts: true })}
                  whyLinked={weakLinkText}
                  facts={facts}
                  now={now}
                  testId={`${testId}-other-accounts`}
                />
              </>
            )}
            <CaseHeading>{`Detections (${entry.detections.length.toLocaleString()})`}</CaseHeading>
          </>
        )}
      </Box>
    </Box>
  );
};

/**
 * One case as a table group: a header that opens to its accounts, over the case's own detection rows.
 * `rows` are those detections in table order.
 */
export const detectionCaseGroup = ({
  entry,
  rows,
  view,
  onViewChange,
  ...header
}: {
  entry: DetectionCaseRow;
  rows: readonly ShadowDetectionRow[];
  view: CaseView | undefined;
  onViewChange: (view: CaseView | undefined) => void;
  facts: CaseAccountFacts;
  spending: SpendingNow | undefined;
  now: number;
  mayHideDetections: boolean;
}): DataTableGroup => {
  const shownRows = !view ? 0 : view.allDetections ? rows.length : Math.min(CASE_PREVIEW_COUNT, rows.length);
  const hiddenCount = rows.length - shownRows;
  const showAll = (event: MouseEvent<HTMLElement>) => {
    const body = event.currentTarget.closest('tbody');
    if (view) flushSync(() => onViewChange({ ...view, allDetections: true }));
    // The button goes away, so focus moves on to the first detection it revealed.
    body?.querySelector<HTMLElement>(`tr[data-row-id="${rows[shownRows].id}"]`)?.focus();
  };
  return {
    id: `case-${entry.id}`,
    rowIds: rows.map(row => row.id),
    shownRows,
    header: <CaseHeader entry={entry} view={view} onViewChange={onViewChange} {...header} />,
    footer:
      view && hiddenCount > 0 ? (
        <Box sx={{ ...pinnedToView, ...indent, py: 0.75 }}>
          <ShowMoreButton
            hiddenCount={hiddenCount}
            onClick={showAll}
            testId={`detection-case-${entry.id}-detections-show-more-btn`}
          />
        </Box>
      ) : undefined,
  };
};
