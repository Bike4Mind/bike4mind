import React from 'react';
import { Alert, Box, Button, Stack, Tooltip, Typography } from '@mui/joy';
import OpenInNewIcon from '@mui/icons-material/OpenInNew';
import { Link } from '@tanstack/react-router';
import {
  ADMIN_TAB_PARAM,
  PAYMENT_REVIEW_LIST_LIMIT,
  PAYMENT_REVIEW_OVERDUE_MS,
  PAYMENT_REVIEW_STATES,
} from '@bike4mind/common';
import type { AdminStatusTone } from '@client/app/utils/themes/admin';
import {
  AdminPageHeader,
  DataTable,
  EmptyState,
  FilterBar,
  StatusChip,
  formatMoney,
  formatUtc,
  relativeTime,
  useAdminListUrlState,
  type DataColumn,
  type DataTablePhoneLayout,
} from './shared';
import { ADMIN_REGION_GAP } from './shared/adminStyles';
import { useUser } from '@client/app/contexts/UserContext';
import { AdminTab } from './adminSidebarConfig';
import { canOpenAdminTab } from './adminTabPermissions';
import { ADMIN_ORGANIZATIONS_TAB_SLUG, ORGS_ORG_ID_PARAM } from './organizationsTabSearch';
import { ALL_PAYMENT_REVIEW_STATES, RADAR_REVIEW_SEARCH_KEYS, readPaymentReviewFilters } from './paymentReviewSearch';
import { usePaymentReviews, type PaymentReviewRow } from '@client/app/hooks/data/paymentReviews';

type Chip = { tone: AdminStatusTone; label: string };

const STATE_LABELS = { open: 'Open', closed: 'Closed' } as const;

// Keyed by Stripe's values; ones Stripe adds later fall back below.
const CLOSED_CHIPS = new Map<string, Chip>([
  ['approved', { tone: 'good', label: 'Approved' }],
  ['refunded', { tone: 'neutral', label: 'Refunded' }],
  ['refunded_as_fraud', { tone: 'bad', label: 'Refunded as fraud' }],
  ['disputed', { tone: 'bad', label: 'Disputed' }],
]);
const RISK_CHIPS = new Map<string, Chip>([
  ['normal', { tone: 'neutral', label: 'Normal' }],
  ['elevated', { tone: 'warn', label: 'Elevated' }],
  ['highest', { tone: 'bad', label: 'Highest' }],
]);

const PHONE_LAYOUT: DataTablePhoneLayout = {
  areas: '"customer customer amount" "openedAt openedAt openedAt" "risk state state" "decision decision decision"',
  columns: 'auto minmax(0, 1fr) auto',
  hidden: ['why'],
};

const muted = { color: 'admin.inkMuted' } as const;
/** Phone rows have no column gap, so a cell that follows another adds its own. */
const phoneGap = { ml: { xs: 1, sm: 0 } } as const;
/** On phones, opened and why read as one small muted line: "3 hours ago - Radar rule". */
const phoneMeta = { color: { xs: 'admin.inkMuted', sm: 'inherit' }, fontSize: { xs: 'xs', sm: 'sm' } } as const;
/** DataTable grows only its buttons to 44 px on phones; these are links. */
const phoneTarget = { minHeight: { xs: '2.75rem', sm: '2rem' } } as const;
const externalIcon = <OpenInNewIcon sx={{ fontSize: 14 }} />;

const stripeDashboard = (livemode: boolean) => `https://dashboard.stripe.com${livemode ? '' : '/test'}`;

/** Stripe opens a payment page by payment intent or, for a payment without one, by charge. */
export const stripeReviewUrl = (
  row: Pick<PaymentReviewRow, 'paymentIntentId' | 'chargeId' | 'stripeReviewId' | 'livemode'>
): string => {
  const paymentId = row.paymentIntentId ?? row.chargeId;
  return paymentId
    ? `${stripeDashboard(row.livemode)}/payments/${encodeURIComponent(paymentId)}`
    : `${stripeDashboard(row.livemode)}/radar/reviews/${encodeURIComponent(row.stripeReviewId)}`;
};

const stateChip = (row: PaymentReviewRow, now: number): Chip => {
  if (row.closedAt) return CLOSED_CHIPS.get(row.closedReason ?? '') ?? { tone: 'neutral', label: 'Closed' };
  return now - Date.parse(row.openedAt) > PAYMENT_REVIEW_OVERDUE_MS
    ? { tone: 'warn', label: 'Over 1 day' }
    : { tone: 'neutral', label: 'Open' };
};

const openedReasonLabel = (reason: string): string => (reason === 'manual' ? 'Sent by a teammate' : 'Radar rule');

const customerLabel = (row: PaymentReviewRow): string =>
  row.subject === 'unmatched' ? 'No match' : row.customerName || row.customerEmail || row.subjectId || 'No match';

