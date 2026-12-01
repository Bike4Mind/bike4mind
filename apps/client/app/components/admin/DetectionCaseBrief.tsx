import React from 'react';
import { Stack, Tooltip, Typography } from '@mui/joy';
import { Link } from '@tanstack/react-router';
import {
  ADMIN_ACTION_REASON_MAX_LENGTH,
  type DetectionCaseAction,
  type DetectionCaseBrief,
  type DetectionCaseConclusion,
  type DetectionCaseMember,
} from '@bike4mind/common';
import type { AdminStatusTone } from '@client/app/utils/themes/admin';
import type { DetectionCaseAccountRow } from '@client/app/hooks/data/shadowDetections';
import { DataTable, StatusChip, formatUtc, relativeTime, type AdminReasonDraft, type DataColumn } from './shared';

/**
 * The deterministic case brief on the Detections page (built server-side by
 * packages/server-utils/src/security/detectionCaseBrief/caseBrief.ts): a chip and one line per row, and
 * a section at the top of the review dialog with the reasons, every account in the case and the
 * recommended verdict and next step. Recommendations only: nothing here acts on an account.
 */

export const CONCLUSION_DISPLAY: Record<DetectionCaseConclusion, { label: string; tone: AdminStatusTone }> = {
  likely_abuse: { label: 'Likely abuse', tone: 'bad' },
  likely_legitimate: { label: 'Likely legitimate', tone: 'good' },
  needs_review: { label: 'Needs a look', tone: 'warn' },
};

const VERDICT_LABELS: Record<NonNullable<DetectionCaseBrief['recommendedVerdict']>, string> = {
  confirmed_abuse: 'Confirmed abuse',
  legitimate_human: 'Legitimate human',
};

const STATUS_DISPLAY: Record<DetectionCaseAccountRow['status'], { label: string; tone: AdminStatusTone }> = {
  active: { label: 'Active', tone: 'good' },
  suspended: { label: 'Suspended', tone: 'bad' },
  deleted: { label: 'Deleted', tone: 'neutral' },
  missing: { label: 'Missing', tone: 'neutral' },
};

const muted = { color: 'admin.inkMuted' } as const;

const accountsText = (count: number) => `${count.toLocaleString()} account${count === 1 ? '' : 's'}`;

const actionText = (action: DetectionCaseAction): string => {
  switch (action.kind) {
    case 'suspend':
      return `suspend ${accountsText(action.userIds.length)}`;
    case 'block_domain':
      return `block ${action.domain} and suspend its ${accountsText(action.userIds.length)}`;
    case 'none':
      return 'no account action';
  }
};

/** "Recommended: Confirmed abuse -> suspend 2 accounts", or how to proceed when no verdict is suggested. */
export const recommendationText = (brief: DetectionCaseBrief): string =>
  brief.recommendedVerdict === null
    ? 'Recommended: review the accounts below before grading'
    : `Recommended: ${VERDICT_LABELS[brief.recommendedVerdict]} -> ${actionText(brief.recommendedAction)}`;

/** The reason a brief prefills: its conclusion and reasons, within the shared reason maximum. */
export const caseBriefReason = (brief: DetectionCaseBrief): AdminReasonDraft => ({
  preset: null,
  note: `Case brief: ${CONCLUSION_DISPLAY[brief.conclusion].label}. ${brief.reasons.map(reason => reason.text).join('; ')}.`.slice(
    0,
    ADMIN_ACTION_REASON_MAX_LENGTH
  ),
});

export const CaseBriefChip: React.FC<{ brief: DetectionCaseBrief; testId: string }> = ({ brief, testId }) => (
  <StatusChip
    tone={CONCLUSION_DISPLAY[brief.conclusion].tone}
    label={CONCLUSION_DISPLAY[brief.conclusion].label}
    data-testid={testId}
  />
);

/** The row's Summary cell: the brief's chip and line, with the detector's own summary under it. */
export const CaseBriefSummary: React.FC<{ rowId: string; brief: DetectionCaseBrief | undefined; summary: string }> = ({
  rowId,
  brief,
  summary,
}) => (
  <Stack gap={0.5} sx={{ minWidth: 0 }}>
    {brief && (
      <Stack
        direction="row"
        gap={1}
        alignItems="center"
        flexWrap="wrap"
        data-testid={`detection-case-brief-row-${rowId}`}
      >
        <CaseBriefChip brief={brief} testId={`detection-case-brief-chip-${rowId}`} />
        <Typography level="body-sm" sx={{ color: 'admin.ink', overflowWrap: 'anywhere' }}>
          {brief.headline}
        </Typography>
      </Stack>
    )}
    <Typography
      level={brief ? 'body-xs' : 'body-sm'}
      sx={{ color: brief ? 'admin.inkMuted' : 'admin.ink', overflowWrap: 'anywhere' }}
    >
      {summary}
    </Typography>
  </Stack>
);

