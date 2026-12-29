import { ReviewGroupGrantsButton } from './shared/ReviewGroupGrantsButton';
import HelpOutlineIcon from '@mui/icons-material/HelpOutline';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import VisibilityOutlinedIcon from '@mui/icons-material/VisibilityOutlined';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  Box,
  Button,
  Checkbox,
  Dropdown,
  FormControl,
  FormLabel,
  Menu,
  MenuButton,
  MenuItem,
  Radio,
  RadioGroup,
  Stack,
  Tooltip,
  Typography,
} from '@mui/joy';
import { Link, useSearch } from '@tanstack/react-router';
import {
  SHADOW_DETECTION_LIST_LIMIT,
  groupDetectionCases,
  SHADOW_DETECTION_VERDICTS,
  isAutomationVerdict,
  SELF_ASSESSED_SHADOW_DETECTORS,
  SHADOW_DETECTORS,
  hasAdminPermission,
  shadowDetectionSignalTrip,
  type AccountCampaignIgnoredReason,
  type AccountCampaignRelationship,
  type DetectionCaseBrief,
  type ShadowDetectionAccount,
  type ShadowDetectionAction,
  type ShadowDetectionBurstPeers,
  type ShadowDetectionNetwork,
  type ShadowDetectionPayment,
  type ShadowDetectionSignal,
  type DetectionCaseConclusion,
  type ShadowDetectionSignalRule,
  type ShadowDetectionVerdict,
  type ShadowDetectionVerdictSource,
} from '@bike4mind/common';
import type { AdminStatusTone } from '@client/app/utils/themes/admin';
import { useUser } from '@client/app/contexts/UserContext';
import { canUseCampaignWatches } from '@client/app/hooks/data/campaignWatches';
import { useAiAdvisory, type AiAbuseAdvisoryRow } from '@client/app/hooks/data/aiAdvisory';
import {
  ACCEPTED_AI_REASON,
  AdminPermissionAction,
  AiSuggestion,
  ADMIN_REASON_PRESETS,
  ActionDialog,
  AdminPageHeader,
  BulkActionBar,
  DataTable,
  EMPTY_ADMIN_REASON,
  EmptyState,
  FilterBar,
  SegmentedControl,
  Kbd,
  StatusChip,
  ViewTabs,
  formatUtc,
  relativeTime,
  useAdminListUrlState,
  type AdminReasonDraft,
  type AdminSelection,
  type AiOverrideReason,
  type AiSuggestionData,
  type DataColumn,
  type DataTableGroup,
  type DataTablePhoneLayout,
  type DataTableRowShortcut,
} from './shared';
import { SameMailboxChip, sameMailboxCount } from './SameMailboxChip';
import { ADMIN_REGION_GAP, adminFocus } from './shared/adminStyles';
import {
  ALL_VERDICTS_FILTER,
  CAMPAIGN_WATCH_SEARCH_PARAM,
  SHADOW_DETECTION_SEARCH_KEYS,
  readShadowDetectionFilters,
  resolveDetectionsView,
  toListQuery,
  type VerdictFilter,
} from './shadowDetectionSearch';
import {
  useConfirmedStillActive,
  useShadowDetectionBulkVerdict,
  useShadowDetectionVerdict,
  useShadowDetections,
  type ShadowDetectionBulkVerdictResult,
  type CampaignGroupRow,
  type DetectionAccountActivityRow,
  type DetectionNonApiUsageRow,
  type DetectionCaseAccountRow,
  type ShadowDetectionRow,
} from '@client/app/hooks/data/shadowDetections';
import {
  ConfirmedStillActiveAlert,
  KeepActiveControl,
  KeepActiveDialog,
  type KeepActiveContext,
} from './ConfirmedStillActive';
import { AccountSpendLine } from './AccountSpendLine';
import {
  accountHeaderSpending,
  accountSpending,
  caseSpending,
  groupRowSpending,
  rowSpending,
  type SpendingNow,
  type SpentSinceDetection,
} from './SpendingNowChip';
import { ACCOUNT_STATUS_DISPLAY, UserLink, countOf } from './detectionAccountDisplay';
import {
  CASE_PREVIEW_COUNT,
  OPENED_CASE,
  detectionCaseGroup,
  lastSeen,
  totalCredits,
  type CaseAccountFacts,
  type CaseView,
  type DetectionCaseRow,
} from './DetectionCases';
import {
  DetectionBulkSuspendButton,
  DetectionBulkSuspendDialog,
  bulkSuspendNotice,
  bulkSuspendPlan,
  type BulkSuspendPlan,
} from './DetectionBulkSuspend';
import { ShadowDetectionAssessmentPanel } from './ShadowDetectionAssessmentPanel';
import { signupCorroborationText } from './signupCorroborationText';
import { DetectionCaseBriefSection, FlagReason, caseBriefReason } from './DetectionCaseBrief';
import { CreditsLeftCell, WhoCell } from './DetectionRowParts';
import { CaseBriefActionButton, CaseBriefActionDialog, caseBriefAccountAction } from './DetectionCaseBriefAction';
import type { UsersBulkActionOutcome } from './Users/List/UsersBulkActionDialog';
import { InterventionDecisionsPanel } from './InterventionHolds';
import { WatchAccountsButton } from './CampaignWatches/WatchAccountsButton';
import { CampaignWatchesPanel } from './CampaignWatches/CampaignWatchesPanel';
import { DetectionsFirstVisitSteps, DetectionsGuideDialog } from './DetectionsGuide';
import { DetectorAccuracyTable } from './DetectorAccuracyTable';
import { TermHelp, VERDICT_GUIDES } from './shadowDetectionExplainer';
import { VerdictEvalPanel } from './VerdictEvalPanel';
import { DETECTOR_LABELS } from './shadowDetectorLabels';
import { getErrorMessage } from '@client/app/utils/error';

const RELATIONSHIP_LABELS: Record<AccountCampaignRelationship, string> = {
  networkPrefix: 'Network',
  hostingAsn: 'Hosting network',
  mailDomain: 'Mail domain',
  fingerprint: 'Client fingerprint',
  lifecycle: 'Lifecycle timing',
};

const IGNORED_REASON_LABELS: Record<AccountCampaignIgnoredReason, string> = {
  common: 'common',
  personalMailProvider: 'personal mail provider',
};

const ACTION_DISPLAY: Record<ShadowDetectionAction, { label: string; tone: AdminStatusTone }> = {
  contain: { label: 'Contain', tone: 'neutral' },
  restrict: { label: 'Restrict', tone: 'neutral' },
  limit: { label: 'Limit spend', tone: 'neutral' },
  verify: { label: 'Require verification', tone: 'neutral' },
  suspend: { label: 'Suspend', tone: 'warn' },
  blockIp: { label: 'Block IP', tone: 'warn' },
  confirmHold: { label: 'Confirm hold', tone: 'neutral' },
  releaseHold: { label: 'Release hold', tone: 'neutral' },
  none: { label: 'None', tone: 'neutral' },
};

export const VERDICT_DISPLAY: Record<ShadowDetectionVerdict, { label: string; tone: AdminStatusTone }> = {
  confirmed_abuse: { label: 'Confirmed abuse', tone: 'bad' },
  legitimate_human: { label: 'Legitimate human use', tone: 'good' },
  legitimate_automation: { label: 'Legitimate automation', tone: 'good' },
  insufficient_evidence: { label: 'Insufficient evidence', tone: 'neutral' },
};

const VERDICT_FILTER_LABELS: Record<VerdictFilter, string> = {
  [ALL_VERDICTS_FILTER]: 'All verdicts',
  unreviewed: 'Unreviewed',
  automated: 'Graded by automation',
  confirmed_abuse: VERDICT_DISPLAY.confirmed_abuse.label,
  legitimate_human: VERDICT_DISPLAY.legitimate_human.label,
  legitimate_automation: VERDICT_DISPLAY.legitimate_automation.label,
  insufficient_evidence: VERDICT_DISPLAY.insufficient_evidence.label,
};

const VERDICT_SOURCE_ACTIONS: Record<Extract<ShadowDetectionVerdictSource, 'suspension' | 'reinstatement'>, string> = {
  suspension: 'suspended',
  reinstatement: 'reinstated',
};

type VerdictEntry = ShadowDetectionRow['verdicts'][number];
type ReviewerNames = ReadonlyMap<string, string | null>;

const latestVerdictEntry = (row: ShadowDetectionRow): VerdictEntry | null =>
  row.verdicts.reduce<VerdictEntry | null>(
    (latest, entry) => (!latest || entry.reviewedAt >= latest.reviewedAt ? entry : latest),
    null
  );

const reviewerLabel = (reviewers: ReviewerNames, reviewerId: string) =>
  reviewers.get(reviewerId) ?? `reviewer ${reviewerId}`;

const isAutomatic = (entry: VerdictEntry) =>
  entry.source === 'suspension' || entry.source === 'reinstatement' || entry.source === 'automation';

/** Who set a verdict: the reviewer, the automation grader, or the admin action that graded it automatically. */
const verdictAttribution = (entry: VerdictEntry, reviewers: ReviewerNames): string => {
  if (entry.source === 'automation') return 'Graded by automation';
  const name = reviewerLabel(reviewers, entry.reviewerId);
  if (entry.source === 'suspension' || entry.source === 'reinstatement') {
    return `Automatic: account ${VERDICT_SOURCE_ACTIONS[entry.source]} by ${name}`;
  }
  return `By ${name}`;
};

// Users shown per row before collapsing into "+N"; the verdict dialog links every one.
const VISIBLE_USER_IDS = 2;

/**
 * What the list response says beside the detections: each named account as it is now, the burst peers
 * of signupNetworkBurst rows, and for each row the other unreviewed listed detections naming one of its
 * accounts (so one verdict can settle them together), the display name of each verdict's reviewer,
 * each row's case brief with the facts of the accounts it covers, the current non-API usage of the
 * accounts on fastKeyFarming rows, the listed detections nested under
 * each account campaign (see nestUnderCampaigns), which its verdict can cascade to, and whether the list was cut to its limit.
 * `keepActive` comes from its own read: the confirmed detections' accounts that are still active.
 */
export type DetectionContext = {
  accounts: ReadonlyMap<string, ShadowDetectionAccount>;
  burstPeers: ReadonlyMap<string, ShadowDetectionBurstPeers>;
  related: ReadonlyMap<string, readonly ShadowDetectionRow[]>;
  reviewers: ReviewerNames;
  briefs: ReadonlyMap<string, DetectionCaseBrief>;
  caseAccounts: ReadonlyMap<string, DetectionCaseAccountRow>;
  activity: ReadonlyMap<string, DetectionAccountActivityRow>;
  nonApiUsage: ReadonlyMap<string, DetectionNonApiUsageRow>;
  /** Credits charged since an unreviewed detection, keyed by spendingNowKey; null when they could not be read. */
  spendingNow: ReadonlyMap<string, SpentSinceDetection> | null;
  campaignMembers: ReadonlyMap<string, readonly ShadowDetectionRow[]>;
  listTruncated: boolean;
  keepActive: KeepActiveContext;
  suspended: ReadonlySet<string>;
};

const EMPTY_RELATED: readonly ShadowDetectionRow[] = [];

const spendingNowKey = (detectionId: string, userId: string) => `${detectionId}:${userId}`;

const spendingOnRow = (row: ShadowDetectionRow, userId: string, context: DetectionContext) => {
  if (row.verdict || context.suspended.has(userId)) return undefined;
  return rowSpending(context.spendingNow && context.spendingNow.get(spendingNowKey(row.id, userId)));
};

/** The row's chip: its account's own spend, or how many of its accounts are spending. */
const detectionSpending = (row: ShadowDetectionRow, context: DetectionContext) => {
  const userIds = [...new Set(row.userIds)];
  if (row.verdict || userIds.length <= 1) return userIds[0] ? spendingOnRow(row, userIds[0], context) : undefined;
  const { spendingNow } = context;
  const spending = new Map(
    userIds.flatMap(userId => {
      const spent = spendingNow ? spendingNow.get(spendingNowKey(row.id, userId)) : null;
      return spent === undefined || (spent && spent.credits <= 0) ? [] : [[userId, spent] as const];
    })
  );
  const suspended = new Set(userIds.filter(userId => context.accounts.get(userId)?.status === 'suspended'));
  return groupRowSpending(userIds, spending, suspended);
};

/** The one account a row names, or undefined when it names none or several. */
const soleAccount = (row: ShadowDetectionRow): string | undefined => {
  const accounts = new Set(row.userIds);
  return accounts.size === 1 ? [...accounts][0] : undefined;
};

/**
 * Other unreviewed rows about the same single account, in list order. Only rows naming exactly one
 * account relate: a campaign row names every member, so relating through it would let any verdict
 * grade other accounts' detections. campaignCascade is the explicit, confirmed-abuse-only exception.
 */
export const relatedUnreviewed = (rows: readonly ShadowDetectionRow[]): Map<string, ShadowDetectionRow[]> => {
  const byUser = new Map<string, ShadowDetectionRow[]>();
  for (const row of rows) {
    const userId = soleAccount(row);
    if (row.verdict || !userId) continue;
    byUser.set(userId, [...(byUser.get(userId) ?? []), row]);
  }
  const related = new Map<string, ShadowDetectionRow[]>();
  for (const row of rows) {
    const userId = soleAccount(row);
    if (!userId) continue;
    const others = (byUser.get(userId) ?? []).filter(other => other.id !== row.id);
    if (others.length > 0) related.set(row.id, others);
  }
  return related;
};