const customerDetail = (row: PaymentReviewRow): string | null => {
  if (row.subject === 'unmatched') return 'No customer found';
  if (row.subject === 'organization') return 'Organization';
  return row.customerName ? row.customerEmail : null;
};

const OpenedCell: React.FC<{ row: PaymentReviewRow; now: number }> = ({ row, now }) => {
  const date = new Date(row.openedAt);
  return (
    <Tooltip title={formatUtc(date)}>
      <Typography component="time" dateTime={date.toISOString()} level="body-sm" noWrap sx={phoneMeta}>
        {relativeTime(date, now)}
        <Box component="span" sx={{ display: { sm: 'none' } }}>
          {` - ${openedReasonLabel(row.openedReason)}`}
        </Box>
      </Typography>
    </Tooltip>
  );
};

const CustomerCell: React.FC<{ row: PaymentReviewRow; canOpenOrganizations: boolean }> = ({
  row,
  canOpenOrganizations,
}) => {
  const label = customerLabel(row);
  const detail = customerDetail(row);
  const testId = `payment-review-customer-${row.id}`;
  const linkText = (
    <Typography level="body-sm" noWrap sx={{ color: 'admin.link' }}>
      {label}
    </Typography>
  );
  const linkStyle = { textDecoration: 'none', minWidth: 0, maxWidth: '100%' } as const;
  return (
    <Stack alignItems="flex-start" sx={{ minWidth: 0 }}>
      {row.subject === 'user' && row.subjectId ? (
        <Link to="/admin/users/$userId" params={{ userId: row.subjectId }} data-testid={testId} style={linkStyle}>
          {linkText}
        </Link>
      ) : row.subject === 'organization' && row.subjectId && canOpenOrganizations ? (
        <Link
          to="/admin"
          search={{ [ADMIN_TAB_PARAM]: ADMIN_ORGANIZATIONS_TAB_SLUG, [ORGS_ORG_ID_PARAM]: row.subjectId }}
          data-testid={testId}
          style={linkStyle}
        >
          {linkText}
        </Link>
      ) : (
        <Typography level="body-sm" sx={{ color: 'admin.ink' }} data-testid={testId}>
          {label}
        </Typography>
      )}
      {detail && (
        <Typography level="body-xs" noWrap sx={{ ...muted, maxWidth: '100%' }}>
          {detail}
        </Typography>
      )}
    </Stack>
  );
};

const RiskCell: React.FC<{ row: PaymentReviewRow }> = ({ row }) => {
  const chip = RISK_CHIPS.get(row.riskLevel ?? '');
  return (
    <Stack direction="row" alignItems="center" gap={0.75} data-testid={`payment-review-risk-${row.id}`}>
      {chip ? (
        <StatusChip {...chip} />
      ) : (
        <Typography level="body-sm" sx={muted}>
          Not reported
        </Typography>
      )}
      {chip && row.riskScore !== null && (
        <Typography level="body-xs" sx={muted}>
          {row.riskScore}
        </Typography>
      )}
    </Stack>
  );
};

const DecisionCell: React.FC<{ row: PaymentReviewRow }> = ({ row }) => (
  <Button
    component="a"
    href={stripeReviewUrl(row)}
    target="_blank"
    rel="noopener noreferrer"
    size="sm"
    variant="outlined"
    color="neutral"
    endDecorator={externalIcon}
    aria-label={`Open in Stripe: ${customerLabel(row)}, ${formatMoney(row.amount, row.currency)} (opens in a new tab)`}
    data-testid={`payment-review-open-stripe-btn-${row.id}`}
    sx={{
      width: { xs: '100%', sm: 'auto' },
      // The admin skin sets a button's height and strips its outline in table rows; here it is the row's main step.
      '&&&': {
        ...phoneTarget,
        borderColor: 'admin.borderStrong',
        bgcolor: 'admin.surface',
        '&:hover': { bgcolor: 'admin.hover' },
      },
    }}
  >
    Open in Stripe
  </Button>
);

/**
 * Payments Stripe Radar put into review. Approving and refunding stay in Stripe; a review leaves this
 * list once Stripe reports it closed.
 */
