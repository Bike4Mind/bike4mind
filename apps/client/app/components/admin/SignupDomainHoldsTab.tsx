import { useRef, useState } from 'react';
import {
  Alert,
  Box,
  Button,
  Dropdown,
  IconButton,
  Link,
  Menu,
  MenuButton,
  MenuItem,
  Stack,
  Switch,
  Tooltip,
  Typography,
} from '@mui/joy';
import HelpOutlineIcon from '@mui/icons-material/HelpOutline';
import { MoreHorizontal } from 'lucide-react';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  SIGNUP_DOMAIN_HOLD_REASON_FILTER_KEYS,
  SIGNUP_DOMAIN_HOLD_STATUS_FILTERS,
  type DisposableSourceStatus,
  type SignupDomainHoldAssessment,
  type SignupDomainHoldAutoPolicy,
  type SignupDomainHoldJudgment,
  type SignupDomainHoldReasonFilter,
  type SignupDomainHoldRow,
  type SignupDomainHoldStatusFilter,
  type SignupDomainReview,
} from '@bike4mind/common';
import { PENDING_GRANTS_QUERY_KEY } from '@client/app/hooks/data/adminSignupGrant';
import { adminActionCountsQueryKey } from '@client/app/hooks/data/adminActionCounts';
import { api } from '@client/app/contexts/ApiContext';
import { getErrorMessage } from '@client/app/utils/error';
import {
  ADMIN_REASON_PRESETS,
  ActionDialog,
  AdminPageHeader,
  DataTable,
  EmptyState,
  FilterBar,
  StatusChip,
  ViewTabs,
  useAdminListUrlState,
} from './shared';
import { useMissingAdminPermission } from './shared/MissingPermission';
import { RelativeTime } from './shared/EntityHeader';
import { ADMIN_REGION_GAP } from './shared/adminStyles';
import type { AdminStatusTone } from '@client/app/utils/themes/admin';
import { SIGNUP_DOMAIN_HOLDS_SEARCH_KEYS } from './signupDomainHoldsSearch';

const QUERY_KEY = ['signup-domain-holds'];
const ENDPOINT = '/api/admin/signup-domain-holds';
const PAGE_SIZE = 25;
const STALE_HOLD_MS = 24 * 60 * 60 * 1000;
const STATUS_LABELS: Record<SignupDomainHoldStatusFilter, string> = {
  pending: 'Pending',
  blocked: 'Blocked',
  released: 'Released',
  all: 'All',
};
const REASON_LABELS: Record<SignupDomainHoldReasonFilter, string> = {
  'young-domain': 'Young domain',
  'disposable-aggregate': 'Aggregate disposable list',
  'disposable-list': 'Disposable list',
  'burner-mx': 'Disposable mail provider',
  'signup-burst': 'Signup burst',
};
const HOLD_STATUS_CHIPS: Record<SignupDomainReview['status'], { label: string; tone: AdminStatusTone }> = {
  held_pending_review: { label: 'Pending review', tone: 'warn' },
  blocked: { label: 'Blocked', tone: 'bad' },
  released: { label: 'Released', tone: 'good' },
};
const EMPTY_LABELS: Record<SignupDomainHoldStatusFilter, string> = {
  pending: 'No holds are waiting for a decision.',
  blocked: 'No confirmed holds in this view.',
  released: 'No released holds in this view.',
  all: 'No signup domains are held.',
};

type DecisionInput = {
  domain: string;
  action: 'confirm' | 'release';
  afterUserId?: string;
  // Only the explicit Release dialog sends this, so a payout retry never takes over an automated release.
  overrideAutoDecision?: boolean;
};

// An automated decision stays open to an admin's Confirm or Release (a takeover), and an automated release can
// retry its own payout. An admin's own release is final and only offers to retry its pending grants.
const isAdminReleased = (review: SignupDomainReview) => review.status === 'released' && !review.autoDecision;
const isAutoReleased = (review: SignupDomainReview) => review.status === 'released' && !!review.autoDecision;
const isAutoBlocked = (review: SignupDomainReview) => review.status === 'blocked' && !!review.autoDecision;
const canConfirm = (review: SignupDomainReview) => review.status === 'held_pending_review' || !!review.autoDecision;
const CONFIRM_EFFECT =
  'New signups from this domain will be refused. Accounts that already exist keep working and get no signup credits. You can release the hold at any time.';
