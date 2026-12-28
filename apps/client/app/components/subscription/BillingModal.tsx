import { Box, Button, DialogTitle, Modal, ModalClose, ModalDialog, Skeleton, Typography } from '@mui/joy';
import dayjs from 'dayjs';
import { ReactNode, RefObject, useCallback, useEffect, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useSelectedAccount } from '@client/app/components/Credits/AccountSelector';
import CreditIcon from '@client/app/components/svgs/icons/CreditIcon';
import { useGetCreditTransactions } from '@client/app/hooks/data/credits';
import { useGetSubscriptionPlans } from '@client/app/hooks/data/stripe';
import { useGetSeatPlan, useGetSubscriptions, useGetSubscriptionsByOwner } from '@client/app/hooks/data/subscriptions';
import { hasFailedWithoutData } from '@client/app/hooks/data/queryState';
import { useLowCreditsThreshold } from '@client/app/hooks/data/teamPlanSettings';
import { useEffectiveCredits } from '@client/app/hooks/useEffectiveCredits';
import { formatCreditAmount } from '@client/app/utils/formatCredits';
import type { BillingView } from '@client/app/utils/billingDeepLink';
import {
  isDelinquentSubscriptionStatus,
  pickDisplayedSubscription,
  SubscriptionOwnerType,
} from '@bike4mind/server-utils/lib/subscriptions/types';
import { SUBSCRIPTION_PLANS_MAP, TEAM_PLAN } from '@bike4mind/server-utils/lib/userSubscriptions/constants';
import { pickDisplayedUserPlan } from '@bike4mind/server-utils/lib/userSubscriptions/utils';
import { CreditsSection } from './CreditsSection';
import CreditsExplanation from './CreditsExplanation';
import { PlansSection, PlansSectionSkeleton } from './PlansSection';
import { FirstRunEvents } from '@bike4mind/common';
import { useLogEvent } from '@client/app/hooks/data/analytics';
import { trackUpsell } from '@client/app/utils/funnelEvents';
import { BILLING_PLANS_SURFACE } from './billingUpsell';
import { consumeBillingCheckoutReturn } from '@client/app/utils/billingCheckoutReturn';

export type BillingEntry = 'credits_chip' | 'credits_cta' | 'studio_header' | 'deep_link' | 'profile_menu' | 'unknown';

interface BillingModalProps {
  open: boolean;
  /**
   * Section to scroll to and focus on open, only when the entry explicitly asked for one (a `?billing=`
   * deep link, or a wrapper/banner that names a section). Undefined leaves Joy Modal's initial focus on
   * the dialog and the body at the top.
   */
  focus?: BillingView;
  entry?: BillingEntry;
  onClose: () => void;
}

/** `'auto'` (instant) for users who asked the OS for reduced motion. */
const scrollBehavior = (): ScrollBehavior =>
  typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth';

const statLabelSx = {
  textTransform: 'uppercase',
  letterSpacing: '0.06em',
  fontWeight: 600,
  color: 'text.tertiary',
} as const;

const Section = ({
  view,
  title,
  subtitle,
  headingRef,
  isFocusTarget,
  children,
}: {
  view: BillingView;
  title: string;
  subtitle: string;
  headingRef: RefObject<HTMLHeadingElement | null>;
  /** Scroll here and focus the heading on mount, and again whenever this becomes the target. Instant, not
   * animated: the dialog is just opening, so there is no position to animate from. */
  isFocusTarget: boolean;
  children: ReactNode;
}) => {
  // Runs in the section, not the modal: the Portal mounts the dialog body a commit after the modal
  // itself, so an effect up there would find no heading yet.
  useEffect(() => {
    const heading = headingRef.current;
    if (!isFocusTarget || !heading) return;
    heading.focus({ preventScroll: true });
    heading.closest('section')?.scrollIntoView?.({ block: 'start' });
  }, [isFocusTarget, headingRef]);

  return (
    <Box
      component="section"
      data-testid={`billing-section-${view}`}
      aria-labelledby={`billing-section-${view}-heading`}
      sx={{ scrollMarginTop: '16px' }}
    >
      <Typography
        ref={headingRef}
        id={`billing-section-${view}-heading`}
        data-testid={`billing-section-${view}-heading`}
        level="title-lg"
        component="h3"
        tabIndex={-1}
        sx={{
          fontWeight: 600,
          // A programmatic focus target (tabIndex -1), never a tab stop, so no ring.
          outline: 'none',
        }}
      >
        {title}
      </Typography>
      <Typography level="body-sm" sx={{ color: 'text.tertiary', mt: 0.25, mb: 2 }}>
        {subtitle}
      </Typography>
      {children}
    </Box>
  );
};

