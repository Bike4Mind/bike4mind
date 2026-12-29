import React from 'react';
import { Box, Chip, List, ListItem, Stack, Tooltip, Typography } from '@mui/joy';
import { Link } from '@tanstack/react-router';
import {
  type DetectionCaseAction,
  type DetectionCaseBrief,
  type DetectionCaseConclusion,
  type DetectionCaseExclusion,
  type DetectionCaseExclusionReason,
  type DetectionCaseMember,
} from '@bike4mind/common';
import type { AdminStatusTone } from '@client/app/utils/themes/admin';
import type { DetectionCaseAccountRow } from '@client/app/hooks/data/shadowDetections';
import { DataTable, StatusChip, formatUtc, relativeTime, type AdminReasonDraft, type DataColumn } from './shared';
import { DetectionCaseUsageSummary, formatCaseCredits } from './DetectionCaseUsage';

/**
 * The deterministic case brief on the Detections page (built server-side by
 * packages/server-utils/src/security/detectionCaseBrief/caseBrief.ts): a chip and one line per row, and
 * a section at the top of the review dialog with the reasons, every account in the case and the
 * recommended verdict and next step. Nothing here acts on an account; the review dialog may pass an
 * `action` (DetectionCaseBriefAction.tsx) that does, behind its own dry run and confirmation.
 */