// Null means the status never disables Confirm.
const CONFIRM_SETTLED_HINTS: Record<SignupDomainReview['status'], string | null> = {
  held_pending_review: null,
  blocked: 'Already confirmed by an admin',
  released: 'Already released by an admin',
};
type DecisionResult = {
  status: 'blocked' | 'released';
  creditsReleased: number;
  remaining: number;
  nextCursor: string | null;
};

type HoldsResponse = {
  data: SignupDomainHoldRow[];
  total: number;
  counts: Record<SignupDomainHoldStatusFilter, number>;
  settledVisibleDays: number;
  sources: DisposableSourceStatus[];
  intelCacheSize: number;
};

const isStatusFilter = (value: string): value is SignupDomainHoldStatusFilter =>
  (SIGNUP_DOMAIN_HOLD_STATUS_FILTERS as readonly string[]).includes(value);
const isReasonFilter = (value: string): value is SignupDomainHoldReasonFilter =>
  (SIGNUP_DOMAIN_HOLD_REASON_FILTER_KEYS as readonly string[]).includes(value);
const AUTO_POLICY_SOURCES: Record<SignupDomainHoldAutoPolicy, string> = {
  'disposable-aggregate-rule': 'the disposable list rule',
  'advisory-decision': 'the advisory assessment',
};
const autoDecisionLabel = (status: SignupDomainReview['status'], policy: SignupDomainHoldAutoPolicy) =>
  `${status === 'released' ? 'Auto-released' : 'Auto-confirmed'} by ${AUTO_POLICY_SOURCES[policy]}`;
const JUDGMENT_LABELS: Record<SignupDomainHoldJudgment, string> = {
  abuse: 'abuse',
  legitimate: 'legitimate',
  insufficient_evidence: 'insufficient evidence',
};

const assessmentCaption = (assessment: SignupDomainHoldAssessment): string =>
  assessment.outcome === 'judged'
    ? `Advisory verdict: ${JUDGMENT_LABELS[assessment.judgment]} (${Math.round(assessment.confidence * 100)}% confidence)`
    : `Advisory assessment failed (${assessment.failure.replace(/_/g, ' ')}, attempt ${assessment.attempts})`;

// The hold's signupCount is fixed when it is created, so it is not the number of accounts a release pays.
const releaseMessage = ({ creditsReleased, remaining, nextCursor }: DecisionResult): string =>
  remaining > 0 || nextCursor
    ? `Released ${creditsReleased.toLocaleString()} credits. ${remaining.toLocaleString()} pending grants remain; switch the status filter to Released and use Retry pending grants to continue or retry failures.`
    : `Released ${creditsReleased.toLocaleString()} credits.`;

const isJudgedAbuse = (assessment: SignupDomainHoldAssessment | undefined): boolean =>
  assessment?.outcome === 'judged' && assessment.judgment === 'abuse';

function HoldWait({ review }: { review: SignupDomainReview }) {
  const [now] = useState(Date.now);
  const stale = review.status === 'held_pending_review' && now - new Date(review.triggeredAt).getTime() > STALE_HOLD_MS;
  return (
    <Stack direction="row" alignItems="center" gap={1} flexWrap="wrap">
      <RelativeTime prefix="Held" at={review.triggeredAt} data-testid={`signup-domain-held-at-${review.domain}`} />
      {stale && (
        <span data-testid={`signup-domain-stale-${review.domain}`}>
          <StatusChip tone="warn" label="Waiting over 24h" />
        </span>
      )}
    </Stack>
  );
}