/**
 * Account campaigns with the listed single-account detections about one of their members (direct or
 * transitive), in list order. A detection nests under the first listed campaign naming its account, a
 * campaign never nests under another, and a campaign with nothing nested is left out.
 */
export const nestUnderCampaigns = (
  rows: readonly ShadowDetectionRow[]
): { campaign: ShadowDetectionRow; members: ShadowDetectionRow[] }[] => {
  const campaigns = rows.filter(row => row.detector === 'accountCampaign' && row.group);
  const campaignOf = new Map<string, ShadowDetectionRow>();
  for (const campaign of campaigns) {
    for (const member of campaign.group?.members ?? []) {
      if (!campaignOf.has(member.userId)) campaignOf.set(member.userId, campaign);
    }
  }
  const members = new Map<string, ShadowDetectionRow[]>();
  for (const row of rows) {
    const userId = soleAccount(row);
    const campaign = row.detector === 'accountCampaign' || !userId ? undefined : campaignOf.get(userId);
    if (campaign) members.set(campaign.id, [...(members.get(campaign.id) ?? []), row]);
  }
  return campaigns.flatMap(campaign => {
    const nested = members.get(campaign.id);
    return nested ? [{ campaign, members: nested }] : [];
  });
};

/**
 * The open nested detections about a campaign's direct members: what recording confirmed abuse on the
 * campaign also grades. Transitive members are left out, since that link is never a reason on its own to act.
 */
export const campaignCascade = (
  campaign: ShadowDetectionRow,
  nested: readonly ShadowDetectionRow[]
): ShadowDetectionRow[] => {
  const direct = new Set(
    (campaign.group?.members ?? []).filter(member => member.membership === 'direct').map(member => member.userId)
  );
  return nested.filter(row => {
    const userId = soleAccount(row);
    return !row.verdict && !!userId && direct.has(userId);
  });
};

/**
 * Accounts named by two or more listed detections, each with its detections, in list order. A row
 * joins the first such account it names, so every row is in at most one group.
 */
export const groupByAccount = (
  rows: readonly ShadowDetectionRow[]
): { userId: string; rows: ShadowDetectionRow[] }[] => {
  const counts = new Map<string, number>();
  for (const row of rows) for (const userId of new Set(row.userIds)) counts.set(userId, (counts.get(userId) ?? 0) + 1);
  const groups = new Map<string, ShadowDetectionRow[]>();
  for (const row of rows) {
    const userId = row.userIds.find(id => (counts.get(id) ?? 0) > 1);
    if (userId) groups.set(userId, [...(groups.get(userId) ?? []), row]);
  }
  return [...groups.entries()]
    .filter(([, members]) => members.length > 1)
    .map(([userId, members]) => ({ userId, rows: members }));
};

/** The account's own facts; its balance and activity are AccountSpendLine's. */
export const formatAccountFacts = (account: ShadowDetectionAccount): string =>
  [
    account.signupMethod,
    account.activeApiKeys > 0
      ? `${account.activeApiKeys.toLocaleString()} API ${account.activeApiKeys === 1 ? 'key' : 'keys'}`
      : null,
  ]
    .filter((part): part is string => !!part)
    .join(' / ');

const muted = { color: 'admin.inkMuted' } as const;

const Dash: React.FC = () => <Typography sx={muted}>-</Typography>;

const Time: React.FC<{ iso: string; now: number }> = ({ iso, now }) => {
  const date = new Date(iso);
  return (
    <Tooltip title={formatUtc(date)}>
      <Typography component="time" dateTime={date.toISOString()} tabIndex={0} level="body-sm" noWrap>
        {relativeTime(date, now)}
      </Typography>
    </Tooltip>
  );
};

export const formatNetwork = (network: ShadowDetectionNetwork): string =>
  [
    network.ip,
    network.asnOrg ?? (network.asn !== null ? `AS${network.asn}` : null),
    network.country,
    network.hosting === null ? null : network.hosting ? 'Hosting' : 'Not hosting',
  ]
    .filter((part): part is string => !!part)
    .join(' / ');

/** The payment in the Stripe Dashboard it was taken in; test-mode payments live under /test. */
export const stripePaymentUrl = (payment: Pick<ShadowDetectionPayment, 'paymentIntentId' | 'livemode'>): string =>
  `https://dashboard.stripe.com${payment.livemode ? '' : '/test'}/payments/${encodeURIComponent(payment.paymentIntentId)}`;

const currencyDecimals = (currency: string): number => {
  try {
    return new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ?? 2;
  } catch {
    return 2;
  }
};

export const formatPaymentAmount = (payment: Pick<ShadowDetectionPayment, 'amount' | 'currency'>): string => {
  if (payment.amount === null || !payment.currency) return 'Unknown amount';
  const decimals = currencyDecimals(payment.currency);
  return `${(payment.amount / 10 ** decimals).toFixed(decimals)} ${payment.currency.toUpperCase()}`;
};

const StripePaymentLink: React.FC<{ payment: ShadowDetectionPayment; testId: string }> = ({ payment, testId }) => (
  <Typography
    component="a"
    href={stripePaymentUrl(payment)}
    target="_blank"
    rel="noopener noreferrer"
    level="body-xs"
    fontFamily="code"
    data-testid={testId}
    sx={{ color: 'admin.link', textDecoration: 'none', overflowWrap: 'anywhere' }}
  >
    {payment.paymentIntentId}
  </Typography>
);

const PaymentEvidence: React.FC<{ payment: ShadowDetectionPayment }> = ({ payment }) => (
  <Stack gap={0.25} data-testid="shadow-detection-dialog-payment" sx={{ minWidth: 0 }}>
    <Typography level="body-xs" sx={muted}>
      Payment
    </Typography>
    <Typography level="body-sm">
      {`${payment.kind} payment ${payment.outcome}, ${formatPaymentAmount(payment)}`}
      {payment.riskLevel ? `, Radar risk ${payment.riskLevel}` : ''}
    </Typography>
    <StripePaymentLink payment={payment} testId="shadow-detection-dialog-stripe-link" />
    {!payment.livemode && (
      <Typography level="body-xs" sx={muted}>
        Stripe test mode
      </Typography>
    )}
  </Stack>
);

type AccountLineContext = Pick<DetectionContext, 'accounts' | 'caseAccounts' | 'activity'>;

/**
 * An account link with its status, signup method and active API key count as they are now, and under it
 * its balance, spend, key use and signup grant (AccountSpendLine).
 */
const AccountLine: React.FC<{
  userId: string;
  context: AccountLineContext;
  linkTestId: string;
  testId: string;
  spending?: SpendingNow;
}> = ({ userId, context, linkTestId, testId, spending }) => {
  const account = context.accounts.get(userId);
  return (
    <Stack gap={0.125} sx={{ minWidth: 0 }} data-testid={testId}>
      <Stack direction="row" gap={0.75} alignItems="center" flexWrap="wrap" sx={{ minWidth: 0 }}>
        <UserLink userId={userId} testId={linkTestId} />
        {account && (
          <StatusChip
            tone={ACCOUNT_STATUS_DISPLAY[account.status].tone}
            label={ACCOUNT_STATUS_DISPLAY[account.status].label}
            data-testid={`${testId}-status`}
          />
        )}
        {account && formatAccountFacts(account) && (
          <Typography level="body-xs" noWrap sx={muted} data-testid={`${testId}-facts`}>
            {formatAccountFacts(account)}
          </Typography>
        )}
      </Stack>
      {account && (
        <AccountSpendLine
          balance={account.currentCredits}
          spent30d={context.caseAccounts.get(userId)?.spent30d}
          activity={context.activity.get(userId)}
          spending={spending}
          testId={`${testId}-spend`}
        />
      )}
    </Stack>
  );
};

// A truncated scan can come back with no peer ids and still mean more signups exist, so it still shows.
const hasBurstPeers = (peers: ShadowDetectionBurstPeers | undefined): peers is ShadowDetectionBurstPeers =>
  !!peers && (peers.userIds.length > 0 || peers.truncated);

const peerCount = (peers: ShadowDetectionBurstPeers) =>
  `${peers.userIds.length.toLocaleString()}${peers.truncated ? '+' : ''}`;

/** The burst's other signups, collapsed after VISIBLE_USER_IDS; the dialog lists them all. */
const BurstPeersSummary: React.FC<{ rowId: string; peers: ShadowDetectionBurstPeers }> = ({ rowId, peers }) => {
  const hidden = peers.userIds.slice(VISIBLE_USER_IDS);
  return (
    <Stack gap={0.25} sx={{ minWidth: 0 }} data-testid={`shadow-detection-burst-peers-${rowId}`}>
      <Typography level="body-xs" sx={muted}>
        Same IP, same window: {peerCount(peers)} other{' '}
        {peers.userIds.length === 1 && !peers.truncated ? 'account' : 'accounts'}
      </Typography>
      {peers.userIds.slice(0, VISIBLE_USER_IDS).map(userId => (
        <UserLink key={userId} userId={userId} testId={`shadow-detection-burst-peer-link-${rowId}-${userId}`} />
      ))}
      {hidden.length > 0 && (
        <Tooltip title={hidden.join(', ')}>
          <Typography level="body-xs" tabIndex={0} sx={muted}>
            +{hidden.length.toLocaleString()} more
          </Typography>
        </Tooltip>
      )}
    </Stack>
  );
};

const RowAccounts: React.FC<{ row: ShadowDetectionRow; context: DetectionContext }> = ({ row, context }) => {
  const hidden = row.userIds.slice(VISIBLE_USER_IDS);
  // A sole account's spending is already on the row, under Credits left.
  const showSpending = row.userIds.length > 1;
  return (
    <Stack gap={0.5} sx={{ minWidth: 0 }}>
      {row.userIds.slice(0, VISIBLE_USER_IDS).map(userId => (
        <AccountLine
          key={userId}
          userId={userId}
          context={context}
          linkTestId={`shadow-detection-user-link-${row.id}-${userId}`}
          testId={`shadow-detection-account-${row.id}-${userId}`}
          spending={showSpending ? spendingOnRow(row, userId, context) : undefined}
        />
      ))}
      {hidden.length > 0 && (
        <Tooltip title={hidden.join(', ')}>
          <Typography level="body-xs" tabIndex={0} sx={muted}>
            +{hidden.length.toLocaleString()} more
          </Typography>
        </Tooltip>
      )}
    </Stack>
  );
};

const DetailItem: React.FC<{ label: React.ReactNode; wide?: boolean; children: React.ReactNode }> = ({
  label,
  wide = false,
  children,
}) => (
  <Box sx={{ minWidth: 0, gridColumn: wide ? '1 / -1' : undefined }}>
    <Typography component="dt" level="body-xs" sx={muted}>
      {label}
    </Typography>
    <Box component="dd" sx={{ m: 0, mt: 0.25, minWidth: 0, fontSize: 'sm', overflowWrap: 'anywhere' }}>
      {children}
    </Box>
  </Box>
);

const rowPanelId = (row: ShadowDetectionRow) => `shadow-detection-details-${row.id}`;

/** Everything the list knows about a detection beyond its row, opened under it. */
const DetectionRowDetails: React.FC<{ row: ShadowDetectionRow; context: DetectionContext; now: number }> = ({
  row,
  context,
  now,
}) => {
  const related = context.related.get(row.id) ?? EMPTY_RELATED;
  const peers = context.burstPeers.get(row.id);
  const sameMailbox = sameMailboxCount(row.userIds, context.accounts);
  const corroboration = signupCorroborationText(row);
  return (
    <Box
      component="dl"
      id={rowPanelId(row)}
      data-testid={rowPanelId(row)}
      sx={{
        m: 0,
        py: 2,
        pr: 2,
        pl: 11,
        display: 'grid',
        gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
        columnGap: 3,
        rowGap: 1.5,
        bgcolor: 'admin.surfaceSubtle',
        whiteSpace: 'normal',
        '@container (max-width: 40rem)': { pl: 2, gridTemplateColumns: 'repeat(2, minmax(0, 1fr))' },
      }}
    >
      <DetailItem label="What the detector saw" wide>
        <Typography level="body-sm">{row.summary}</Typography>
        <NonApiUsageNow row={row} context={context} testId={`shadow-detection-non-api-usage-${row.id}`} />
        {corroboration && (
          <Typography
            level="body-xs"
            sx={{ color: 'admin.ink' }}
            data-testid={`shadow-detection-corroboration-${row.id}`}
          >
            {corroboration}
          </Typography>
        )}
      </DetailItem>
      {row.userIds.length > 0 && (
        <DetailItem label={row.userIds.length === 1 ? 'Account' : 'Accounts'} wide>
          <RowAccounts row={row} context={context} />
        </DetailItem>
      )}
      <DetailItem label="Detector">
        {DETECTOR_LABELS[row.detector]}, rules version {row.policyVersion}
      </DetailItem>
      <DetailItem label="Detected">
        <Time iso={row.detectedAt} now={now} />
      </DetailItem>
      <DetailItem
        label={
          <Stack component="span" direction="row" alignItems="center" sx={{ '& button': { my: -1 } }}>
            Suggested response
            <TermHelp term="would" />
          </Stack>
        }
      >
        <StatusChip
          tone={ACTION_DISPLAY[row.wouldAction].tone}
          label={ACTION_DISPLAY[row.wouldAction].label}
          data-testid={`shadow-detection-action-${row.id}`}
        />
      </DetailItem>
      {row.network && <DetailItem label="Network">{formatNetwork(row.network)}</DetailItem>}
      {row.payment && (
        <DetailItem label="Payment in Stripe">
          <StripePaymentLink payment={row.payment} testId={`shadow-detection-stripe-link-${row.id}`} />
        </DetailItem>
      )}
      {(related.length > 0 || sameMailbox > 0) && (
        <DetailItem label={row.userIds.length === 1 ? 'Also about this account' : 'Also about these accounts'}>
          <Stack direction="row" gap={0.75} flexWrap="wrap">
            {related.length > 0 && (
              <StatusChip
                tone="warn"
                label={countOf(related.length + (row.verdict ? 0 : 1), 'open detection')}
                data-testid={`shadow-detection-related-${row.id}`}
              />
            )}
            {sameMailbox > 0 && (
              <SameMailboxChip count={sameMailbox} testId={`shadow-detection-same-mailbox-${row.id}`} />
            )}
          </Stack>
        </DetailItem>
      )}
      {hasBurstPeers(peers) && (
        <DetailItem label="Other signups">
          <BurstPeersSummary rowId={row.id} peers={peers} />
        </DetailItem>
      )}
    </Box>
  );
};