export const PaymentReviewsTab: React.FC = () => {
  const [view, updateView] = useAdminListUrlState(RADAR_REVIEW_SEARCH_KEYS);
  const query = readPaymentReviewFilters(view.filters);
  const { currentUser } = useUser();
  // The Organizations tab needs more than this page does; a link there would bounce straight back.
  const canOpenOrganizations = canOpenAdminTab(currentUser, AdminTab.Organizations);
  const reviews = usePaymentReviews(query);
  // Ages are as of the last load, so returning to the page moves them on.
  const now = reviews.dataUpdatedAt;

  const columns: readonly DataColumn<PaymentReviewRow>[] = [
    {
      id: 'openedAt',
      label: 'Opened',
      render: row => <OpenedCell row={row} now={now} />,
      width: '8.5rem',
    },
    {
      id: 'customer',
      label: 'Customer',
      render: row => <CustomerCell row={row} canOpenOrganizations={canOpenOrganizations} />,
    },
    {
      id: 'amount',
      label: 'Amount',
      render: row => (
        <Typography level="body-sm" sx={{ fontWeight: { xs: 600, sm: 'inherit' } }}>
          {formatMoney(row.amount, row.currency)}
        </Typography>
      ),
      numeric: true,
      width: '7rem',
    },
    { id: 'risk', label: 'Radar risk', render: row => <RiskCell row={row} />, width: '9rem' },
    {
      id: 'why',
      label: 'Why',
      render: row => (
        <Typography level="body-sm" noWrap>
          {openedReasonLabel(row.openedReason)}
        </Typography>
      ),
      width: '10rem',
    },
    {
      id: 'state',
      label: 'State',
      render: row => (
        <Stack direction="row" sx={phoneGap}>
          <StatusChip {...stateChip(row, now)} data-testid={`payment-review-state-${row.id}`} />
        </Stack>
      ),
      width: '9.5rem',
    },
    { id: 'decision', label: 'Decision', render: row => <DecisionCell row={row} />, width: '10.5rem' },
  ];

  const resetFilters = () => updateView({ filters: {}, view: '' });
  const closedOnly = query.state === 'closed';

  return (
    <Stack
      spacing={ADMIN_REGION_GAP}
      sx={{ bgcolor: 'admin.canvas', color: 'admin.ink', borderRadius: 'md', minWidth: 0 }}
      data-testid="admin-payment-reviews-tab"
    >
      <AdminPageHeader
        title="Payment reviews"
        count={reviews.data?.openCount}
        description="Payments Stripe wants a person to check. The customer has usually been charged already. Approve or refund each one in Stripe and it clears here."
        actions={
          // Kept while the list loads or fails, when Stripe is the only way to the reviews.
          <Button
            component="a"
            href={`${stripeDashboard(reviews.data?.livemode ?? true)}/radar/reviews`}
            target="_blank"
            rel="noopener noreferrer"
            variant="outlined"
            color="neutral"
            endDecorator={externalIcon}
            aria-label="Open Stripe queue (opens in a new tab)"
            data-testid="payment-review-open-queue-btn"
            sx={{ minHeight: { xs: '2.75rem', sm: '2.25rem' } }}
          >
            Open Stripe queue
          </Button>
        }
      />
      {reviews.data?.truncated && (
        <Alert color="warning" data-testid="payment-review-truncated">
          Showing the {PAYMENT_REVIEW_LIST_LIMIT.toLocaleString()} {query.state === 'open' ? 'oldest' : 'most recent'}{' '}
          reviews.
        </Alert>
      )}
      <FilterBar
        search={false}
        state={{ ...view, filters: { state: query.state ?? '' } }}
        onChange={patch => {
          // Clearing the chip means every state; an absent value would mean the Open default.
          if (patch.filters) {
            updateView({ filters: { state: patch.filters.state || ALL_PAYMENT_REVIEW_STATES }, view: '' });
          }
        }}
        filters={[
          {
            id: 'state',
            label: 'State',
            options: PAYMENT_REVIEW_STATES.map(value => ({ value, label: STATE_LABELS[value] })),
          },
        ]}
      />
      <DataTable
        rows={reviews.data?.data ?? []}
        columns={columns}
        label="Payment reviews"
        getRowId={row => row.id}
        pageResetKey={query.state ?? ALL_PAYMENT_REVIEW_STATES}
        testId="payment-review-table"
        rowTestId={row => `payment-review-row-${row.id}`}
        loading={reviews.isPending}
        error={reviews.error ? "Couldn't load payment reviews." : undefined}
        onRetry={() => void reviews.refetch()}
        // The fixed columns total 54.5rem, which leaves Customer a 12rem floor.
        minWidth="66.5rem"
        phoneLayout={PHONE_LAYOUT}
        empty={
          closedOnly ? (
            <EmptyState
              title="No reviews match this filter"
              action={
                <Button variant="outlined" data-testid="payment-review-clear-filters-btn" onClick={resetFilters}>
                  Clear filters
                </Button>
              }
            />
          ) : (
            <EmptyState
              title="No payments to review"
              description="Payments appear here when Stripe Radar asks for a review."
              action={
                <Button
                  variant="outlined"
                  data-testid="payment-review-refresh-btn"
                  onClick={() => void reviews.refetch()}
                >
                  Refresh
                </Button>
              }
            />
          )
        }
      />
    </Stack>
  );
};

export default PaymentReviewsTab;