export default function SignupDomainHoldsTab() {
  const [view, updateView] = useAdminListUrlState(SIGNUP_DOMAIN_HOLDS_SEARCH_KEYS);
  const status: SignupDomainHoldStatusFilter = isStatusFilter(view.filters.status) ? view.filters.status : 'pending';
  const reason = isReasonFilter(view.filters.reason) ? view.filters.reason : undefined;
  const includeOlder = view.filters.older === 'true';
  const [page, setPage] = useState(1);
  const filterKey = JSON.stringify([status, reason, includeOlder]);
  const [pageKey, setPageKey] = useState(filterKey);
  if (pageKey !== filterKey) {
    setPageKey(filterKey);
    setPage(1);
  }
  const setFilters = (patch: Partial<Record<'status' | 'reason' | 'older', string>>) =>
    updateView({ filters: { ...view.filters, ...patch } });
  const [cursors, setCursors] = useState<Record<string, string | undefined>>({});
  // isPending only flips after a re-render, so a double-click would otherwise send two decisions.
  const decisionInFlight = useRef(false);
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: [...QUERY_KEY, status, reason, includeOlder, page],
    queryFn: async () =>
      (
        await api.get<HoldsResponse>(ENDPOINT, {
          params: { page, status, ...(reason ? { reason } : {}), includeOlder: String(includeOlder) },
        })
      ).data,
    placeholderData: keepPreviousData,
  });
  const total = query.data?.total;
  if (!query.isPlaceholderData && total !== undefined && page > 1 && (page - 1) * PAGE_SIZE >= total)
    setPage(Math.max(1, Math.ceil(total / PAGE_SIZE)));
  const decision = useMutation({
    mutationFn: async (body: DecisionInput) => (await api.post<DecisionResult>(ENDPOINT, body)).data,
    onSuccess: (result, input) => {
      if (result.status === 'released')
        setCursors(current => ({ ...current, [input.domain]: result.nextCursor ?? undefined }));
    },
    onSettled: async (_result, _error, input) => {
      decisionInFlight.current = false;
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: QUERY_KEY }),
        queryClient.invalidateQueries({ queryKey: adminActionCountsQueryKey }),
        ...(input.action === 'release' ? [queryClient.invalidateQueries({ queryKey: PENDING_GRANTS_QUERY_KEY })] : []),
      ]);
    },
  });
  // A failure shows in the Alert below (decision.error), so the promise never rejects.
  const decide = async (input: DecisionInput) => {
    if (decisionInFlight.current) return;
    decisionInFlight.current = true;
    try {
      await decision.mutateAsync(input);
    } catch {
      /* reported through decision.error */
    }
  };
  const release = (review: SignupDomainReview, overrideAutoDecision?: boolean) =>
    decide({
      domain: review.domain,
      action: 'release',
      afterUserId: cursors[review.domain],
      ...(overrideAutoDecision ? { overrideAutoDecision } : {}),
    });
  const missingModerate = useMissingAdminPermission('users:moderate');
  const missingRelease = useMissingAdminPermission({ allOf: ['users:moderate', 'credits:adjust'] });
  // Release and Confirm change what free credits pay out, so they ask first; Retry re-posts a decided release.
  const [reviewing, setReviewing] = useState<{ review: SignupDomainReview; action: 'confirm' | 'release' } | null>(
    null
  );
  const openAll = !reason && status === 'all';
  return (
    <Stack gap={ADMIN_REGION_GAP} data-testid="signup-domain-holds-tab">
      <AdminPageHeader
        title="Signup domain holds"
        count={query.data?.total}
        description={
          <>
            Free signup credits held from domains that look risky. Confirm keeps them held and refuses new signups;
            Release pays them out.
            <Tooltip
              variant="outlined"
              placement="bottom-start"
              sx={{ maxWidth: 480 }}
              title={
                <Typography level="body-sm" component="div">
                  A hold defers the free signup credits of new accounts from a domain that looks risky: a patterned
                  signup burst, a domain only on the aggregate disposable list, a freshly registered domain, or mail run
                  by a disposable provider. Confirm refuses new signups from the domain and keeps pending credits held;
                  it can still be released later. Accounts that already exist are never changed. A hold confirmed
                  automatically only withholds credits until 3 accounts on the domain are suspended for abuse, then it
                  refuses new signups too. Release lifts the refusal, pays out the held grants and exempts the domain
                  from holds permanently; it cannot be re-blocked. Granted balances are never changed. Configure
                  detection in Users settings. Holds from domains only on the aggregate disposable list are confirmed
                  automatically on stages that run scheduled jobs unless that is turned off in Users settings; each is
                  recorded in the Admin Audit Log as a system action and can still be confirmed by an admin or released
                  here. When the advisory assessment is on, a model judges young-domain holds from counts and flags; a
                  confident abuse verdict confirms the hold the same way. A confident legitimate verdict releases the
                  hold only when auto-release is turned on and the hold passes every guard (a real site, Google or
                  Microsoft mail, no disposable-mail wording, known residential networks, few waiting accounts), up to a
                  daily cap; each auto-release is recorded in the Admin Audit Log and pays only the accounts it judged.
                  Its domain stays watched: a burst, or a later signup while the domain is still young, puts it back in
                  this queue. Retry pending grants on an auto-released row pays only those judged accounts; Release
                  takes the release over and exempts the domain for good. Any other verdict leaves it for you.
                  Young-domain holds are rechecked, and one whose domain has since passed the age threshold is marked.
                  Settled holds older than {query.data?.settledVisibleDays ?? 90} days are hidden, never deleted; turn
                  on Include older to see them.
                </Typography>
              }
            >
              <IconButton
                size="sm"
                variant="plain"
                aria-label="About signup domain holds"
                data-testid="signup-domain-holds-help-btn"
                sx={{ '--IconButton-size': '24px', ml: 0.5, verticalAlign: 'middle' }}
              >
                <HelpOutlineIcon sx={{ fontSize: 16 }} />
              </IconButton>
            </Tooltip>
          </>
        }
      />
      <ViewTabs
        aria-label="Hold status"
        data-testid="signup-domain-holds-status"
        activeId={status}
        onSelect={id => {
          if (isStatusFilter(id)) setFilters({ status: id === 'pending' ? '' : id });
        }}
        views={SIGNUP_DOMAIN_HOLD_STATUS_FILTERS.map(id => ({
          id,
          label: STATUS_LABELS[id],
          count: query.data?.counts[id],
        }))}
      />
      <Stack direction="row" flexWrap="wrap" alignItems="center" gap={2}>
        <FilterBar
          search={false}
          state={{ ...view, filters: { reason: reason ?? '' } }}
          onChange={patch => {
            if (patch.filters) setFilters({ reason: patch.filters.reason ?? '' });
          }}
          filters={[
            {
              id: 'reason',
              label: 'Reason',
              options: SIGNUP_DOMAIN_HOLD_REASON_FILTER_KEYS.map(value => ({ value, label: REASON_LABELS[value] })),
            },
          ]}
        />
        <Typography
          component="label"
          level="body-sm"
          startDecorator={
            <Switch
              size="sm"
              checked={includeOlder}
              onChange={event => setFilters({ older: event.target.checked ? 'true' : '' })}
              slotProps={{ input: { 'data-testid': 'signup-domain-holds-include-older-toggle' } }}
            />
          }
        >
          Include older settled holds
        </Typography>
      </Stack>
      {decision.error && <Alert color="danger">{getErrorMessage(decision.error)}</Alert>}
      {decision.data?.status === 'blocked' && (
        <Alert color="success">Domain confirmed; new signups are refused and pending credits remain held.</Alert>
      )}
      {decision.data?.status === 'released' && (
        <Alert color="success" data-testid="signup-domain-holds-release-result">
          {releaseMessage(decision.data)}
        </Alert>
      )}
      <DataTable<SignupDomainHoldRow>
        rows={query.data?.data ?? []}
        getRowId={review => review.domain}
        label="Signup domain holds"
        loading={query.isPending}
        error={query.error ? getErrorMessage(query.error) : undefined}
        onRetry={() => {
          void query.refetch();
        }}
        pagination={false}
        testId="signup-domain-holds-table"
        minWidth="56rem"
        empty={
          <Box data-testid="signup-domain-holds-empty">
            <EmptyState
              title={EMPTY_LABELS[status]}
              action={
                openAll ? (
                  !includeOlder && (
                    <Button
                      size="sm"
                      variant="outlined"
                      color="neutral"
                      onClick={() => setFilters({ older: 'true' })}
                      data-testid="signup-domain-holds-empty-action"
                    >
                      Include older settled holds
                    </Button>
                  )
                ) : (
                  <Button
                    size="sm"
                    variant="outlined"
                    color="neutral"
                    onClick={() => setFilters({ status: 'all', reason: '' })}
                    data-testid="signup-domain-holds-empty-action"
                  >
                    Show all holds
                  </Button>
                )
              }
            />
          </Box>
        }
        rowActions={review => (
          <Dropdown>
            <MenuButton
              slots={{ root: IconButton }}
              slotProps={{ root: { variant: 'plain', size: 'sm', 'aria-label': `Actions for ${review.domain}` } }}
              data-testid={`signup-domain-actions-${review.domain}`}
            >
              <MoreHorizontal size={16} />
            </MenuButton>
            <Menu placement="bottom-end">
              {isAutoReleased(review) && (
                // Pays only the accounts the automated release judged, within budget, and keeps its decision.
                <MenuItem
                  disabled={!!missingRelease || decision.isPending}
                  data-testid={`signup-domain-retry-${review.domain}`}
                  onClick={() => void decide({ domain: review.domain, action: 'release' })}
                >
                  Retry pending grants
                </MenuItem>
              )}
              {isAdminReleased(review) ? (
                <MenuItem
                  disabled={!!missingRelease || decision.isPending}
                  data-testid={`signup-domain-release-${review.domain}`}
                  onClick={() => void release(review)}
                >
                  Retry pending grants
                </MenuItem>
              ) : (
                <MenuItem
                  disabled={!!missingRelease || decision.isPending}
                  data-testid={`signup-domain-release-${review.domain}`}
                  onClick={() => setReviewing({ review, action: 'release' })}
                >
                  Release hold
                </MenuItem>
              )}
              <MenuItem
                color="danger"
                disabled={!!missingModerate || decision.isPending || !canConfirm(review)}
                data-testid={`signup-domain-confirm-${review.domain}`}
                onClick={() => setReviewing({ review, action: 'confirm' })}
              >
                <div>
                  Confirm hold
                  {(missingModerate || !canConfirm(review)) && (
                    <Typography level="body-xs" data-testid={`signup-domain-confirm-hint-${review.domain}`}>
                      {missingModerate ?? CONFIRM_SETTLED_HINTS[review.status]}
                    </Typography>
                  )}
                </div>
              </MenuItem>
            </Menu>
          </Dropdown>
        )}
        columns={[
          {
            id: 'domain',
            label: 'Domain / reason',
            render: review => (
              <>
                <Link
                  href={`https://${review.domain}`}
                  target="_blank"
                  rel="noopener noreferrer nofollow"
                  data-testid={`signup-domain-open-${review.domain}`}
                >
                  {review.domain}
                </Link>
                <Typography level="body-sm">{review.reason}</Typography>
                <HoldWait review={review} />
              </>
            ),
          },
          {
            id: 'signups',
            label: 'Signups / samples',
            render: review => (
              <>
                {review.signupCount}
                <Typography level="body-sm">{review.sampleEmails.join(', ')}</Typography>
              </>
            ),
          },
          {
            id: 'status',
            label: 'Status',
            render: review => (
              <>
                <StatusChip
                  tone={HOLD_STATUS_CHIPS[review.status].tone}
                  label={HOLD_STATUS_CHIPS[review.status].label}
                />
                {review.signupsRefused !== undefined && (
                  <Typography level="body-sm" data-testid={`signup-domain-refusal-${review.domain}`}>
                    {review.signupsRefused ? 'New signups refused' : 'Credits withheld only'}
                  </Typography>
                )}
                {review.autoDecision && (
                  <Typography level="body-sm" data-testid={`signup-domain-auto-decision-${review.domain}`}>
                    {autoDecisionLabel(review.status, review.autoDecision.policy)}{' '}
                    {new Date(review.autoDecision.decidedAt).toLocaleString()}
                  </Typography>
                )}
                {review.status === 'held_pending_review' &&
                  review.domainAgedAt &&
                  !isJudgedAbuse(review.assessment) && (
                    <Stack gap={0.5} sx={{ mt: 0.5 }} data-testid={`signup-domain-aged-${review.domain}`}>
                      <Box>
                        <StatusChip tone="neutral" label="Domain now aged" />
                      </Box>
                      <Typography level="body-sm">
                        Past the young-domain threshold
                        {review.domainRegisteredAt
                          ? ` (registered ${new Date(review.domainRegisteredAt).toLocaleDateString()})`
                          : ''}
                        .
                      </Typography>
                    </Stack>
                  )}
                {review.assessment && (
                  <Typography level="body-sm" data-testid={`signup-domain-assessment-${review.domain}`}>
                    {assessmentCaption(review.assessment)}
                  </Typography>
                )}
              </>
            ),
          },
        ]}
      />
      <Stack direction="row" gap={1} justifyContent="flex-end">
        <Button
          size="sm"
          variant="outlined"
          color="neutral"
          data-testid="signup-domain-holds-previous"
          disabled={page === 1 || query.isPending}
          onClick={() => setPage(current => current - 1)}
        >
          Previous
        </Button>
        <Button
          size="sm"
          variant="outlined"
          color="neutral"
          data-testid="signup-domain-holds-next"
          disabled={query.isPending || page * PAGE_SIZE >= (query.data?.total ?? 0)}
          onClick={() => setPage(current => current + 1)}
        >
          Next
        </Button>
      </Stack>
      <AdminPageHeader level="section" title="Disposable list sources" />
      <DataTable<DisposableSourceStatus>
        rows={query.data?.sources ?? []}
        getRowId={source => source.source}
        label="Disposable list sources"
        testId="signup-domain-holds-sources"
        loading={query.isPending}
        error={query.error ? getErrorMessage(query.error) : undefined}
        onRetry={() => {
          void query.refetch();
        }}
        pagination={false}
        empty={
          <EmptyState
            title="The disposable list refresh has not run yet"
            action={
              <Button
                size="sm"
                variant="outlined"
                color="neutral"
                onClick={() => void query.refetch()}
                data-testid="signup-domain-holds-sources-retry-btn"
              >
                Retry
              </Button>
            }
          />
        }
        columns={[
          { id: 'source', label: 'Source', render: source => source.source },
          { id: 'count', label: 'Domains', numeric: true, render: source => source.count },
          {
            id: 'lastSuccess',
            label: 'Last success',
            render: source => (source.lastSuccessAt ? new Date(source.lastSuccessAt).toLocaleString() : 'never'),
          },
          {
            id: 'lastError',
            label: 'Last error',
            render: source =>
              source.lastError
                ? `${source.lastError}${source.lastErrorAt ? ` (${new Date(source.lastErrorAt).toLocaleString()})` : ''}`
                : '-',
          },
        ]}
      />
      {query.data && <Typography level="body-sm">Cached domain lookups: {query.data.intelCacheSize}</Typography>}
      <ActionDialog
        open={!!reviewing}
        onClose={() => setReviewing(null)}
        title={reviewing?.action === 'confirm' ? `Confirm hold on ${reviewing.review.domain}?` : 'Release hold'}
        tone={reviewing?.action === 'confirm' ? 'danger' : 'neutral'}
        description={
          reviewing?.action === 'confirm' && isAutoBlocked(reviewing.review) ? (
            <>Automation already blocked this domain. Confirming makes it your decision. {CONFIRM_EFFECT}</>
          ) : reviewing?.action === 'confirm' ? (
            CONFIRM_EFFECT
          ) : (
            <>
              Pay out the held signup credits for <b>{reviewing?.review.domain}</b> and exempt the domain from holds
              permanently. It cannot be re-blocked.
            </>
          )
        }
        reasonPresets={
          reviewing?.action === 'confirm'
            ? ADMIN_REASON_PRESETS.signupDomainHoldConfirm
            : ADMIN_REASON_PRESETS.signupDomainHoldRelease
        }
        reasonAudited={false}
        confirmLabel={reviewing?.action === 'confirm' ? 'Confirm hold' : 'Release hold'}
        onConfirm={async () => {
          if (!reviewing) return;
          const { review, action } = reviewing;
          setReviewing(null);
          await (action === 'release' ? release(review, true) : decide({ domain: review.domain, action }));
        }}
        data-testid="signup-domain-decision-dialog"
      />
    </Stack>
  );
}