export const CONCLUSION_DISPLAY: Record<DetectionCaseConclusion, { label: string; tone: AdminStatusTone }> = {
  likely_abuse: { label: 'Likely abuse', tone: 'bad' },
  likely_legitimate: { label: 'Likely legitimate', tone: 'good' },
  needs_review: { label: 'Needs review', tone: 'warn' },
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

/** The active accounts a likely-abuse brief leaves out of its recommended action; none otherwise. */
export const excludedFromAction = (brief: DetectionCaseBrief): readonly DetectionCaseExclusion[] =>
  brief.conclusion === 'likely_abuse' ? brief.excludedFromAction : [];

/** "2 accounts", or "2 of 6 active accounts" when the brief leaves active accounts out. */
const coveredText = (covered: number, excluded: number) => {
  if (excluded === 0) return accountsText(covered);
  const active = covered + excluded;
  return `${covered.toLocaleString()} of ${active.toLocaleString()} active account${active === 1 ? '' : 's'}`;
};

const actionText = (action: DetectionCaseAction, excluded: number): string => {
  switch (action.kind) {
    case 'suspend':
      return `suspend ${coveredText(action.userIds.length, excluded)}`;
    case 'block_domain':
      return `block ${action.domain} and suspend ${excluded === 0 ? 'its ' : ''}${coveredText(action.userIds.length, excluded)}`;
    case 'none':
      return excluded === 0 ? 'no account action' : `no account action; ${accountsText(excluded)} still active`;
  }
};

/**
 * "Recommended: Confirmed abuse -> suspend 2 of 6 active accounts", or how to proceed when no verdict is
 * suggested. The count always shows the active accounts left out, which the section lists with reasons.
 */
export const recommendationText = (brief: DetectionCaseBrief): string =>
  brief.recommendedVerdict === null
    ? 'Recommended: review the accounts below before grading'
    : `Recommended: ${VERDICT_LABELS[brief.recommendedVerdict]} -> ${actionText(brief.recommendedAction, excludedFromAction(brief).length)}`;

/** The brief's next step in one line, for a row in the list. */
export const suggestionText = (brief: DetectionCaseBrief, accountCount: number): string => {
  if (brief.recommendedVerdict === null)
    return `Suggested: check the ${accountCount === 1 ? 'account' : 'accounts'} before deciding`;
  const action = actionText(brief.recommendedAction, excludedFromAction(brief).length);
  if (brief.recommendedVerdict === 'legitimate_human') return `Suggested: mark as legitimate, ${action}`;
  return brief.recommendedAction.kind === 'none'
    ? `Suggested: mark as confirmed abuse, ${action}`
    : `Suggested: ${action}`;
};

export const EXCLUSION_REASON_TEXT: Record<DetectionCaseExclusionReason, string> = {
  not_device_linked: 'Not on the shared device; in this case by signup network or timing only',
  no_own_evidence: 'On the shared device, but no farming marker of its own and its grant is not drained',
  not_on_throwaway_domain: 'Not on the throwaway domain; in this case by another link only',
  throwaway_domain_only: 'On a throwaway domain, but its accounts have nothing else in common',
  not_in_qualifying_group: 'In this case, but not among the accounts this conclusion rests on',
};

const PREFILL_REASON_COUNT = 3;
/** Short enough to show whole in the reason field and in its "Recorded in the audit log as" line. */
export const PREFILL_REASON_MAX_LENGTH = 200;

/**
 * The reason a brief's account action records, and the verdict dialog re-seeds when that action leaves
 * a detection ungraded: its conclusion and up to its top three reasons, dropping trailing reasons that
 * would push it past PREFILL_REASON_MAX_LENGTH.
 */
export const caseBriefReason = (brief: DetectionCaseBrief): AdminReasonDraft => {
  const head = `Case brief: ${CONCLUSION_DISPLAY[brief.conclusion].label}.`;
  const compose = (texts: readonly string[]) => (texts.length > 0 ? `${head} ${texts.join('; ')}.` : head);
  const texts = brief.reasons.slice(0, PREFILL_REASON_COUNT).map(reason => reason.text);
  while (texts.length > 1 && compose(texts).length > PREFILL_REASON_MAX_LENGTH) texts.pop();
  return { preset: null, note: compose(texts).slice(0, PREFILL_REASON_MAX_LENGTH) };
};

export const CaseBriefChip: React.FC<{ brief: DetectionCaseBrief; testId: string }> = ({ brief, testId }) => (
  <StatusChip
    tone={CONCLUSION_DISPLAY[brief.conclusion].tone}
    label={CONCLUSION_DISPLAY[brief.conclusion].label}
    data-testid={testId}
  />
);

/**
 * Why a row was flagged: the brief's headline (the detector's summary without a brief or for a lone account),
 * its conclusion, and the next step until reviewed.
 */
export const FlagReason: React.FC<{
  rowId: string;
  brief: DetectionCaseBrief | undefined;
  summary: string;
  accountCount: number;
  /** Nothing is left to decide, so there is no next step to suggest. */
  reviewed: boolean;
}> = ({ rowId, brief, summary, accountCount, reviewed }) => (
  <Stack gap={0.375} sx={{ minWidth: 0 }} data-testid={`shadow-detection-reason-${rowId}`}>
    <Typography level="body-sm" sx={{ color: 'admin.ink', overflowWrap: 'anywhere' }}>
      {/* A lone account's headline is the same on every such row; the detector's summary is what differs. */}
      {!brief || brief.reasons.some(reason => reason.key === 'single_account') ? summary : brief.headline}
    </Typography>
    {brief && (
      <Stack direction="row" columnGap={1} rowGap={0.5} alignItems="center" flexWrap="wrap">
        <CaseBriefChip brief={brief} testId={`detection-case-brief-chip-${rowId}`} />
        {!reviewed && (
          <Typography level="body-xs" sx={{ color: 'admin.inkMuted' }}>
            {suggestionText(brief, accountCount)}
          </Typography>
        )}
      </Stack>
    )}
  </Stack>
);

type CaseAccountLine = { member: DetectionCaseMember; account: DetectionCaseAccountRow | undefined };

const Dash: React.FC = () => <Typography sx={muted}>-</Typography>;

const credits = (value: number) => Math.round(value).toLocaleString();

/**
 * A masked address that never truncates, since the mask and the domain (disposable, alias, shared company
 * domain) are both evidence: it wraps before the `@`, then inside a domain wider than the cell.
 */
const MaskedAddress: React.FC<{ value: string; userId: string }> = ({ value, userId }) => {
  const at = value.lastIndexOf('@');
  const local = at > 0 ? value.slice(0, at) : value;
  const domain = at > 0 ? value.slice(at) : '';
  return (
    <Box component="span" sx={{ display: 'inline-flex', flexWrap: 'wrap' }}>
      <Box component="span">{local}</Box>
      {domain && (
        <Box
          component="span"
          sx={{ minWidth: 0, overflowWrap: 'anywhere' }}
          data-testid={`detection-case-brief-domain-${userId}`}
        >
          {domain}
        </Box>
      )}
    </Box>
  );
};

const caseAccountColumns = (now: number): readonly DataColumn<CaseAccountLine>[] => [
  {
    // Stacked lines, none truncated: the username is evidence too (keyboard-mash, generated).
    id: 'account',
    label: 'Account',
    wrap: true,
    render: ({ member, account }) => (
      <Stack gap={0.25} sx={{ py: 0.5, alignItems: 'flex-start' }}>
        <Link
          to="/admin/users/$userId"
          params={{ userId: member.userId }}
          data-testid={`detection-case-brief-user-link-${member.userId}`}
          title={account?.maskedEmail ?? member.userId}
          style={{ textDecoration: 'none' }}
        >
          <Typography level="body-sm" component="span" sx={{ color: 'admin.link' }}>
            <MaskedAddress value={account?.maskedEmail ?? member.userId} userId={member.userId} />
          </Typography>
        </Link>
        {(account?.username || member.role === 'peer') && (
          <Typography level="body-xs" sx={muted}>
            {[account?.username, member.role === 'peer' ? 'Same IP, same window' : null].filter(Boolean).join(' / ')}
          </Typography>
        )}
        {member.sharesDevice && (
          <Chip size="sm" variant="soft" data-testid={`detection-case-brief-shared-device-${member.userId}`}>
            Shared device
          </Chip>
        )}
      </Stack>
    ),
  },
  {
    // The gap to the nearest other signup sits under the time, so the table fits the dialog unscrolled.
    id: 'signedUp',
    label: 'Signed up',
    width: '6.5rem',
    wrap: true,
    render: ({ member, account }) => {
      if (!account?.signedUpAt) return <Dash />;
      const date = new Date(account.signedUpAt);
      return (
        <Stack>
          <Tooltip title={formatUtc(date)}>
            <Typography component="time" dateTime={date.toISOString()} tabIndex={0} level="body-sm">
              {relativeTime(date, now)}
            </Typography>
          </Tooltip>
          {member.gapMinutes !== null && (
            <Typography
              level="body-xs"
              noWrap
              sx={muted}
              title="Minutes to the nearest other signup in this case"
              data-testid={`detection-case-brief-gap-${member.userId}`}
            >
              +{member.gapMinutes.toLocaleString()} min
            </Typography>
          )}
        </Stack>
      );
    },
  },
  {
    id: 'spent',
    label: 'Spent 30d',
    numeric: true,
    wrapHeader: true,
    width: '5.5rem',
    render: ({ account }) =>
      account ? (
        <Stack data-testid={`detection-case-brief-spent-${account.userId}`}>
          <Typography level="body-sm">{formatCaseCredits(account.spent30d)}</Typography>
          {account.grantCredits ? (
            <Typography level="body-xs" sx={muted}>
              of {credits(account.grantCredits)}
            </Typography>
          ) : null}
        </Stack>
      ) : (
        <Dash />
      ),
  },
  {
    // Active key count sits under the status so the account column keeps the width.
    id: 'status',
    label: 'Status',
    width: '6.5rem',
    wrap: true,
    render: ({ account }) =>
      account ? (
        <Stack gap={0.25} sx={{ alignItems: 'flex-start' }}>
          <StatusChip tone={STATUS_DISPLAY[account.status].tone} label={STATUS_DISPLAY[account.status].label} />
          {account.activeApiKeys > 0 && (
            <Typography level="body-xs" sx={muted} data-testid={`detection-case-brief-keys-${account.userId}`}>
              {account.activeApiKeys.toLocaleString()} API {account.activeApiKeys === 1 ? 'key' : 'keys'}
            </Typography>
          )}
        </Stack>
      ) : (
        <Dash />
      ),
  },
];

const noop = () => undefined;

/** Each active account the recommended action leaves out, with why, so the count is never taken on trust. */
const ExcludedAccounts: React.FC<{
  exclusions: readonly DetectionCaseExclusion[];
  accounts: ReadonlyMap<string, DetectionCaseAccountRow>;
}> = ({ exclusions, accounts }) => {
  if (exclusions.length === 0) return null;
  return (
    <Stack gap={0.5} data-testid="detection-case-brief-excluded">
      <Typography level="body-sm" sx={{ color: 'admin.ink' }}>
        Left out of the recommendation ({accountsText(exclusions.length)} still active); review each on its user page:
      </Typography>
      <List marker="disc" size="sm" sx={{ py: 0, '--ListItem-minHeight': '1.5rem' }}>
        {exclusions.map(({ userId, reason }) => (
          <ListItem key={userId} data-testid={`detection-case-brief-excluded-${userId}`}>
            <Typography level="body-sm">
              <Link
                to="/admin/users/$userId"
                params={{ userId }}
                data-testid={`detection-case-brief-excluded-link-${userId}`}
                style={{ textDecoration: 'none' }}
              >
                <Typography component="span" sx={{ color: 'admin.link' }}>
                  {accounts.get(userId)?.maskedEmail ?? userId}
                </Typography>
              </Link>
              <Typography component="span" sx={muted}>
                {' - '}
                {EXCLUSION_REASON_TEXT[reason]}
              </Typography>
            </Typography>
          </ListItem>
        ))}
      </List>
    </Stack>
  );
};

/** The top of the review dialog: conclusion, reasons, every account in the case and the recommendation. */
export const DetectionCaseBriefSection: React.FC<{
  brief: DetectionCaseBrief;
  accounts: ReadonlyMap<string, DetectionCaseAccountRow>;
  now: number;
  /** Rendered under the recommendation when the admin can act on it from here. */
  action?: React.ReactNode;
}> = ({ brief, accounts, now, action }) => {
  const lines = brief.members.map(member => ({ member, account: accounts.get(member.userId) }));
  return (
    <Stack gap={1} data-testid="detection-case-brief">
      <Stack direction="row" gap={1} alignItems="center" flexWrap="wrap">
        <Typography level="title-sm">Case brief</Typography>
        <CaseBriefChip brief={brief} testId="detection-case-brief-conclusion" />
      </Stack>
      {brief.usage && <DetectionCaseUsageSummary usage={brief.usage} memberCount={brief.members.length} now={now} />}
      <List
        marker="disc"
        size="sm"
        sx={{ py: 0, '--ListItem-minHeight': '1.5rem' }}
        data-testid="detection-case-brief-reasons"
      >
        {brief.reasons.map(reason => (
          <ListItem key={reason.key} data-testid={`detection-case-brief-reason-${reason.key}`}>
            <Typography level="body-sm">{reason.text}</Typography>
          </ListItem>
        ))}
      </List>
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
          minWidth="28rem"
        />
      )}
      <Typography level="body-sm" sx={{ color: 'admin.ink' }} data-testid="detection-case-brief-recommendation">
        {recommendationText(brief)}
      </Typography>
      <ExcludedAccounts exclusions={excludedFromAction(brief)} accounts={accounts} />
      {action}
      <Typography level="body-xs" sx={muted}>
        {action
          ? 'A rules-based summary of the evidence; review before acting. Recording a verdict below changes nothing on the accounts.'
          : 'A rules-based summary of the evidence; review before acting. Grading changes nothing on the accounts: suspend from each user page. Suspending with an abuse reason also grades its open detections.'}
      </Typography>
    </Stack>
  );
};