type CaseAccountLine = { member: DetectionCaseMember; account: DetectionCaseAccountRow | undefined };

const Dash: React.FC = () => <Typography sx={muted}>-</Typography>;

const credits = (value: number) => Math.round(value).toLocaleString();

const caseAccountColumns = (now: number): readonly DataColumn<CaseAccountLine>[] => [
  {
    id: 'account',
    label: 'Account',
    wrap: true,
    render: ({ member, account }) => (
      <Stack sx={{ minWidth: 0 }}>
        <Link
          to="/admin/users/$userId"
          params={{ userId: member.userId }}
          data-testid={`detection-case-brief-user-link-${member.userId}`}
          style={{ textDecoration: 'none' }}
        >
          <Typography level="body-sm" sx={{ color: 'admin.link', overflowWrap: 'anywhere' }}>
            {account?.email ?? account?.maskedEmail ?? member.userId}
          </Typography>
        </Link>
        <Typography level="body-xs" sx={muted}>
          {[
            account?.username,
            member.role === 'peer' ? 'Same IP, same window' : null,
            member.sharesDevice ? 'Shared device' : null,
          ]
            .filter(Boolean)
            .join(' / ')}
        </Typography>
      </Stack>
    ),
  },
  {
    id: 'signedUp',
    label: 'Signed up',
    width: '7rem',
    render: ({ account }) => {
      if (!account?.signedUpAt) return <Dash />;
      const date = new Date(account.signedUpAt);
      return (
        <Tooltip title={formatUtc(date)}>
          <Typography component="time" dateTime={date.toISOString()} tabIndex={0} level="body-sm" noWrap>
            {relativeTime(date, now)}
          </Typography>
        </Tooltip>
      );
    },
  },
  {
    id: 'gap',
    label: 'Gap (min)',
    numeric: true,
    width: '5.5rem',
    render: ({ member }) => (member.gapMinutes === null ? <Dash /> : member.gapMinutes.toLocaleString()),
  },
  {
    id: 'spent',
    label: 'Spent 30d (credits)',
    numeric: true,
    width: '8.5rem',
    render: ({ account }) =>
      account ? (
        <span data-testid={`detection-case-brief-spent-${account.userId}`}>
          {credits(account.spent30d)}
          {account.grantCredits ? ` of ${credits(account.grantCredits)}` : ''}
        </span>
      ) : (
        <Dash />
      ),
  },
  {
    id: 'keys',
    label: 'API keys',
    numeric: true,
    width: '5rem',
    render: ({ account }) => (account ? account.activeApiKeys.toLocaleString() : <Dash />),
  },
  {
    id: 'status',
    label: 'Status',
    width: '7rem',
    render: ({ account }) =>
      account ? (
        <StatusChip tone={STATUS_DISPLAY[account.status].tone} label={STATUS_DISPLAY[account.status].label} />
      ) : (
        <Dash />
      ),
  },
];

const noop = () => undefined;

/** The top of the review dialog: conclusion, reasons, every account in the case and the recommendation. */
export const DetectionCaseBriefSection: React.FC<{
  brief: DetectionCaseBrief;
  accounts: ReadonlyMap<string, DetectionCaseAccountRow>;
  now: number;
}> = ({ brief, accounts, now }) => {
  const lines = brief.members.map(member => ({ member, account: accounts.get(member.userId) }));
  return (
    <Stack gap={1} data-testid="detection-case-brief">
      <Stack direction="row" gap={1} alignItems="center" flexWrap="wrap">
        <Typography level="title-sm">Case brief</Typography>
        <CaseBriefChip brief={brief} testId="detection-case-brief-conclusion" />
      </Stack>
      <Stack component="ul" gap={0.25} sx={{ m: 0, pl: 2.5 }} data-testid="detection-case-brief-reasons">
        {brief.reasons.map(reason => (
          <Typography
            key={reason.key}
            component="li"
            level="body-sm"
            data-testid={`detection-case-brief-reason-${reason.key}`}
          >
            {reason.text}
          </Typography>
        ))}
      </Stack>
      {lines.length > 0 && (
        <DataTable
          rows={lines}
          columns={caseAccountColumns(now)}
          getRowId={line => line.member.userId}
          label="Accounts in this case"
          onRetry={noop}
          pagination={false}
          testId="detection-case-brief-accounts"
          rowTestId={line => `detection-case-brief-account-${line.member.userId}`}
          minWidth="40rem"
        />
      )}
      <Typography level="body-sm" sx={{ color: 'admin.ink' }} data-testid="detection-case-brief-recommendation">
        {recommendationText(brief)}
      </Typography>
      <Typography level="body-xs" sx={muted}>
        A rules-based summary of the evidence; review before acting. Grading changes nothing on the accounts: suspend
        from each user page. Suspending with an abuse reason also grades its open detections.
      </Typography>
    </Stack>
  );
};