/** The account's masked address, how many accounts there are, or the address a detection without one came from. */
const whoLabel = (row: ShadowDetectionRow, context: DetectionContext): string => {
  const userIds = [...new Set(row.userIds)];
  if (userIds.length === 0) return row.network?.ip ?? 'No account';
  if (userIds.length > 1) return countOf(userIds.length, 'account');
  return context.caseAccounts.get(userIds[0])?.maskedEmail ?? userIds[0];
};

/** An account that is no longer active changes what is left to do, so it stays on the row. */
const InactiveChip: React.FC<{ row: ShadowDetectionRow; context: DetectionContext }> = ({ row, context }) => {
  const userIds = [...new Set(row.userIds)];
  return (['suspended', 'deleted'] as const).map(status => {
    const count = userIds.filter(userId => context.accounts.get(userId)?.status === status).length;
    if (count === 0) return null;
    const { label, tone } = ACCOUNT_STATUS_DISPLAY[status];
    return (
      <StatusChip
        key={status}
        tone={tone}
        label={userIds.length === 1 ? label : `${count.toLocaleString()} ${status}`}
        data-testid={`shadow-detection-${status}-${row.id}`}
      />
    );
  });
};

/** An automation verdict reads as such, so it is never mistaken for an admin's judgment. */
const VerdictChip: React.FC<{ verdict: ShadowDetectionVerdict | null; automated?: boolean; testId?: string }> = ({
  verdict,
  automated = false,
  testId,
}) =>
  verdict ? (
    <StatusChip
      tone={VERDICT_DISPLAY[verdict].tone}
      label={automated ? `${VERDICT_DISPLAY[verdict].label} (automation)` : VERDICT_DISPLAY[verdict].label}
      data-testid={testId}
    />
  ) : (
    <StatusChip tone="neutral" label="Unreviewed" data-testid={testId} />
  );

const SignalValue: React.FC<{ value: number | null }> = ({ value }) =>
  value === null ? (
    <Typography component="span" sx={muted}>
      -
    </Typography>
  ) : (
    <>{value.toLocaleString()}</>
  );

const RULE_TEXT: Record<ShadowDetectionSignalRule, (threshold: string) => string> = {
  above: threshold => `more than ${threshold}`,
  atLeast: threshold => `${threshold} or more`,
  below: threshold => `under ${threshold}`,
  atMost: threshold => `${threshold} or less`,
};

/** A fastKeyFarming detection's usage outside the API as it is now, beside the count it was recorded with. */
const NonApiUsageNow: React.FC<{ row: ShadowDetectionRow; context: DetectionContext; testId: string }> = ({
  row,
  context,
  testId,
}) => {
  if (row.detector !== 'fastKeyFarming') return null;
  const usage = context.nonApiUsage.get(row.userIds[0]);
  const recorded = row.signals.find(signal => signal.key === 'nonApiUsageEvents')?.observed;
  const whenDetected = recorded == null ? '' : ` (${recorded.toLocaleString()} when detected)`;
  const latest = usage?.lastAt ? `, latest ${formatUtc(new Date(usage.lastAt))}` : '';
  return (
    <Typography level="body-xs" sx={{ color: 'admin.ink', overflowWrap: 'anywhere' }} data-testid={testId}>
      Usage outside the API now:{' '}
      {usage ? `${usage.events.toLocaleString()}${whenDetected}${latest}` : `could not be read${whenDetected}`}
    </Typography>
  );
};

/**
 * Why the detector fired: the signals that crossed their rule (SHADOW_DETECTION_SIGNAL_RULES in common),
 * then every other signal as context. A detection with no known tripped rule falls back to its summary.
 */
const SignalList: React.FC<{ row: ShadowDetectionRow }> = ({ row }) => {
  const tripped: { signal: ShadowDetectionSignal; rule: ShadowDetectionSignalRule }[] = [];
  const context: ShadowDetectionSignal[] = [];
  for (const signal of row.signals) {
    const rule = shadowDetectionSignalTrip(signal);
    if (rule) tripped.push({ signal, rule });
    else context.push(signal);
  }
  const withinWindow = row.windowMinutes !== null ? ` within ${row.windowMinutes.toLocaleString()} minutes` : '';
  return (
    <Stack gap={1} data-testid="shadow-detection-signals">
      <Stack gap={0.5} data-testid="shadow-detection-trigger">
        <Typography level="body-xs" sx={muted}>
          Why it was flagged
        </Typography>
        {tripped.length === 0 ? (
          <Typography level="body-sm">Flagged: {row.summary}</Typography>
        ) : (
          <Box component="ul" sx={{ m: 0, pl: 2.5 }}>
            {tripped.map(({ signal, rule }) => (
              <Typography
                key={signal.key}
                component="li"
                level="body-sm"
                data-testid={`shadow-detection-trigger-${signal.key}`}
              >
                {signal.label}: <strong>{signal.observed?.toLocaleString()}</strong>
                {withinWindow} (rule: {RULE_TEXT[rule](signal.threshold?.toLocaleString() ?? '')})
              </Typography>
            ))}
          </Box>
        )}
      </Stack>
      {context.length > 0 && (
        <Stack gap={0.5} data-testid="shadow-detection-signal-context">
          <Typography level="body-xs" sx={muted}>
            Context
          </Typography>
          <Box component="ul" sx={{ m: 0, pl: 2.5 }}>
            {context.map(signal => (
              <Typography key={signal.key} component="li" level="body-sm">
                {signal.label}: <SignalValue value={signal.observed} />
                {signal.threshold !== null && (
                  <Typography component="span" sx={muted}>
                    {' '}
                    (threshold {signal.threshold.toLocaleString()})
                  </Typography>
                )}
              </Typography>
            ))}
          </Box>
        </Stack>
      )}
    </Stack>
  );
};

/** The current verdict's author and reason, under the dialog's current-verdict chip. */
const CurrentVerdictAttribution: React.FC<{ row: ShadowDetectionRow; reviewers: ReviewerNames }> = ({
  row,
  reviewers,
}) => {
  const entry = latestVerdictEntry(row);
  if (!row.verdict || !entry) return null;
  return (
    <Stack gap={0.25} data-testid="shadow-detection-dialog-verdict-attribution">
      <Typography level="body-xs" sx={muted}>
        {verdictAttribution(entry, reviewers)} on {formatUtc(new Date(entry.reviewedAt))}
      </Typography>
      <Typography level="body-sm" sx={{ overflowWrap: 'anywhere' }}>
        {entry.reason}
      </Typography>
    </Stack>
  );
};

/** "Automatic" or "By <reviewer>" under a row's verdict chip. */
const RowVerdictAttribution: React.FC<{ row: ShadowDetectionRow; reviewers: ReviewerNames }> = ({ row, reviewers }) => {
  const entry = latestVerdictEntry(row);
  if (!row.verdict || !entry) return null;
  const label = isAutomatic(entry) ? 'Automatic' : `By ${reviewerLabel(reviewers, entry.reviewerId)}`;
  return (
    <Tooltip title={`${verdictAttribution(entry, reviewers)}: ${entry.reason}`}>
      <Typography
        level="body-xs"
        noWrap
        tabIndex={0}
        sx={{ ...muted, maxWidth: '100%' }}
        data-testid={`shadow-detection-verdict-by-${row.id}`}
      >
        {label}
      </Typography>
    </Tooltip>
  );
};

const VerdictHistory: React.FC<{ row: ShadowDetectionRow; now: number; reviewers: ReviewerNames }> = ({
  row,
  now,
  reviewers,
}) => {
  const newestFirst = [...row.verdicts].reverse().sort((a, b) => b.reviewedAt.localeCompare(a.reviewedAt));
  return (
    <Stack gap={0.5} data-testid="shadow-detection-history">
      <Typography level="body-xs" sx={muted}>
        Verdict history
      </Typography>
      {newestFirst.length === 0 ? (
        <Typography level="body-sm" sx={muted}>
          Not graded yet.
        </Typography>
      ) : (
        newestFirst.map(entry => (
          <Stack
            key={`${entry.reviewedAt}-${entry.reviewerId}`}
            gap={0.25}
            sx={{ py: 0.75, borderTop: '1px solid', borderColor: 'admin.border' }}
          >
            <Stack direction="row" gap={1} alignItems="center" flexWrap="wrap">
              <VerdictChip verdict={entry.verdict} automated={entry.source === 'automation'} />
              <Time iso={entry.reviewedAt} now={now} />
            </Stack>
            <Typography level="body-sm" sx={{ overflowWrap: 'anywhere' }}>
              {entry.reason}
            </Typography>
            <Typography level="body-xs" sx={muted} data-testid="shadow-detection-history-source">
              {verdictAttribution(entry, reviewers)}
            </Typography>
          </Stack>
        ))
      )}
    </Stack>
  );
};

/**
 * Whether the filters can leave out part of a case. The default Unreviewed view does not count: a case there
 * is what is left to review.
 */
const narrowsCases = (detector: ShadowDetectionRow['detector'] | undefined, verdict: VerdictFilter): boolean =>
  detector !== undefined || (verdict !== 'unreviewed' && verdict !== ALL_VERDICTS_FILTER);

const CONFLICT_FALLBACK_MESSAGE = 'Another admin graded this detection first. Review it again.';

/**
 * A campaign group's accounts with how each is linked, then the shared values that linked them and the
 * ones discounted as common. Transitive members are context, linked to the group through one member.
 */
const CampaignGroupEvidence: React.FC<{
  detection: ShadowDetectionRow;
  group: CampaignGroupRow;
  now: number;
  context: DetectionContext;
}> = ({ detection, group, now, context }) => (
  <Stack gap={1} data-testid="shadow-detection-campaign-group" sx={{ minWidth: 0 }}>
    <Typography level="body-xs" sx={muted}>
      Accounts ({group.totals.direct.toLocaleString()} direct, {group.totals.transitive.toLocaleString()} transitive,{' '}
      {group.totals.links.toLocaleString()} links). Last seen {relativeTime(new Date(group.lastObservedAt), now)}, first
      seen {formatUtc(new Date(group.firstObservedAt))}. Populations count the accounts scanned from{' '}
      {formatUtc(new Date(group.window.from))} to {formatUtc(new Date(group.window.to))}.
    </Typography>
    <Box component="ul" sx={{ m: 0, pl: 2.5 }}>
      {group.members.map(member => (
        <Box component="li" key={member.userId} data-testid={`shadow-detection-campaign-member-${member.userId}`}>
          <Stack direction="row" gap={1} alignItems="center" flexWrap="wrap">
            <AccountLine
              userId={member.userId}
              context={context}
              linkTestId={`shadow-detection-dialog-user-link-${member.userId}`}
              testId={`shadow-detection-dialog-account-${member.userId}`}
              spending={spendingOnRow(detection, member.userId, context)}
            />
            <Box component="span" data-testid={`shadow-detection-campaign-membership-${member.userId}`}>
              <StatusChip
                tone={member.membership === 'direct' ? 'warn' : 'neutral'}
                label={member.membership === 'direct' ? 'Direct' : 'Transitive'}
              />
            </Box>
            <Typography level="body-xs" sx={muted}>
              {member.linkCount.toLocaleString()} {member.linkCount === 1 ? 'link' : 'links'}
            </Typography>
            {detection.verdict === 'confirmed_abuse' && member.membership === 'direct' && (
              <KeepActiveControl detectionId={detection.id} userId={member.userId} context={context.keepActive} />
            )}
          </Stack>
        </Box>
      ))}
    </Box>
    {group.truncated && (
      <Typography level="body-xs" sx={muted} data-testid="shadow-detection-campaign-truncated">
        Lists were cut to their stored caps; the counts above are complete.
      </Typography>
    )}
    <Typography level="body-xs" sx={muted}>
      Linked by
    </Typography>
    <Box component="ul" sx={{ m: 0, pl: 2.5 }} data-testid="shadow-detection-campaign-evidence">
      {group.evidence.map(entry => (
        <Typography
          key={`${entry.relationship}:${entry.value ?? ''}`}
          component="li"
          level="body-sm"
          sx={{ overflowWrap: 'anywhere' }}
        >
          {entry.label} ({countOf(entry.userIds.length, 'member')}; shared by{' '}
          {countOf(entry.population, 'scanned account')})
        </Typography>
      ))}
    </Box>
    {group.ignored.length > 0 && (
      <>
        <Typography level="body-xs" sx={muted}>
          Shared but not counted
        </Typography>
        <Box component="ul" sx={{ m: 0, pl: 2.5 }} data-testid="shadow-detection-campaign-ignored">
          {group.ignored.map(entry => (
            <Typography
              key={`${entry.relationship}:${entry.value}`}
              component="li"
              level="body-sm"
              sx={{ ...muted, overflowWrap: 'anywhere' }}
            >
              {RELATIONSHIP_LABELS[entry.relationship]} {entry.value}: {IGNORED_REASON_LABELS[entry.reason]} (
              {countOf(entry.memberCount, 'member')}; shared by {countOf(entry.population, 'scanned account')})
            </Typography>
          ))}
        </Box>
      </>
    )}
    {(group.unknown.fingerprint > 0 || group.unknown.network > 0) && (
      <Typography level="body-xs" sx={muted} data-testid="shadow-detection-campaign-unknown">
        Not captured, so neither for nor against a link:{' '}
        {[
          group.unknown.fingerprint > 0 && `client fingerprint for ${countOf(group.unknown.fingerprint, 'member')}`,
          group.unknown.network > 0 && `network for ${countOf(group.unknown.network, 'member')}`,
        ]
          .filter(Boolean)
          .join(', ')}
        .
      </Typography>
    )}
  </Stack>
);