/**
 * The Billing modal: one scrolling view that always opens on the user's current state (balance and
 * plan), then sells. Without a plan in good standing the plans section leads, since a subscription is
 * the upgrade; with one, credit top-ups lead and plan changes follow. `focus` only scrolls - it never
 * reorders - so `?billing=credits` and `?billing=plans` land on the same page. Without `focus` (the
 * account menu's Billing row) the view opens at the top, on the balance and plan.
 *
 * The dialog has a fixed size (full-screen sheet on phones) and only the body scrolls, so loading
 * states and section order never resize it.
 */
const BillingModal = ({ open, focus, entry = 'unknown', onClose }: BillingModalProps) => {
  const { t } = useTranslation();
  const transactions = useGetCreditTransactions({ enabled: open });
  const subscriptions = useGetSubscriptions({ enabled: open });
  const seatPlanQuery = useGetSeatPlan({ enabled: open });
  const plans = useGetSubscriptionPlans({ enabled: open });
  const credits = useEffectiveCredits();
  const lowCreditsThreshold = useLowCreditsThreshold();
  const noCredits = credits <= 0;
  const isLowCredits = credits < lowCreditsThreshold;
  // An org balance is topped up by the org, not from these personal packs, so its banner has no action.
  const { selectedAccount } = useSelectedAccount();
  const isOrgAccount = !!selectedAccount && !selectedAccount.personal;
  const teamAccount = isOrgAccount ? selectedAccount : null;
  const teamSubscriptions = useGetSubscriptionsByOwner(SubscriptionOwnerType.Organization, teamAccount?.id ?? '', {
    enabled: open && !!teamAccount,
  });
  const { mutate: logEvent } = useLogEvent();
  const openedMetadataRef = useRef<{ entry: BillingEntry; focus: string; account: 'org' | 'personal' } | null>(null);
  const purchasedRef = useRef(false);
  const paymentPendingRef = useRef(false);
  const leftForUsageRef = useRef(false);
  const impressionShownRef = useRef(false);

  // Abandonment is logged on the open -> closed transition, not in a close handler, so closes made
  // outside the modal (the `?billing=` host's Back/URL change) count too. The metadata is the one
  // captured at open, since the deep-link host clears `focus` as it closes.
  useEffect(() => {
    if (!open) {
      const opened = openedMetadataRef.current;
      if (opened && !purchasedRef.current && !paymentPendingRef.current && !leftForUsageRef.current) {
        logEvent({ type: FirstRunEvents.BILLING_CLOSED_WITHOUT_PURCHASE, metadata: opened });
        if (impressionShownRef.current)
          trackUpsell('dismiss', { surface: BILLING_PLANS_SURFACE, trigger: opened.entry });
      }
      openedMetadataRef.current = null;
      purchasedRef.current = false;
      paymentPendingRef.current = false;
      leftForUsageRef.current = false;
      impressionShownRef.current = false;
      return;
    }
    if (openedMetadataRef.current) return;
    // Org accounts can't buy personal packs, so their closes are not purchase abandonment.
    openedMetadataRef.current = { entry, focus: focus ?? 'overview', account: isOrgAccount ? 'org' : 'personal' };
    if (consumeBillingCheckoutReturn()) {
      purchasedRef.current = true;
      return;
    }
    logEvent({ type: FirstRunEvents.BILLING_OPENED, metadata: openedMetadataRef.current });
  }, [open, entry, focus, isOrgAccount, logEvent]);

  // The shared display rule, so this header and the plan card agree on the row.
  const currentSubscription = useMemo(() => pickDisplayedUserPlan(subscriptions.data ?? []), [subscriptions.data]);
  const hasPaymentIssue = !!currentSubscription && isDelinquentSubscriptionStatus(currentSubscription.status);
  // A failed read says nothing about the plan, so nothing below may read it as "no plan" (Free, Upgrade,
  // plans-first). Data from an earlier successful read is still the user's plan. Stays true while the
  // header Retry runs, so the header and the section order hold until it settles.
  const planUnknown = hasFailedWithoutData(subscriptions);
  const plansFailed = hasFailedWithoutData(plans);
  // A failed payment keeps plans on top: fixing the card is the action that matters.
  // A plan held through an org seat stands in only when there is no personal one to show or fix.
  const seatPlan = currentSubscription || planUnknown ? null : (seatPlanQuery.data ?? null);
  const plansFirst = !planUnknown && !seatPlan && (!currentSubscription || hasPaymentIssue);
  // Waits for the plan prices too (PlansSection reads the same cached queries), so PlansSection never
  // swaps its own skeleton for cards after mount: a deep-link scroll to a section below the plans would
  // otherwise land on a position that moves. isLoading, not isPending: a disabled query stays pending.
  // A failed query counts as settled, also while its Retry runs, so a retry never swaps the body for the
  // skeleton (that would unmount CreditsSection and drop the selected pack).
  const ready =
    (!subscriptions.isPending || planUnknown) && (!plans.isLoading || plansFailed) && !seatPlanQuery.isLoading;
  // useGetSubscriptionPlans only fetches with enforceCredits on; a disabled query is pending forever, so
  // PlansSection would hold its skeleton for good. Without plans, Billing is the credit packs alone.
  const plansOffered = !(plans.isPending && plans.fetchStatus === 'idle');
  const plansLead = ready && plansOffered && plansFirst;
  const nudgeToCredits = !!currentSubscription || !!seatPlan || planUnknown || !plansOffered || plansFailed;

  useEffect(() => {
    if (!open || !plansLead || impressionShownRef.current) return;
    impressionShownRef.current = true;
    trackUpsell('impression', { surface: BILLING_PLANS_SURFACE, trigger: entry });
  }, [open, plansLead, entry]);

  const plansHeadingRef = useRef<HTMLHeadingElement>(null);
  const creditsHeadingRef = useRef<HTMLHeadingElement>(null);

  const focusPlansHeading = useCallback(() => plansHeadingRef.current?.focus({ preventScroll: true }), []);

  const scrollTo = (view: BillingView) => {
    const heading = (view === 'plans' ? plansHeadingRef : creditsHeadingRef).current;
    heading?.closest('section')?.scrollIntoView?.({ behavior: scrollBehavior(), block: 'start' });
    heading?.focus({ preventScroll: true });
  };

  // The header's Plan stat follows the active account: with a team selected it is the team's plan, so
  // the balance beside it and the plan describe the same payer. The sections below stay personal.
  const teamSubscription = useMemo(
    () => pickDisplayedSubscription(teamSubscriptions.data ?? []),
    [teamSubscriptions.data]
  );
  const headerQuery = teamAccount ? teamSubscriptions : subscriptions;
  const headerSubscription = teamAccount ? teamSubscription : currentSubscription;
  const headerPlanUnknown = hasFailedWithoutData(headerQuery);
  const headerReady = teamAccount ? !teamSubscriptions.isPending : ready;
  const headerPaymentIssue = !!headerSubscription && isDelinquentSubscriptionStatus(headerSubscription.status);

  const planName = teamAccount
    ? headerSubscription
      ? t('billing.team_plan', TEAM_PLAN.name)
      : t('billing.team_no_plan', 'No team plan')
    : currentSubscription
      ? (SUBSCRIPTION_PLANS_MAP[currentSubscription.priceId]?.name ?? t('billing.plan_fallback', 'Subscription'))
      : seatPlan
        ? seatPlan.planName
        : t('billing.free_plan', 'Free');
  const planDetail = !headerSubscription
    ? teamAccount
      ? t('billing.team_no_plan_detail', 'Credits are added by a team admin')
      : seatPlan
        ? t('billing.seat_plan_detail', 'Included with your seat in {{organization}}', {
            organization: seatPlan.organizationName,
          })
        : t('billing.free_plan_detail', 'Pay as you go with credit packs')
    : headerPaymentIssue
      ? t('billing.payment_failed', 'Payment failed')
      : headerSubscription.canceledAt
        ? t('subscriptions.expires_on', { date: dayjs(headerSubscription.periodEndsAt).format('MMM D, YYYY') })
        : t('subscriptions.renews_on', { date: dayjs(headerSubscription.periodEndsAt).format('MMM D, YYYY') });
  const teamSeats = headerSubscription ? teamAccount?.seats : undefined;

  const plansSection = (
    <Section
      key="plans"
      view="plans"
      headingRef={plansHeadingRef}
      isFocusTarget={focus === 'plans'}
      title={
        planUnknown
          ? t('billing.plans_heading', 'Plans')
          : currentSubscription || seatPlan
            ? t('billing.plans_change', 'Your plan')
            : t('billing.plans_upgrade', 'Upgrade')
      }
      subtitle={
        planUnknown
          ? t('billing.plans_heading_sub', 'Monthly plans with a credit allowance.')
          : currentSubscription
            ? t('billing.plans_change_sub', 'Manage, change or cancel your subscription.')
            : seatPlan
              ? t('billing.seat_plan_detail', 'Included with your seat in {{organization}}', {
                  organization: seatPlan.organizationName,
                })
              : t('billing.plans_upgrade_sub', 'Get a monthly credit allowance instead of topping up by hand.')
      }
    >
      {seatPlan ? (
        <Typography level="body-sm" data-testid="billing-seat-plan-notice">
          {t(
            'billing.seat_plan_notice',
            'Your team covers your plan, so there is nothing to upgrade here. Credit packs still top up your personal balance.'
          )}
        </Typography>
      ) : (
        <PlansSection
          onSubscriptionChanged={() => {
            purchasedRef.current = true;
          }}
          onPlansRetrySucceeded={focusPlansHeading}
        />
      )}
    </Section>
  );
  const creditsSection = (
    <Section
      key="credits"
      view="credits"
      headingRef={creditsHeadingRef}
      isFocusTarget={focus === 'credits'}
      title={t('billing.credits_heading', 'Top up credits')}
      subtitle={
        currentSubscription
          ? t('billing.credits_sub_with_plan', 'One-time packs, added on top of your monthly allowance.')
          : t('billing.credits_sub', 'One-time packs, added to your balance. No subscription needed.')
      }
    >
      <CreditsSection
        transactions={transactions.data ?? []}
        transactionsLoading={transactions.isPending}
        onClose={() => {
          leftForUsageRef.current = true;
          onClose();
        }}
        onPaymentPending={() => {
          paymentPendingRef.current = true;
        }}
        onPurchase={() => {
          purchasedRef.current = true;
        }}
      />
    </Section>
  );

  return (
    <Modal open={open} onClose={onClose} data-testid="billing-modal">
      <ModalDialog
        data-testid="billing-modal-dialog"
        sx={{
          p: 0,
          gap: 0,
          overflow: 'hidden',
          width: { xs: '100vw', sm: 'min(880px, calc(100vw - 48px))' },
          maxWidth: { xs: '100vw', sm: 'calc(100vw - 48px)' },
          height: { xs: '100dvh', sm: 'min(760px, calc(100dvh - 48px))' },
          maxHeight: { xs: '100dvh', sm: 'calc(100dvh - 48px)' },
          borderRadius: { xs: 0, sm: 'xl' },
          bgcolor: 'background.surface',
          boxShadow: 'lg',
        }}
      >
        <Box
          component="header"
          sx={{
            px: { xs: 2.5, sm: 4 },
            pt: { xs: 2.5, sm: 3 },
            pb: 2.5,
            borderBottom: '1px solid',
            borderColor: 'divider',
          }}
        >
          <DialogTitle level="title-lg" sx={{ fontWeight: 600, mb: 2 }}>
            {t('billing.title', 'Billing')}
          </DialogTitle>
          <ModalClose data-testid="billing-modal-close" sx={{ top: { xs: 16, sm: 20 }, right: { xs: 16, sm: 24 } }} />
          <Box sx={{ display: 'flex', gap: { xs: 3, sm: 6 }, alignItems: 'flex-start' }}>
            {/* globals.css sets `* { min-width: 0 }`, which lifts a flex item's content-width floor. min-content
                restores it here, so the plan box gives way first and the unit wraps instead of being overrun. */}
            <Box data-testid="billing-balance" sx={{ minWidth: 'min-content' }}>
              <Typography level="body-xs" sx={statLabelSx}>
                {t('billing.balance', 'Balance')}
              </Typography>
              <Box
                data-testid="billing-balance-row"
                sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', gap: 0.75, mt: 0.5 }}
              >
                <Box
                  data-testid="billing-balance-figure"
                  sx={{ display: 'flex', alignItems: 'baseline', gap: 0.75, flexShrink: 0 }}
                >
                  <CreditIcon
                    aria-hidden
                    data-testid="billing-balance-icon"
                    sx={{
                      alignSelf: 'center',
                      fontSize: { xs: '1.5rem', sm: '1.875rem' },
                      color: 'subscription.creditsModal.iconFill',
                    }}
                  />
                  <Typography
                    component="span"
                    data-testid="billing-balance-amount"
                    sx={{
                      fontSize: { xs: '1.75rem', sm: '2.25rem' },
                      lineHeight: 1,
                      fontWeight: 600,
                      letterSpacing: '-0.02em',
                      fontVariantNumeric: 'tabular-nums',
                      color: noCredits ? 'danger.plainColor' : isLowCredits ? 'warning.plainColor' : 'text.primary',
                    }}
                  >
                    {formatCreditAmount(credits)}
                  </Typography>
                </Box>
                <Typography
                  component="span"
                  level="body-sm"
                  data-testid="billing-balance-unit"
                  sx={{ color: 'text.tertiary' }}
                >
                  {t('credits.unit', 'credits')}
                </Typography>
              </Box>
            </Box>
            <Box data-testid="billing-current-plan">
              <Typography level="body-xs" sx={statLabelSx}>
                {t('billing.plan', 'Plan')}
              </Typography>
              {headerPlanUnknown ? (
                <Box sx={{ mt: 0.5 }} data-testid="billing-current-plan-unavailable">
                  <Typography level="title-md" sx={{ fontWeight: 600 }}>
                    {t('billing.plan_unavailable', 'Unavailable')}
                  </Typography>
                  <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
                    <Typography level="body-xs" sx={{ color: 'text.tertiary' }}>
                      {t('billing.plan_unavailable_detail', 'We could not load your plan.')}
                    </Typography>
                    <Button
                      size="sm"
                      variant="plain"
                      data-testid="billing-current-plan-retry"
                      loading={headerQuery.isFetching}
                      onClick={() => void headerQuery.refetch()}
                      sx={{ minHeight: 0, py: 0, px: 0.5, fontSize: 'xs' }}
                    >
                      {t('billing.retry', 'Retry')}
                    </Button>
                  </Box>
                </Box>
              ) : headerReady ? (
                <Box sx={{ mt: 0.5 }}>
                  <Typography level="title-md" sx={{ fontWeight: 600 }} data-testid="billing-current-plan-name">
                    {planName}
                  </Typography>
                  <Typography
                    level="body-xs"
                    data-testid="billing-current-plan-detail"
                    sx={{ color: headerPaymentIssue ? 'danger.plainColor' : 'text.tertiary' }}
                  >
                    {planDetail}
                  </Typography>
                  {!!teamSeats && (
                    <Typography
                      level="body-xs"
                      data-testid="billing-current-plan-seats"
                      sx={{ color: 'text.tertiary' }}
                    >
                      {t('organization.x_seats', '{{count}} seats', { count: teamSeats })}
                    </Typography>
                  )}
                </Box>
              ) : (
                <Box sx={{ mt: 0.5 }}>
                  <Skeleton variant="text" level="title-md" sx={{ width: 120 }} />
                  <Skeleton variant="text" level="body-xs" sx={{ width: 160 }} />
                </Box>
              )}
            </Box>
          </Box>
          {open && <CreditsExplanation />}
          {(noCredits || isLowCredits) && (
            <Box
              role="status"
              data-testid="billing-low-balance"
              sx={{
                mt: 2,
                px: 1.5,
                py: 1,
                borderRadius: 'md',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 1.5,
                flexWrap: 'wrap',
                bgcolor: noCredits ? 'danger.softBg' : 'warning.softBg',
                color: 'text.primary',
              }}
            >
              <Typography level="body-sm" sx={{ color: 'inherit' }}>
                <Box
                  component="strong"
                  sx={{ fontWeight: 600, color: noCredits ? 'danger.plainColor' : 'warning.plainColor' }}
                >
                  {noCredits ? t('credits_modal.no_credits') : t('credits_modal.low_credits')}.
                </Box>{' '}
                {isOrgAccount
                  ? t('billing.low_org', 'An organization admin can add credits to this account.')
                  : currentSubscription
                    ? t('billing.low_with_plan', 'Top up to keep working until your allowance renews.')
                    : seatPlan
                      ? t(
                          'billing.low_seat_plan',
                          "A pack tops you up now. Your team's credits are on the {{organization}} account.",
                          { organization: seatPlan.organizationName }
                        )
                      : t('billing.low_without_plan', 'A plan adds credits every month; a pack tops you up now.')}
              </Typography>
              {ready && !isOrgAccount && (
                <Button
                  size="sm"
                  variant="plain"
                  color={noCredits ? 'danger' : 'warning'}
                  data-testid="billing-low-balance-action"
                  onClick={() => scrollTo(nudgeToCredits ? 'credits' : 'plans')}
                >
                  {nudgeToCredits ? t('billing.top_up', 'Top up') : t('billing.see_plans', 'See plans')}
                </Button>
              )}
            </Box>
          )}
        </Box>

        <Box
          data-testid="billing-modal-body"
          sx={{
            flex: 1,
            minHeight: 0,
            overflowY: 'auto',
            overscrollBehavior: 'contain',
            px: { xs: 2.5, sm: 4 },
            py: 3,
            display: 'flex',
            flexDirection: 'column',
            gap: 5,
          }}
        >
          {open &&
            (ready ? (
              !plansOffered ? (
                creditsSection
              ) : plansFirst ? (
                <>
                  {plansSection}
                  {creditsSection}
                </>
              ) : (
                <>
                  {creditsSection}
                  {plansSection}
                </>
              )
            ) : (
              <Box aria-busy="true" sx={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                <PlansSectionSkeleton />
                <Skeleton variant="rectangular" sx={{ borderRadius: 'lg', height: 160 }} />
              </Box>
            ))}
        </Box>
      </ModalDialog>
    </Modal>
  );
};

export default BillingModal;