/** Every account and the network the detection names, so each profile is one click from grading. */
const DialogActors: React.FC<{ row: ShadowDetectionRow; now: number; context: DetectionContext }> = ({
  row,
  now,
  context,
}) => {
  if (row.group) return <CampaignGroupEvidence detection={row} group={row.group} now={now} context={context} />;
  const peers = context.burstPeers.get(row.id);
  const sameMailbox = sameMailboxCount(row.userIds, context.accounts);
  return (
    <Stack gap={0.25} data-testid="shadow-detection-dialog-actors" sx={{ minWidth: 0 }}>
      <Typography level="body-xs" sx={muted}>
        {row.userIds.length === 1 ? 'Account' : `Accounts (${row.userIds.length.toLocaleString()})`}
      </Typography>
      {row.userIds.length === 0 ? (
        <Dash />
      ) : (
        row.userIds.map(userId => (
          <Stack key={userId} direction="row" gap={1} alignItems="center" flexWrap="wrap">
            <AccountLine
              userId={userId}
              context={context}
              linkTestId={`shadow-detection-dialog-user-link-${userId}`}
              testId={`shadow-detection-dialog-account-${userId}`}
              spending={spendingOnRow(row, userId, context)}
            />
            {row.verdict === 'confirmed_abuse' && (
              <KeepActiveControl detectionId={row.id} userId={userId} context={context.keepActive} />
            )}
          </Stack>
        ))
      )}
      {sameMailbox > 0 && (
        <Box>
          <SameMailboxChip count={sameMailbox} testId="shadow-detection-dialog-same-mailbox" />
        </Box>
      )}
      {row.network && (
        <Typography level="body-xs" sx={{ ...muted, overflowWrap: 'anywhere' }}>
          {formatNetwork(row.network)}
        </Typography>
      )}
      {row.payment && <PaymentEvidence payment={row.payment} />}
      {hasBurstPeers(peers) && (
        <Stack gap={0.25} data-testid="shadow-detection-dialog-burst-peers">
          <Typography level="body-xs" sx={muted}>
            Other signups from this IP in the window ({peerCount(peers)})
          </Typography>
          {peers.userIds.map(userId => (
            <AccountLine
              key={userId}
              userId={userId}
              context={context}
              linkTestId={`shadow-detection-dialog-user-link-${userId}`}
              testId={`shadow-detection-dialog-account-${userId}`}
            />
          ))}
          {peers.truncated && (
            <Typography level="body-xs" sx={muted}>
              More accounts signed up in this window than are listed.
            </Typography>
          )}
        </Stack>
      )}
    </Stack>
  );
};

// Fields where a digit is text, not a shortcut; radios and checkboxes still take the 1-4 keys.
const TEXT_ENTRY_SELECTOR =
  'textarea, input:not([type="radio"]):not([type="checkbox"]), select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="combobox"]';
const DIALOG_SELECTOR = '[role="dialog"], [role="alertdialog"]';

/** Keys 1-4 pick the verdicts in SHADOW_DETECTION_VERDICTS order while a verdict dialog is open. */
const useVerdictShortcuts = (
  onPick: (verdict: ShadowDetectionVerdict) => void,
  anchorRef: React.RefObject<HTMLElement | null>
) => {
  useEffect(() => {
    const handleKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.isComposing) return;
      if (event.altKey || event.metaKey || event.ctrlKey) return;
      if (event.target instanceof Element && event.target.closest(TEXT_ENTRY_SELECTOR)) return;
      const targetDialog = event.target instanceof Element ? event.target.closest(DIALOG_SELECTOR) : null;
      const ownDialog = anchorRef.current?.closest(DIALOG_SELECTOR) ?? null;
      if (targetDialog && targetDialog !== ownDialog) return;
      const option = /^[1-9]$/.test(event.key) ? SHADOW_DETECTION_VERDICTS[Number(event.key) - 1] : undefined;
      if (!option) return;
      event.preventDefault();
      onPick(option);
    };
    document.addEventListener('keydown', handleKey);
    return () => document.removeEventListener('keydown', handleKey);
  }, [onPick, anchorRef]);
};

/** Grading changes no account; this points the reviewer at where the account itself is acted on. */
const AbuseNextStep: React.FC<{ userIds: readonly string[] }> = ({ userIds }) => {
  if (userIds.length === 0) return null;
  return (
    <Typography level="body-xs" sx={muted} data-testid="shadow-detection-next-step">
      Looks like abuse?{' '}
      {userIds.length === 1 ? (
        <Link
          to="/admin/users/$userId"
          params={{ userId: userIds[0] }}
          data-testid="shadow-detection-next-step-link"
          style={{ color: 'inherit' }}
        >
          Suspend from the user page
        </Link>
      ) : (
        'Suspend each account from its user page, linked above'
      )}
      . Suspending with an abuse reason also grades its open detections.
    </Typography>
  );
};

const VerdictPicker: React.FC<{
  value: ShadowDetectionVerdict | null;
  onChange: (verdict: ShadowDetectionVerdict) => void;
}> = ({ value, onChange }) => {
  const anchorRef = useRef<HTMLDivElement>(null);
  useVerdictShortcuts(onChange, anchorRef);
  return (
    <FormControl ref={anchorRef}>
      <FormLabel>Verdict</FormLabel>
      <RadioGroup
        name="shadow-detection-verdict"
        value={value ?? ''}
        onChange={event => onChange(event.target.value as ShadowDetectionVerdict)}
      >
        {SHADOW_DETECTION_VERDICTS.map((option, index) => (
          <Radio
            key={option}
            value={option}
            label={
              <Stack gap={0.25} component="span">
                <Stack direction="row" gap={1} alignItems="center" component="span">
                  <span>{VERDICT_DISPLAY[option].label}</span>
                  <Kbd>{index + 1}</Kbd>
                </Stack>
                <Typography
                  component="span"
                  level="body-xs"
                  sx={muted}
                  data-testid={`shadow-detection-verdict-guide-${option}`}
                >
                  {VERDICT_GUIDES[option]}
                </Typography>
              </Stack>
            }
            slotProps={{ input: { 'data-testid': `shadow-detection-verdict-option-${option}` } }}
          />
        ))}
      </RadioGroup>
    </FormControl>
  );
};

/** A bulk result's leftovers, said once on the page; null when every detection was graded. */
export const bulkResultNotice = (result: ShadowDetectionBulkVerdictResult): string | null => {
  const parts = [
    result.conflicts.length > 0 &&
      `${countOf(result.conflicts.length, 'detection')} changed since this page loaded and kept their verdict`,
    result.missing.length > 0 && `${countOf(result.missing.length, 'detection')} no longer exist`,
    result.failed.length > 0 &&
      `${countOf(result.failed.length, 'detection')} could not be confirmed and remain selected. Refresh and review them before retrying`,
  ].filter((part): part is string => !!part);
  if (parts.length === 0) return null;
  return `Graded ${countOf(result.graded.length, 'detection')}. ${parts.join('; ')}. Review them again.${
    result.failureMessage ? ` ${result.failureMessage}` : ''
  }`;
};

type VerdictDialogProps = {
  row: ShadowDetectionRow;
  now: number;
  context: DetectionContext;
  onClose: () => void;
  onRowChange: (row: ShadowDetectionRow) => void;
  /** Present while another unreviewed detection follows this one: opens it after a successful grade. */
  onNext?: (gradedIds: readonly string[]) => void;
  onBulkResult: (result: ShadowDetectionBulkVerdictResult) => void;
  initialVerdict?: ShadowDetectionVerdict;
  initialReason?: AdminReasonDraft;
  /** Opens the AI suggestion's why-wrong picker, for a dialog reached through the row's O key. */
  initialOverriding?: boolean;
  /** The assessment the row's advisory chip showed; a grade taken from the assessment names it even before the panel's own query loads. */
  advisoryAssessmentId?: string;
};

type Grading = { row: ShadowDetectionRow; prefill?: 'accept' | 'override'; advisoryAssessmentId?: string };

/** An unreviewed row's AI advisory as a suggestion to confirm abuse; null when there is none. */
const advisorySuggestion = (
  row: ShadowDetectionRow,
  advisories: ReadonlyMap<string, AiAbuseAdvisoryRow>
): AiSuggestionData | null => {
  const advisory = row.verdict ? undefined : advisories.get(row.id);
  if (!advisory) return null;
  return {
    id: advisory.detectionId,
    proposal: VERDICT_DISPLAY.confirmed_abuse.label,
    probability: advisory.abuseProbability,
    createdAt: advisory.assessedAt,
  };
};

const CAPPED_GROUP_HINT = 'This group was cut to its stored cap, so it cannot be saved as a watch.';

// Choices are keyed by the row they were made for, so "Save and next" starts the next row blank while
// a reason the admin typed (inside ActionDialog) carries over.
type RowChoice<T> = { rowId: string; value: T } | null;

const VerdictDialog: React.FC<VerdictDialogProps> = ({
  row,
  now,
  context,
  onClose,
  onRowChange,
  onNext,
  onBulkResult,
  initialVerdict,
  initialReason,
  initialOverriding,
  advisoryAssessmentId,
}) => {
  const single = useShadowDetectionVerdict();
  const bulk = useShadowDetectionBulkVerdict();
  const brief = context.briefs.get(row.id);
  const [verdictChoice, setVerdictChoice] = useState<RowChoice<ShadowDetectionVerdict | null>>(
    initialVerdict ? { rowId: row.id, value: initialVerdict } : null
  );
  const pickVerdict = useCallback(
    (value: ShadowDetectionVerdict) => setVerdictChoice({ rowId: row.id, value }),
    [row.id, setVerdictChoice]
  );
  const [reasonSeed, setReasonSeed] = useState(initialReason);
  // Set when the grade comes from the assessment (accept, override or a row shortcut for either), so the
  // request names the assessment and the server records the decision.
  const [aiOriginChoice, setAiOriginChoice] = useState<RowChoice<{ overrideReason?: AiOverrideReason }>>(
    initialVerdict || initialOverriding ? { rowId: row.id, value: {} } : null
  );
  const [latestAssessmentChoice, setLatestAssessmentChoice] = useState<RowChoice<string | null>>(null);
  const onLatestAssessment = useCallback(
    (assessmentId: string | null) => setLatestAssessmentChoice({ rowId: row.id, value: assessmentId }),
    [row.id]
  );
  // Bumped to re-seed the reason after an in-dialog Accept.
  const [formKey, setFormKey] = useState(0);
  const [skipRelatedChoice, setSkipRelatedChoice] = useState<RowChoice<boolean>>(null);
  const [applyCascadeChoice, setApplyCascadeChoice] = useState<RowChoice<boolean>>(null);
  // Set once the brief's account action ran: what is left to grade here is only what it meant to grade.
  const [briefFollowUpChoice, setBriefFollowUpChoice] = useState<RowChoice<boolean>>(null);
  // The server's explanation of a stale verdict, or null when there is no conflict to show.
  const [conflictChoice, setConflictChoice] = useState<RowChoice<string>>(null);
  const [failureChoice, setFailureChoice] = useState<RowChoice<string>>(null);
  // Set when the reason is this row's brief, re-seeded after its action; never carried to the next row.
  const [briefReasonChoice, setBriefReasonChoice] = useState<RowChoice<true>>(null);
  // The verdict this row's single call already recorded, so a retried member batch does not record it twice.
  const [recordedChoice, setRecordedChoice] = useState<RowChoice<ShadowDetectionVerdict>>(null);
  const forRow = <T,>(choice: RowChoice<T>): T | null => (choice?.rowId === row.id ? choice.value : null);
  const verdictTouched = verdictChoice?.rowId === row.id;
  const seedReason = (draft: AdminReasonDraft) => {
    setReasonSeed(draft);
    setFormKey(key => key + 1);
  };
  const verdict = verdictTouched ? verdictChoice.value : null;
  const conflict = forRow(conflictChoice);
  const snapshotFor = (target: ShadowDetectionRow) => ({
    rowId: target.id,
    rows: context.related.get(target.id) ?? EMPTY_RELATED,
    cascade: campaignCascade(target, context.campaignMembers.get(target.id) ?? EMPTY_RELATED),
  });
  const [relatedSnapshot, setRelatedSnapshot] = useState(() => snapshotFor(row));
  if (relatedSnapshot.rowId !== row.id) {
    setRelatedSnapshot(snapshotFor(row));
  }
  const related = relatedSnapshot.rowId === row.id ? relatedSnapshot.rows : EMPTY_RELATED;
  const applyRelated = related.length > 0 && forRow(skipRelatedChoice) !== true;
  const briefAction = brief ? caseBriefAccountAction(brief) : null;
  // Only confirmed abuse cascades: clearing a campaign says nothing about each member's own detections.
  const cascade = relatedSnapshot.rowId === row.id ? relatedSnapshot.cascade : EMPTY_RELATED;
  // The brief acts only on members with their own evidence; a linked member it left alone is not graded with it.
  const briefActedOn = new Set(briefAction?.userIds ?? []);
  const briefCascade = cascade.filter(target => briefActedOn.has(soleAccount(target) ?? ''));
  const cascadeRows = forRow(briefFollowUpChoice) ? briefCascade : cascade;
  const applyCascade = verdict === 'confirmed_abuse' && cascadeRows.length > 0 && (forRow(applyCascadeChoice) ?? true);
  const alsoGraded = [...(applyRelated ? related : []), ...(applyCascade ? cascadeRows : [])];
  const title = row.verdict ? 'View review' : 'Review';
  const pending = single.isPending || bulk.isPending;
  const error = forRow(failureChoice) ?? single.error ?? bulk.error;

  const refreshRelatedSnapshot = (result: ShadowDetectionBulkVerdictResult) => {
    const done = new Set([...result.graded.map(item => item.id), ...result.missing]);
    const fresh = new Map(result.conflicts.map(item => [item.id, item]));
    const refresh = (rows: readonly ShadowDetectionRow[]) =>
      rows.filter(item => !done.has(item.id)).map(item => fresh.get(item.id) ?? item);
    setRelatedSnapshot(prev =>
      prev.rowId !== row.id ? prev : { rowId: row.id, rows: refresh(prev.rows), cascade: refresh(prev.cascade) }
    );
  };

  /** Records the verdict; the ids it graded, or null when this row conflicted and must be re-read. */
  const record = async (reason: string): Promise<string[] | null> => {
    if (!verdict) return null;
    setConflictChoice(null);
    setFailureChoice(null);
    const aiOrigin = forRow(aiOriginChoice);
    const assessmentId = forRow(latestAssessmentChoice) ?? advisoryAssessmentId;
    const aiDecision =
      aiOrigin && assessmentId
        ? { assessmentId, ...(aiOrigin.overrideReason ? { overrideReason: aiOrigin.overrideReason } : {}) }
        : null;
    // The bulk route records no assessment decision, so a row graded from the assessment goes alone first.
    if (alsoGraded.length === 0 || (aiDecision && forRow(recordedChoice) !== verdict)) {
      const result = await single.mutateAsync({
        id: row.id,
        expectedRevision: row.revision,
        verdict,
        reason,
        ...(aiDecision ? { aiDecision } : {}),
      });
      if (result.status === 'conflict') {
        onRowChange(result.item);
        setConflictChoice({ rowId: row.id, value: result.message ?? CONFLICT_FALLBACK_MESSAGE });
        return null;
      }
      if (alsoGraded.length === 0) return [row.id];
      setRecordedChoice({ rowId: row.id, value: verdict });
    }
    const targets = aiDecision ? alsoGraded : [row, ...alsoGraded];
    const result = await bulk.mutateAsync({
      items: targets.map(target => ({ id: target.id, expectedRevision: target.revision })),
      verdict,
      reason,
    });
    onBulkResult(result);
    if (result.failed.includes(row.id)) {
      setFailureChoice({ rowId: row.id, value: result.failureMessage ?? 'Could not record this verdict. Try again.' });
      refreshRelatedSnapshot(result);
      return null;
    }
    const ownConflict = result.conflicts.find(item => item.id === row.id);
    if (ownConflict) {
      onRowChange(ownConflict);
      setConflictChoice({ rowId: row.id, value: CONFLICT_FALLBACK_MESSAGE });
      refreshRelatedSnapshot(result);
      return null;
    }
    const gradedIds = result.graded.map(item => item.id);
    return aiDecision ? [row.id, ...gradedIds] : gradedIds;
  };

  // Held here, outside the form, which remounts whenever the reason is re-seeded.
  const [briefActionRowId, setBriefActionRowId] = useState<string | null>(null);
  // Graded by the server as part of the bulk batch, so a rejected approval or an Undo leaves no grade.
  const briefGradeItems = [
    row,
    ...(applyRelated ? related : []),
    ...(forRow(applyCascadeChoice) === false ? [] : briefCascade),
  ]
    .filter(target => target.verdict !== 'confirmed_abuse')
    .map(target => ({ id: target.id, expectedRevision: target.revision }));
  const afterBriefAction = ({ pending: awaitingApproval, detectionGrade }: UsersBulkActionOutcome) => {
    if (awaitingApproval || briefGradeItems.length === 0) {
      onClose();
      return;
    }
    const notGraded = !detectionGrade || detectionGrade.failed ? briefGradeItems.length : detectionGrade.notGraded;
    if (notGraded === 0) {
      onClose();
      return;
    }
    setFailureChoice({
      rowId: row.id,
      value: !detectionGrade
        ? 'No account was changed, so no detection was graded.'
        : `The accounts were updated, but ${notGraded === 1 ? '1 detection was' : `${notGraded} detections were`} not graded confirmed abuse. Record the verdict here.`,
    });
    // Picked with the action's reason so Record grades what it meant to, against the refreshed revisions.
    setBriefFollowUpChoice({ rowId: row.id, value: true });
    pickVerdict('confirmed_abuse');
    if (brief) {
      seedReason(caseBriefReason(brief));
      setBriefReasonChoice({ rowId: row.id, value: true });
    }
  };

  return (
    <>
      {brief && briefAction && briefActionRowId === row.id && (
        <CaseBriefActionDialog
          action={briefAction}
          reason={caseBriefReason(brief)}
          detectionGrade={briefGradeItems.length > 0 ? { items: briefGradeItems } : undefined}
          onClose={() => setBriefActionRowId(null)}
          onConfirmed={afterBriefAction}
        />
      )}
      <ActionDialog
        open
        onClose={() => {
          if (!pending) onClose();
        }}
        title={title}
        description="Grading measures the detector; it changes nothing on the account. A verdict recorded here has no undo: to correct it, record another one. Every verdict stays in the history."
        reasonPresets={ADMIN_REASON_PRESETS.shadowDetectionVerdict}
        initialReason={reasonSeed}
        formKey={formKey}
        reasonMaxRows={brief ? 6 : undefined}
        confirmLabel={verdict ? `Record ${VERDICT_DISPLAY[verdict].label.toLowerCase()}` : 'Record verdict'}
        blockedReason={verdict ? null : 'Pick a verdict (keys 1-4).'}
        pending={pending}
        onConfirm={async reason => {
          if (await record(reason)) onClose();
        }}
        secondaryAction={
          onNext && {
            label: 'Save and next',
            onConfirm: async reason => {
              const graded = await record(reason);
              if (!graded) return;
              if (forRow(briefReasonChoice)) seedReason(EMPTY_ADMIN_REASON);
              onNext(graded);
            },
          }
        }
        data-testid="shadow-detection-verdict-dialog"
      >
        {brief && (
          <DetectionCaseBriefSection
            brief={brief}
            accounts={context.caseAccounts}
            now={now}
            action={
              briefAction && (
                <CaseBriefActionButton
                  action={briefAction}
                  disabled={pending}
                  onOpen={() => setBriefActionRowId(row.id)}
                />
              )
            }
          />
        )}
        <Stack gap={0.5}>
          <Typography level="body-sm" sx={{ color: 'admin.ink' }}>
            {row.summary}
          </Typography>
          <Stack direction="row" gap={1} alignItems="center" flexWrap="wrap">
            <Typography level="body-xs" sx={muted}>
              Current verdict
            </Typography>
            <VerdictChip verdict={row.verdict} testId="shadow-detection-dialog-current-verdict" />
          </Stack>
          <CurrentVerdictAttribution row={row} reviewers={context.reviewers} />
        </Stack>
        <DialogActors row={row} now={now} context={context} />
        {row.completionSynchrony && (
          <Alert color="neutral" data-testid="completion-synchrony-observation">
            <Stack gap={0.5}>
              <Typography level="title-sm">Repeated synchronized API calls - review only</Typography>
              <Typography level="body-xs">
                Evidence scan: {formatUtc(new Date(row.completionSynchrony.scannedAt))}
              </Typography>
              <Typography level="body-sm">
                {row.userIds.length} accounts appeared in {row.completionSynchrony.bursts} repeated request-start
                bursts, within {row.completionSynchrony.maxStartSkewMilliseconds} ms, with{' '}
                {row.completionSynchrony.synchronizedModelSwitches} shared requested-model switches.
              </Typography>
              <Typography level="body-sm">
                Matched bursts: {row.completionSynchrony.completedRequests} completed requests;{' '}
                {row.completionSynchrony.dailyCapRejectedRequests} stopped by daily free-tier caps;{' '}
                {row.completionSynchrony.otherRejectedRequests} other rejected or failed requests;{' '}
                {row.completionSynchrony.interruptedOrUnknownRequests} interrupted or unknown outcomes.
              </Typography>
              {row.completionSynchrony.creditExposure && (
                <Typography level="body-sm">
                  Cohort API spend in the 24-hour scan window: {row.completionSynchrony.creditExposure.creditsCharged}{' '}
                  credits charged; {row.completionSynchrony.creditExposure.grantFundedCredits} grant-funded;{' '}
                  {row.completionSynchrony.creditExposure.unknownFundingCredits} with unknown funding. Grants include
                  rewards and do not establish signup-credit abuse.
                  {row.completionSynchrony.creditExposure.scanTruncated && ' Spend coverage was capped.'}
                </Typography>
              )}
              {!row.completionSynchrony.creditExposure && (
                <Typography level="body-sm">Cohort spending evidence is unavailable in this observation.</Typography>
              )}
              <Typography level="body-sm">
                This supports coordination, not proof of one operator or credit misuse. Team schedulers can look the
                same. No automatic containment is applied.
              </Typography>
              {(row.completionSynchrony.scanTruncated || row.completionSynchrony.legacyRows > 0) && (
                <Typography level="body-sm">
                  Coverage is incomplete: the scan was capped or older rows lack request-start metadata.
                </Typography>
              )}
            </Stack>
          </Alert>
        )}
        {(row.detector === 'accountCampaign' ||
          row.detector === 'completionSynchrony' ||
          row.detector === 'completionSequence') && (
          <ReviewGroupGrantsButton userIds={row.userIds} incomplete={row.group?.truncated} />
        )}
        {row.completionSequence && (
          <Alert color="neutral" data-testid="completion-sequence-observation">
            {row.userIds.length} accounts repeated the same recorded completion settlement order across{' '}
            {row.completionSequence.rounds} rounds. This supports coordination, not an abuse verdict. Team automation
            and schedulers can look the same. Settlement order is not request start order. This detector is review-only
            and cannot trigger automatic containment.
            {row.completionSequence.scanTruncated && ' The source scan was capped; coverage is incomplete.'}
          </Alert>
        )}
        {(row.detector === 'accountCampaign' ||
          row.detector === 'completionSequence' ||
          row.detector === 'completionSynchrony') && (
          <WatchAccountsButton
            userIds={row.userIds}
            sourceDetectionId={row.id}
            label="Watch campaign"
            incomplete={row.group?.truncated}
            incompleteHint={CAPPED_GROUP_HINT}
            onCreated={onClose}
          />
        )}
        {conflict && (
          <Alert color="warning" data-testid="shadow-detection-verdict-conflict">
            {conflict} Its current verdict and history are shown below.
          </Alert>
        )}
        {error && (
          <Alert color="danger" data-testid="shadow-detection-verdict-error">
            {typeof error === 'string' ? error : getErrorMessage(error)}
          </Alert>
        )}
        <VerdictPicker value={verdict} onChange={pickVerdict} />
        {related.length > 0 && (
          <Checkbox
            checked={applyRelated}
            onChange={event => setSkipRelatedChoice({ rowId: row.id, value: !event.target.checked })}
            label={`Also record it on the ${countOf(related.length, 'other unreviewed detection')} naming this account`}
            slotProps={{ input: { 'data-testid': 'shadow-detection-apply-related-checkbox' } }}
          />
        )}
        {verdict === 'confirmed_abuse' && cascadeRows.length > 0 && (
          <Checkbox
            checked={applyCascade}
            onChange={event => setApplyCascadeChoice({ rowId: row.id, value: event.target.checked })}
            label={`Also record confirmed abuse on the ${countOf(cascadeRows.length, 'open detection')} of this campaign's direct members${
              context.listTruncated ? ' (loaded rows only)' : ''
            }`}
            slotProps={{ input: { 'data-testid': 'shadow-detection-apply-campaign-checkbox' } }}
          />
        )}
        {briefAction && briefCascade.length > 0 && !applyCascade && forRow(applyCascadeChoice) !== false && (
          <Typography level="body-xs" sx={muted} data-testid="shadow-detection-brief-cascade-note">
            {`The case brief action also grades the ${countOf(briefCascade.length, 'detection')} of the members it acts on. To leave them out, pick Confirmed abuse and untick the campaign box.`}
          </Typography>
        )}
        {!brief && <AbuseNextStep userIds={row.userIds} />}
        <SignalList row={row} />
        <NonApiUsageNow row={row} context={context} testId={`shadow-detection-dialog-non-api-usage-${row.id}`} />
        {!SELF_ASSESSED_SHADOW_DETECTORS.includes(row.detector) && (
          <ShadowDetectionAssessmentPanel
            detectionId={row.id}
            enabled
            onAccept={proposed => {
              pickVerdict(proposed);
              setAiOriginChoice({ rowId: row.id, value: {} });
              seedReason(ACCEPTED_AI_REASON);
            }}
            onOverride={overrideReason => {
              setVerdictChoice({ rowId: row.id, value: null });
              setAiOriginChoice({ rowId: row.id, value: overrideReason ? { overrideReason } : {} });
            }}
            onLatestAssessment={onLatestAssessment}
            initialOverriding={initialOverriding}
          />
        )}
        <InterventionDecisionsPanel detectionId={row.id} />
        <VerdictHistory row={row} now={now} reviewers={context.reviewers} />
      </ActionDialog>
    </>
  );
};

/** One verdict and one reason for the selected detections. */
const BulkVerdictDialog: React.FC<{
  rows: readonly ShadowDetectionRow[];
  onClose: () => void;
  onDone: (result: ShadowDetectionBulkVerdictResult) => void;
}> = ({ rows, onClose, onDone }) => {
  const bulk = useShadowDetectionBulkVerdict();
  const [verdict, setVerdict] = useState<ShadowDetectionVerdict | null>(null);
  const graded = rows.filter(row => row.verdict).length;
  const campaigns = rows.some(row => row.detector === 'accountCampaign');
  return (
    <ActionDialog
      open
      onClose={() => {
        if (!bulk.isPending) onClose();
      }}
      title={`Record verdict on ${countOf(rows.length, 'detection')}`}
      description={`One verdict and one reason for every selected detection. It changes nothing on the accounts.${
        graded > 0 ? ` ${countOf(graded, 'selected detection')} already graded get this as a new verdict.` : ''
      } Detections graded by someone else since this page loaded are left alone.${
        campaigns
          ? " A selected campaign is graded alone: its members' detections are graded only if selected too."
          : ''
      }`}
      reasonPresets={ADMIN_REASON_PRESETS.shadowDetectionVerdict}
      confirmLabel={verdict ? `Record ${VERDICT_DISPLAY[verdict].label.toLowerCase()}` : 'Record verdict'}
      blockedReason={verdict ? null : 'Pick a verdict (keys 1-4).'}
      pending={bulk.isPending}
      onConfirm={async reason => {
        if (!verdict) return;
        const result = await bulk.mutateAsync({
          items: rows.map(row => ({ id: row.id, expectedRevision: row.revision })),
          verdict,
          reason,
        });
        onDone(result);
      }}
      data-testid="shadow-detection-bulk-verdict-dialog"
    >
      {bulk.error && (
        <Alert color="danger" data-testid="shadow-detection-bulk-verdict-error">
          {getErrorMessage(bulk.error)}
        </Alert>
      )}
      <VerdictPicker value={verdict} onChange={setVerdict} />
    </ActionDialog>
  );
};

const DETECTION_GROUPINGS = [
  { value: 'case', label: 'Case' },
  { value: 'account', label: 'Account' },
  { value: 'none', label: 'None' },
] as const;
type DetectionGrouping = (typeof DETECTION_GROUPINGS)[number]['value'];

const DETECTION_SORTS = [
  { value: 'urgent', label: 'Most urgent' },
  { value: 'newest', label: 'Newest detected' },
  { value: 'oldest', label: 'Oldest detected' },
  { value: 'detector', label: 'Detector' },
  { value: 'wouldAction', label: 'Suggested response' },
  { value: 'verdict', label: 'Verdict' },
] as const;
type DetectionSort = (typeof DETECTION_SORTS)[number]['value'];

const compareDetections: Record<
  Exclude<DetectionSort, 'urgent'>,
  (left: ShadowDetectionRow, right: ShadowDetectionRow) => number
> = {
  // The server already lists newest first.
  newest: () => 0,
  oldest: (left, right) => left.detectedAt.localeCompare(right.detectedAt),
  detector: (left, right) => DETECTOR_LABELS[left.detector].localeCompare(DETECTOR_LABELS[right.detector]),
  wouldAction: (left, right) =>
    ACTION_DISPLAY[left.wouldAction].label.localeCompare(ACTION_DISPLAY[right.wouldAction].label),
  verdict: (left, right) =>
    (left.verdict ? VERDICT_DISPLAY[left.verdict].label : '').localeCompare(
      right.verdict ? VERDICT_DISPLAY[right.verdict].label : ''
    ),
};

const REVIEWED_URGENCY = 6;
const NO_BRIEF_URGENCY = 4;
/** The rank while spending; otherwise one is added. "Likely legitimate" comes after a detection with no brief. */
const CONCLUSION_URGENCY: Record<DetectionCaseConclusion, number> = {
  likely_abuse: 0,
  needs_review: 2,
  likely_legitimate: 5,
};

/** Lower is more urgent. Spending puts an open question ahead of others with the same conclusion. */
const urgencyOf = (
  row: ShadowDetectionRow,
  briefs: DetectionContext['briefs'],
  spending: SpendingNow | undefined
): number => {
  if (row.verdict) return REVIEWED_URGENCY;
  const conclusion = briefs.get(row.id)?.conclusion;
  if (!conclusion) return NO_BRIEF_URGENCY;
  const urgency = CONCLUSION_URGENCY[conclusion];
  return conclusion === 'likely_legitimate' || spending?.status === 'spending' ? urgency : urgency + 1;
};

const SortMenu: React.FC<{ value: DetectionSort; onChange: (value: DetectionSort) => void }> = ({
  value,
  onChange,
}) => (
  <Dropdown>
    <MenuButton
      variant="plain"
      color="neutral"
      size="sm"
      endDecorator={<ExpandMoreIcon />}
      sx={adminFocus}
      data-testid="shadow-detection-sort"
    >
      Sort: {DETECTION_SORTS.find(option => option.value === value)?.label}
    </MenuButton>
    <Menu size="sm" placement="bottom-end" sx={{ zIndex: 1300 }} data-testid="shadow-detection-sort-menu">
      {DETECTION_SORTS.map(option => (
        <MenuItem
          key={option.value}
          role="menuitemradio"
          aria-checked={option.value === value}
          selected={option.value === value}
          onClick={() => onChange(option.value)}
          data-testid={`shadow-detection-sort-${option.value}`}
        >
          {option.label}
        </MenuItem>
      ))}
    </Menu>
  </Dropdown>
);

/** Open cases, keyed by detection id: a case's own id can change once its detections are graded and drop out. */
type OpenCases = ReadonlyMap<string, CaseView>;

const caseViewOf = (openCases: OpenCases, entry: DetectionCaseRow): CaseView | undefined => {
  for (const row of entry.detections) {
    const view = openCases.get(row.id);
    if (view) return view;
  }
  return undefined;
};

const withCaseView = (openCases: OpenCases, entry: DetectionCaseRow, view: CaseView | undefined): OpenCases => {
  const next = new Map(openCases);
  for (const row of entry.detections) {
    if (view) next.set(row.id, view);
    else next.delete(row.id);
  }
  return next;
};

const PHONE_LAYOUT: DataTablePhoneLayout = {
  areas: '"select who who" "select reason reason" "select credits credits" "select verdict actions"',
  columns: 'auto minmax(0, 1fr) auto',
  labels: { credits: 'Credits left' },
  hidden: ['lastSeen'],
};

const EMPTY_SELECTION: AdminSelection = { mode: 'explicit', ids: [] };

const DETECTOR_FILTER = {
  id: 'detector',
  label: 'Detector',
  options: SHADOW_DETECTORS.map(value => ({ value, label: DETECTOR_LABELS[value] })),
};

/**
 * Shadow detections: what an abuse detector would have done to an actor, recorded without acting.
 * Grading each one measures the detector's precision before any automated containment exists.
 */
export const ShadowDetectionsTab: React.FC = () => {
  const [view, updateView] = useAdminListUrlState(SHADOW_DETECTION_SEARCH_KEYS);
  const { detector, verdict } = readShadowDetectionFilters(view.filters);
  const detections = useShadowDetections(toListQuery(detector, verdict));
  const [grading, setGrading] = useState<Grading | null>(null);
  const [selection, setSelection] = useState<AdminSelection>(EMPTY_SELECTION);
  const [bulkGrading, setBulkGrading] = useState<readonly ShadowDetectionRow[] | null>(null);
  const [bulkSuspend, setBulkSuspend] = useState<BulkSuspendPlan | null>(null);
  const [keepingActive, setKeepingActive] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [grouping, setGrouping] = useState<DetectionGrouping>('case');
  const [openCases, setOpenCases] = useState<OpenCases>(new Map());
  const [openRows, setOpenRows] = useState<ReadonlySet<string>>(new Set());
  const [sort, setSort] = useState<DetectionSort>('urgent');
  const [guideOpen, setGuideOpen] = useState(false);
  const [now] = useState(() => Date.now());
  const { currentUser } = useUser();
  const search: Record<string, unknown> = useSearch({ strict: false });
  const canWatch = canUseCampaignWatches(currentUser);
  const activeView = resolveDetectionsView({
    view: view.view,
    watchId: search[CAMPAIGN_WATCH_SEARCH_PARAM],
    canWatch,
  });
  const canGrade = hasAdminPermission(currentUser, 'users:moderate');
  const stillActiveRead = useConfirmedStillActive();
  // After a failed recount the last answer may be stale, so nothing is claimed from it.
  const stillActive = stillActiveRead.isError ? undefined : stillActiveRead.data;
  const keepActive = useMemo<KeepActiveContext>(
    () => ({
      activeByCase: new Map((stillActive?.cases ?? []).map(entry => [entry.detectionId, new Set(entry.userIds)])),
      kept: new Map((stillActive?.kept ?? []).map(entry => [entry.userId, entry.keptByName])),
      canChange: canGrade,
      onKeep: setKeepingActive,
    }),
    [stillActive, canGrade, setKeepingActive]
  );
  // A 403 or failed fetch leaves no data: no chips, and A/O stay inert.
  const advisory = useAiAdvisory();
  const advisories = new Map((advisory.data?.advisories ?? []).map(entry => [entry.detectionId, entry]));
  // Without an assessment id the grade could not be recorded against the suggestion, so the shortcut opens
  // the plain dialog rather than prefilling an AI accept or override.
  const decisions = (row: ShadowDetectionRow): Partial<Record<DataTableRowShortcut, () => void>> => {
    if (!canGrade || !advisorySuggestion(row, advisories)) return {};
    const advisoryAssessmentId = advisories.get(row.id)?.assessmentId;
    const open = (prefill: 'accept' | 'override') => () =>
      setGrading(advisoryAssessmentId ? { row, prefill, advisoryAssessmentId } : { row });
    return { a: open('accept'), o: open('override') };
  };

  // A selection and its open dialogs belong to the filters under which they were reviewed.
  const filterKey = JSON.stringify([detector ?? null, verdict]);
  const [selectionFilterKey, setSelectionFilterKey] = useState(filterKey);
  if (selectionFilterKey !== filterKey) {
    setSelectionFilterKey(filterKey);
    setSelection(EMPTY_SELECTION);
    setBulkGrading(null);
    setBulkSuspend(null);
    setKeepingActive(null);
    setGrading(null);
    setNotice(null);
  }
  // A global placeholder-data policy can leave the previous query's rows selectable while loading.
  const [settledFilterKey, setSettledFilterKey] = useState(filterKey);
  if (!detections.isPlaceholderData && settledFilterKey !== filterKey) {
    setSettledFilterKey(filterKey);
    setSelection(EMPTY_SELECTION);
    setBulkGrading(null);
    setBulkSuspend(null);
    setGrading(null);
  }

  const listed = detections.data?.data;
  const accounts = detections.data?.accounts;
  const burstPeers = detections.data?.burstPeers;
  const reviewers = detections.data?.reviewers;
  const briefs = detections.data?.briefs;
  const caseAccounts = detections.data?.caseAccounts;
  const accountActivity = detections.data?.accountActivity;
  const nonApiUsage = detections.data?.nonApiUsage;
  const accountPaid = detections.data?.accountPaid;
  const spendingNow = detections.data?.spendingNow;
  const campaignNests = useMemo(() => nestUnderCampaigns(listed ?? []), [listed]);
  const suspended = useMemo(
    () => new Set((accounts ?? []).flatMap(({ userId, status }) => (status === 'suspended' ? [userId] : []))),
    [accounts]
  );
  const context = useMemo<DetectionContext>(
    () => ({
      accounts: new Map((accounts ?? []).map(account => [account.userId, account])),
      burstPeers: new Map((burstPeers ?? []).map(peers => [peers.detectionId, peers])),
      related: relatedUnreviewed(listed ?? []),
      reviewers: new Map((reviewers ?? []).map(reviewer => [reviewer.userId, reviewer.name])),
      briefs: new Map((briefs ?? []).map(entry => [entry.detectionId, entry.brief])),
      caseAccounts: new Map((caseAccounts ?? []).map(account => [account.userId, account])),
      activity: new Map((accountActivity ?? []).map(entry => [entry.userId, entry])),
      nonApiUsage: new Map((nonApiUsage ?? []).map(entry => [entry.userId, entry])),
      spendingNow: spendingNow
        ? new Map(spendingNow.map(entry => [spendingNowKey(entry.detectionId, entry.userId), entry]))
        : null,
      campaignMembers: new Map(campaignNests.map(nest => [nest.campaign.id, nest.members])),
      listTruncated: !!detections.data?.truncated,
      keepActive,
      suspended,
    }),
    [
      listed,
      accounts,
      burstPeers,
      reviewers,
      briefs,
      caseAccounts,
      accountActivity,
      nonApiUsage,
      spendingNow,
      campaignNests,
      detections.data?.truncated,
      keepActive,
      suspended,
    ]
  );
  const accountGroups = useMemo(() => (grouping === 'account' ? groupByAccount(listed ?? []) : []), [grouping, listed]);
  const cases = useMemo(() => (grouping === 'case' ? groupDetectionCases(listed ?? []) : []), [grouping, listed]);
  const caseFacts = useMemo<CaseAccountFacts>(
    () => ({
      accounts: context.accounts,
      caseAccounts: context.caseAccounts,
      paid: new Map((accountPaid ?? []).map(entry => [entry.userId, entry.hasPaid])),
    }),
    [context.accounts, context.caseAccounts, accountPaid]
  );
  const mayHideDetections = !!detections.data?.truncated || narrowsCases(detector, verdict);
  const spendingByAccount = useMemo(
    () => accountSpending(listed ?? [], spendingNow ?? null, suspended),
    [listed, spendingNow, suspended]
  );
  // Keep this order shared with Save and next; account groups can span table pages.
  const { rows, caseRows, caseOrder, orderedAccountGroups } = useMemo(() => {
    const urgency = new Map(
      (listed ?? []).map(row => [row.id, urgencyOf(row, context.briefs, detectionSpending(row, context))])
    );
    const byUrgency = (left: ShadowDetectionRow, right: ShadowDetectionRow) =>
      (urgency.get(left.id) ?? 0) - (urgency.get(right.id) ?? 0);
    const all = [...(listed ?? [])].sort(sort === 'urgent' ? byUrgency : compareDetections[sort]);
    const inTableOrder = (members: readonly ShadowDetectionRow[]) => {
      const ids = new Set(members.map(row => row.id));
      return all.filter(row => ids.has(row.id));
    };
    const caseRows = cases.map(entry => inTableOrder(entry.detections));
    if (grouping === 'case') {
      const caseIndexOf = new Map(caseRows.flatMap((members, index) => members.map(row => [row.id, index] as const)));
      // A case sits where its first detection in this order would, among the detections in no case.
      const order = [...new Set(all.map(row => caseIndexOf.get(row.id) ?? row))];
      if (sort === 'urgent') {
        // A case ranks by its most urgent detection, counting spending on any of its accounts.
        const rankOf = (item: number | ShadowDetectionRow) => {
          if (typeof item !== 'number') return urgency.get(item.id) ?? 0;
          const spending = caseSpending(cases[item].accounts, spendingByAccount, suspended, false);
          return Math.min(...caseRows[item].map(row => urgencyOf(row, context.briefs, spending)));
        };
        const newestOf = (item: number | ShadowDetectionRow) =>
          Math.max(...(typeof item === 'number' ? caseRows[item] : [item]).map(row => Date.parse(row.detectedAt)));
        const keys = new Map(order.map(item => [item, { rank: rankOf(item), newest: newestOf(item) }]));
        order.sort((left, right) => {
          const [a, b] = [keys.get(left)!, keys.get(right)!];
          return a.rank - b.rank || b.newest - a.newest;
        });
      }
      return {
        rows: order.flatMap(item => (typeof item === 'number' ? caseRows[item] : [item])),
        caseRows,
        caseOrder: order,
        orderedAccountGroups: [],
      };
    }
    const position = new Map(all.map((row, index) => [row.id, index]));
    const firstPosition = (group: { rows: readonly ShadowDetectionRow[] }) => position.get(group.rows[0].id) ?? 0;
    const orderedAccountGroups = accountGroups
      .map(group => ({ ...group, rows: inTableOrder(group.rows) }))
      .sort((left, right) => firstPosition(left) - firstPosition(right));
    const grouped = orderedAccountGroups.flatMap(group => group.rows);
    const groupedIds = new Set(grouped.map(row => row.id));
    return {
      rows: [...grouped, ...all.filter(row => !groupedIds.has(row.id))],
      caseRows,
      caseOrder: [],
      orderedAccountGroups,
    };
  }, [listed, accountGroups, cases, grouping, sort, context, spendingByAccount, suspended]);
  const accountTableGroups = (): DataTableGroup[] =>
    orderedAccountGroups.map(group => ({
      id: group.userId,
      rowIds: group.rows.map(row => row.id),
      header: visibleCount => (
        <Stack direction="row" gap={1} alignItems="center" flexWrap="wrap">
          <AccountLine
            userId={group.userId}
            context={context}
            linkTestId={`shadow-detection-group-user-link-${group.userId}`}
            testId={`shadow-detection-group-account-${group.userId}`}
            spending={accountHeaderSpending(group.userId, spendingByAccount, mayHideDetections)}
          />
          <Typography level="body-xs" sx={muted}>
            {visibleCount === group.rows.length
              ? countOf(group.rows.length, 'detection')
              : `${visibleCount.toLocaleString()} of ${countOf(group.rows.length, 'detection')} on this page`}
          </Typography>
        </Stack>
      ),
    }));
  const caseTableGroups = (): DataTableGroup[] =>
    caseOrder.map(item => {
      if (typeof item !== 'number') return { id: `detection-${item.id}`, rowIds: [item.id] };
      const entry = cases[item];
      return detectionCaseGroup({
        entry,
        rows: caseRows[item],
        view: caseViewOf(openCases, entry),
        onViewChange: view => setOpenCases(current => withCaseView(current, entry, view)),
        facts: caseFacts,
        briefs: context.briefs,
        detectorLabel: row => DETECTOR_LABELS[row.detector],
        renderTime: at => <Time iso={at.toISOString()} now={now} />,
        actions: caseActions(caseRows[item]),
        spending: caseSpending(entry.accounts, spendingByAccount, suspended, mayHideDetections),
        now,
        mayHideDetections,
      });
    });
  const selectedRows = selection.mode === 'allMatching' ? rows : rows.filter(row => selection.ids.includes(row.id));
  const suspendPlan = bulkSuspendPlan(selectedRows);
  // The bar counts only selected rows still listed: a row graded one by one or filtered out stays in
  // `selection.ids`, and counting it would arm a bulk dialog with nothing to grade.
  const listedSelection: AdminSelection =
    selection.mode === 'allMatching' ? selection : { mode: 'explicit', ids: selectedRows.map(row => row.id) };

  /** The next unreviewed row after `current` in table order, skipping the ones just graded. */
  const nextUnreviewed = (current: ShadowDetectionRow, graded: readonly string[]) => {
    const skip = new Set([current.id, ...graded]);
    const index = rows.findIndex(row => row.id === current.id);
    return [...rows.slice(index + 1), ...rows.slice(0, Math.max(index, 0))].find(
      row => !row.verdict && !skip.has(row.id)
    );
  };
  /** Opens the case a detection is in, far enough to show its row. */
  const revealInCase = (target: ShadowDetectionRow) => {
    const index = caseRows.findIndex(members => members.some(row => row.id === target.id));
    if (index < 0) return;
    const position = caseRows[index].findIndex(row => row.id === target.id);
    setOpenCases(current => {
      const view = caseViewOf(current, cases[index]) ?? OPENED_CASE;
      return withCaseView(current, cases[index], {
        ...view,
        allDetections: view.allDetections || position >= CASE_PREVIEW_COUNT,
      });
    });
  };
  const nextAfterGrading = grading ? nextUnreviewed(grading.row, []) : undefined;
  // The summary ignores the filters, so the last one still holds while a new filter loads.
  const [lastSummary, setLastSummary] = useState(detections.data?.summary);
  if (detections.data && detections.data.summary !== lastSummary) setLastSummary(detections.data.summary);
  const serverSummary = detections.data?.summary ?? lastSummary;
  const summary = (serverSummary ?? [])
    .filter(row => !detector || row.detector === detector)
    .sort((a, b) => a.detector.localeCompare(b.detector) || b.policyVersion - a.policyVersion);

  // From the server's summary, so neither the filters nor the list limit changes it.
  const waitingCount = serverSummary?.reduce((total, row) => total + row.unreviewed, 0);

  const toggleRowDetails = (id: string) =>
    setOpenRows(current => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  const columns: readonly DataColumn<ShadowDetectionRow>[] = [
    {
      id: 'who',
      label: 'Who',
      wrap: true,
      render: row => (
        <WhoCell
          who={whoLabel(row, context)}
          flaggedBy={DETECTOR_LABELS[row.detector]}
          lastSeen={<Time iso={lastSeen([row]).toISOString()} now={now} />}
          open={openRows.has(row.id)}
          onToggle={() => toggleRowDetails(row.id)}
          panelId={rowPanelId(row)}
          toggleTestId={`shadow-detection-details-btn-${row.id}`}
        >
          <InactiveChip row={row} context={context} />
        </WhoCell>
      ),
      width: '12.75rem',
    },
    {
      id: 'reason',
      label: 'Why it was flagged',
      wrap: true,
      render: row => (
        <FlagReason
          rowId={row.id}
          brief={context.briefs.get(row.id)}
          summary={row.summary}
          accountCount={new Set(row.userIds).size}
          reviewed={!!row.verdict}
        />
      ),
    },
    {
      id: 'credits',
      label: 'Credits left',
      numeric: true,
      render: row => {
        const userIds = [...new Set(row.userIds)];
        return (
          <CreditsLeftCell
            credits={userIds.length > 0 ? totalCredits(userIds, context.accounts) : undefined}
            spending={detectionSpending(row, context)}
            testId={`shadow-detection-credits-${row.id}`}
          />
        );
      },
      width: '8.75rem',
    },
    {
      id: 'lastSeen',
      label: 'Last seen',
      render: row => <Time iso={lastSeen([row]).toISOString()} now={now} />,
      width: '7rem',
    },
    {
      id: 'verdict',
      label: 'Verdict',
      render: row => {
        const { a, o } = decisions(row);
        const activeCount = keepActive.activeByCase.get(row.id)?.size ?? 0;
        return (
          <Stack gap={0.25} alignItems="flex-start" sx={{ minWidth: 0 }}>
            {row.verdict ? (
              <VerdictChip
                verdict={row.verdict}
                automated={isAutomationVerdict(row)}
                testId={`shadow-detection-verdict-${row.id}`}
              />
            ) : (
              <Typography level="body-sm" sx={muted} data-testid={`shadow-detection-verdict-${row.id}`}>
                Not reviewed
              </Typography>
            )}
            {row.verdict === 'confirmed_abuse' && activeCount > 0 && (
              <StatusChip
                tone="warn"
                label={`${activeCount.toLocaleString()} still active`}
                data-testid={`shadow-detection-still-active-${row.id}`}
              />
            )}
            <RowVerdictAttribution row={row} reviewers={context.reviewers} />
            <AiSuggestion
              variant="row"
              suggestion={advisorySuggestion(row, advisories)}
              onAccept={a}
              onOverride={o}
              data-testid={`shadow-detection-ai-${row.id}`}
            />
          </Stack>
        );
      },
      width: '9rem',
      wrap: true,
    },
  ];

  const reviewButton = (row: ShadowDetectionRow, testId: string) => (
    <AdminPermissionAction requirement="users:moderate">
      {disabled => (
        <Button
          size="sm"
          variant="outlined"
          color="neutral"
          disabled={disabled}
          data-testid={testId}
          onClick={() => setGrading({ row })}
          sx={{
            ...adminFocus,
            // The admin skin strips the outline from buttons in table rows; here it is the row's main step.
            '&&&': {
              borderColor: 'admin.borderStrong',
              bgcolor: 'admin.surface',
              '&:hover': { bgcolor: 'admin.hover' },
            },
          }}
        >
          {row.verdict ? 'View review' : 'Review'}
        </Button>
      )}
    </AdminPermissionAction>
  );
  /** Starts a case at its first unreviewed detection in the shown order; Save and next carries on from there. */
  const caseActions = (members: readonly ShadowDetectionRow[]) => {
    const first = members.find(row => !row.verdict);
    return first && reviewButton(first, `detection-case-review-btn-${first.id}`);
  };

  const rowActions = (row: ShadowDetectionRow) => (
    <>
      {(row.detector === 'accountCampaign' ||
        row.detector === 'completionSequence' ||
        row.detector === 'completionSynchrony') && (
        <WatchAccountsButton
          userIds={row.userIds}
          sourceDetectionId={row.id}
          label="Watch"
          icon={<VisibilityOutlinedIcon />}
          incomplete={row.group?.truncated}
          incompleteHint={CAPPED_GROUP_HINT}
        />
      )}
      {reviewButton(row, `shadow-detection-grade-btn-${row.id}`)}
    </>
  );

  const tableGroups =
    grouping === 'account' ? accountTableGroups() : grouping === 'case' ? caseTableGroups() : undefined;
  const filtered = detector !== undefined || verdict !== 'unreviewed';
  // Says how the list relates to the Review tab's number, so only while the list is everything waiting.
  const waitingLine = (() => {
    if (!listed?.length) return null;
    if (filtered || detections.data?.truncated || grouping !== 'case') return null;
    return `${countOf(caseOrder.length, 'case')}, from ${countOf(listed.length, 'detection')} waiting for a verdict`;
  })();
  const activeAccounts = stillActive?.userIds.length;
  const queueDone = {
    title: activeAccounts === 0 ? 'All caught up' : 'No cases left to review',
    description:
      activeAccounts === undefined
        ? 'Every detection has a verdict.'
        : activeAccounts === 0
          ? 'Every detection has a verdict, and no accounts are waiting to be suspended.'
          : `Every detection has a verdict, but ${countOf(activeAccounts, 'confirmed account')} ${
              activeAccounts === 1 ? 'is' : 'are'
            } still active.${canGrade ? ` Suspend ${activeAccounts === 1 ? 'it' : 'them'} above.` : ''}`,
  };
  const emptyTitle =
    verdict === ALL_VERDICTS_FILTER
      ? 'No detections recorded'
      : verdict === 'unreviewed'
        ? 'No unreviewed detections'
        : verdict === 'automated'
          ? 'No detections graded by automation'
          : `No detections graded ${VERDICT_DISPLAY[verdict].label.toLowerCase()}`;

  return (
    <Stack
      spacing={ADMIN_REGION_GAP}
      sx={{ bgcolor: 'admin.canvas', color: 'admin.ink', borderRadius: 'md', minWidth: 0 }}
      data-testid="admin-shadow-detections-tab"
    >
      <AdminPageHeader
        title="Detections"
        description="Decide which flagged accounts are abuse. A verdict does not change an account; suspending does."
        actionsBesideTitle
        actions={
          <Button
            size="sm"
            variant="plain"
            color="neutral"
            aria-label="How this page works"
            startDecorator={<HelpOutlineIcon />}
            onClick={() => setGuideOpen(true)}
            data-testid="shadow-detection-guide-btn"
            sx={{ '--Button-gap': { xs: '0px', sm: '0.375rem' }, minWidth: { xs: '2.75rem', sm: 0 } }}
          >
            <Box component="span" sx={{ display: { xs: 'none', sm: 'inline' } }}>
              How this page works
            </Box>
          </Button>
        }
      />
      {notice && (
        <Alert
          color="warning"
          data-testid="shadow-detection-bulk-notice"
          endDecorator={
            <Button
              size="sm"
              variant="plain"
              color="neutral"
              onClick={() => setNotice(null)}
              data-testid="shadow-detection-bulk-notice-dismiss-btn"
            >
              Dismiss
            </Button>
          }
        >
          {notice}
        </Alert>
      )}
      <ViewTabs
        aria-label="Detections views"
        data-testid="shadow-detection-views"
        views={[
          { id: 'review', label: 'Review', count: waitingCount },
          ...(canWatch ? [{ id: 'watching', label: 'Watching' }] : []),
          { id: 'accuracy', label: 'Detector accuracy' },
        ]}
        activeId={activeView}
        onSelect={id => updateView({ view: id === 'review' ? '' : id })}
      />
      {activeView === 'review' && (
        <>
          <DetectionsFirstVisitSteps onOpenGuide={() => setGuideOpen(true)} />
          <ConfirmedStillActiveAlert onReview={setBulkSuspend} />
          {detections.data?.truncated && (
            <Alert color="warning" data-testid="shadow-detection-truncated">
              Showing the {SHADOW_DETECTION_LIST_LIMIT.toLocaleString()} most recent detections. Narrow the filters to
              see older ones.
            </Alert>
          )}
          <Stack direction="row" gap={1} alignItems="center" justifyContent="space-between" flexWrap="wrap">
            <FilterBar
              search={false}
              state={{
                ...view,
                filters: { detector: detector ?? '', verdict: verdict === ALL_VERDICTS_FILTER ? '' : verdict },
              }}
              onChange={patch => {
                if (!patch.filters) return;
                // Clearing the verdict chip means every verdict; an absent value would mean the Unreviewed default.
                updateView({
                  filters: {
                    detector: patch.filters.detector ?? '',
                    verdict: patch.filters.verdict || ALL_VERDICTS_FILTER,
                  },
                  view: '',
                });
                setSelection(EMPTY_SELECTION);
              }}
              filters={[
                DETECTOR_FILTER,
                {
                  id: 'verdict',
                  label: 'Verdict',
                  options: (
                    ['unreviewed', ...SHADOW_DETECTION_VERDICTS, 'automated', ALL_VERDICTS_FILTER] as const
                  ).map(value => ({
                    value,
                    label: VERDICT_FILTER_LABELS[value],
                  })),
                },
              ]}
            />
            <Stack direction="row" gap={1} alignItems="center" flexWrap="wrap">
              <SortMenu value={sort} onChange={setSort} />
              <Stack direction="row" gap={1} alignItems="center">
                <Typography level="body-xs" aria-hidden sx={muted}>
                  Group by
                </Typography>
                <SegmentedControl
                  options={DETECTION_GROUPINGS}
                  value={grouping}
                  onChange={setGrouping}
                  aria-label="Group by"
                  data-testid="shadow-detection-group-by"
                />
              </Stack>
            </Stack>
          </Stack>
          {waitingLine && (
            <Typography level="body-sm" sx={muted} data-testid="shadow-detection-waiting-line">
              {waitingLine}
            </Typography>
          )}
          <DataTable
            rows={rows}
            columns={columns}
            label="Shadow detections"
            getRowId={row => row.id}
            selection={selection}
            onSelectionChange={setSelection}
            groups={tableGroups}
            pageResetKey={JSON.stringify([detector, verdict, grouping, sort])}
            testId="shadow-detection-table"
            rowTestId={row => `shadow-detection-row-${row.id}`}
            loading={detections.isPending}
            error={detections.error ? "Couldn't load detections." : undefined}
            onRetry={() => void detections.refetch()}
            onRowActivate={row => setGrading({ row })}
            rowActions={rowActions}
            alwaysShowRowActions
            rowDetails={row =>
              openRows.has(row.id) ? <DetectionRowDetails row={row} context={context} now={now} /> : undefined
            }
            // Watch on campaign rows, then "View review" at its widest.
            actionsWidth="9.75rem"
            rowShortcuts={decisions}
            // Fixed-width columns (incl. the 2.75rem selection and 9.75rem row-action columns) total 50rem,
            // leaving "Why it was flagged" a 17.75rem floor; keep in sync with the column widths above and in
            // DataTable. Narrower screens scroll sideways; phones stack the rows (`phoneLayout`).
            minWidth="67.75rem"
            phoneLayout={PHONE_LAYOUT}
            empty={
              filtered ? (
                <EmptyState
                  title={emptyTitle}
                  action={
                    <Button
                      variant="outlined"
                      data-testid="shadow-detection-reset-btn"
                      onClick={() => updateView({ filters: {}, view: '' })}
                    >
                      Clear filters
                    </Button>
                  }
                />
              ) : (
                <EmptyState
                  title={queueDone.title}
                  description={queueDone.description}
                  action={
                    <Stack direction="row" gap={1} flexWrap="wrap" justifyContent="center">
                      <Button
                        variant="outlined"
                        data-testid="shadow-detection-past-verdicts-btn"
                        onClick={() => updateView({ filters: { verdict: ALL_VERDICTS_FILTER } })}
                      >
                        See past verdicts
                      </Button>
                      <Button
                        variant="plain"
                        color="neutral"
                        loading={detections.isFetching || stillActiveRead.isFetching}
                        data-testid="shadow-detection-refresh-btn"
                        onClick={() => {
                          void detections.refetch();
                          void stillActiveRead.refetch();
                        }}
                      >
                        Refresh
                      </Button>
                    </Stack>
                  }
                />
              )
            }
          />
          <BulkActionBar
            selection={listedSelection}
            totalMatching={rows.length}
            selectAllLabel={
              detections.data?.truncated ? `Select all ${rows.length.toLocaleString()} loaded` : undefined
            }
            onSelectAllMatching={() => setSelection({ mode: 'allMatching' })}
            onClear={() => setSelection(EMPTY_SELECTION)}
          >
            <AdminPermissionAction requirement="users:moderate">
              {disabled => (
                <Button
                  size="sm"
                  disabled={disabled || selectedRows.length === 0}
                  onClick={() => {
                    if (selectedRows.length > 0) setBulkGrading([...selectedRows]);
                  }}
                  data-testid="shadow-detection-bulk-grade-btn"
                >
                  Record verdict
                </Button>
              )}
            </AdminPermissionAction>
            <DetectionBulkSuspendButton plan={suspendPlan} onOpen={() => setBulkSuspend(suspendPlan)} />
          </BulkActionBar>
        </>
      )}
      {activeView === 'watching' && <CampaignWatchesPanel />}
      {activeView === 'accuracy' && (
        <>
          <FilterBar
            search={false}
            state={{ ...view, filters: { detector: detector ?? '' } }}
            // Only the detector is shown here, so the Review view's verdict filter is left alone.
            onChange={patch => {
              if (patch.filters)
                updateView({ filters: { ...view.filters, detector: patch.filters.detector ?? '' }, view: 'accuracy' });
            }}
            filters={[DETECTOR_FILTER]}
          />
          <DetectorAccuracyTable
            summary={summary}
            loading={!serverSummary && detections.isPending}
            error={detections.isError && summary.length === 0 ? "Couldn't load detector accuracy." : undefined}
            onRetry={() => void detections.refetch()}
            empty={
              <EmptyState
                title={detector ? 'No detections recorded for this detector' : 'No detections recorded yet'}
                action={
                  <Button
                    variant="outlined"
                    data-testid="shadow-detection-accuracy-reset-btn"
                    onClick={() => {
                      if (detector) updateView({ filters: { ...view.filters, detector: '' }, view: 'accuracy' });
                      else void detections.refetch();
                    }}
                  >
                    {detector ? 'Clear filters' : 'Refresh'}
                  </Button>
                }
              />
            }
          />
          <VerdictEvalPanel />
        </>
      )}
      {guideOpen && <DetectionsGuideDialog onClose={() => setGuideOpen(false)} />}
      {grading && (
        <VerdictDialog
          row={grading.row}
          now={now}
          context={context}
          onClose={() => setGrading(null)}
          onRowChange={row => setGrading({ row })}
          onNext={
            nextAfterGrading
              ? graded => {
                  const next = nextUnreviewed(grading.row, graded);
                  if (next) revealInCase(next);
                  setGrading(next ? { row: next } : null);
                }
              : undefined
          }
          onBulkResult={result => {
            setNotice(bulkResultNotice(result));
            if (result.failed.length > 0) setSelection({ mode: 'explicit', ids: result.failed });
          }}
          initialVerdict={grading.prefill === 'accept' ? 'confirmed_abuse' : undefined}
          initialReason={grading.prefill === 'accept' ? ACCEPTED_AI_REASON : undefined}
          initialOverriding={grading.prefill === 'override'}
          advisoryAssessmentId={grading.advisoryAssessmentId}
        />
      )}
      {keepingActive && <KeepActiveDialog userId={keepingActive} onClose={() => setKeepingActive(null)} />}
      {bulkSuspend && (
        <DetectionBulkSuspendDialog
          plan={bulkSuspend}
          onClose={() => {
            setBulkSuspend(null);
            void stillActiveRead.refetch();
          }}
          onDone={outcome => {
            setSelection(EMPTY_SELECTION);
            setNotice(bulkSuspendNotice(bulkSuspend, outcome));
          }}
        />
      )}
      {bulkGrading && (
        <BulkVerdictDialog
          rows={bulkGrading}
          onClose={() => setBulkGrading(null)}
          onDone={result => {
            setBulkGrading(null);
            setSelection({ mode: 'explicit', ids: result.failed });
            setNotice(bulkResultNotice(result));
          }}
        />
      )}
    </Stack>
  );
};

export default ShadowDetectionsTab;
