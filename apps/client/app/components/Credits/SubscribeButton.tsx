import { useCancelSubscription, useChangeSubscription, useSubscribePlan } from '@client/app/hooks/data/subscriptions';
import { pickSubscriptionByPrice } from '@bike4mind/server-utils/lib/subscriptions/types';
import { trackUpsell, type UpsellSurface } from '@client/app/utils/funnelEvents';
import { SUBSCRIPTION_PLANS_MAP } from '@bike4mind/server-utils/lib/userSubscriptions/constants';
import { IUserSubscription } from '@bike4mind/server-utils/lib/userSubscriptions/types';
import { Button } from '@mui/joy';
import dayjs from 'dayjs';
import { ComponentProps, useMemo } from 'react';

interface SubscribeButtonProps {
  priceId: string;
  onSubscriptionChanged?: () => void;
  /**
   * The user's non-terminal subscriptions. A delinquent (past_due/unpaid) row is
   * deliberately included: it is still the subscription they need to cancel, and
   * holding it back is what left a dunned user with no way to stop the emails.
   */
  cancellableSubscriptions: IUserSubscription[];
  /** Names the plan in the accessible name, so a screen reader hears which plan each button acts on. */
  planName?: string;
  /** Where the button lives; reports the click and tags the checkout. */
  surface?: UpsellSurface;
}

/** A known plan with no tier is a separate product: the change route refuses it, so it is bought alongside. */
const isStandalonePlan = (priceId: string) => {
  const plan = SUBSCRIPTION_PLANS_MAP[priceId];
  return !!plan && plan.tier === undefined;
};

const SubscribeButton = ({
  priceId,
  cancellableSubscriptions,
  planName,
  surface,
  onSubscriptionChanged,
}: SubscribeButtonProps) => {
  const subscribe = useSubscribePlan();
  const cancelSubscription = useCancelSubscription();
  const changeSubscription = useChangeSubscription();

  // Active-first per price, so a stale delinquent row at this price cannot shadow the
  // plan the user is paying for and show them a stale "ends on" date instead.
  const activeSubscription = useMemo(
    () => pickSubscriptionByPrice(cancellableSubscriptions, priceId),
    [cancellableSubscriptions, priceId]
  );

  const type: 'subscribe' | 'cancel' | 'change' = useMemo(() => {
    if (activeSubscription) {
      return 'cancel';
    } else if (cancellableSubscriptions.some(sub => sub.status === 'active' && !isStandalonePlan(sub.priceId))) {
      // The affordance requires an active plan to change from; a delinquent,
      // trialing or paused row falls through to Subscribe. The change route itself
      // no longer requires an active row (it acts on the displayed plan), so this
      // is the button's own rule rather than a mirror of that lookup.
      return 'change';
    } else {
      return 'subscribe';
    }
  }, [activeSubscription, cancellableSubscriptions]);

  const handleClick = () => {
    if (surface && type !== 'cancel') trackUpsell('click', { surface, plan: planName });
    switch (type) {
      case 'subscribe':
        return subscribe.mutate(
          { priceId, callbackUrl: window.location.href, surface },
          {
            onSuccess: data => {
              window.location.href = data.sessionUrl;
            },
          }
        );
      case 'cancel':
        return cancelSubscription.mutate(priceId);
      case 'change':
        return changeSubscription.mutate(
          { priceId, callbackUrl: window.location.href },
          { onSuccess: () => onSubscriptionChanged?.() }
        );
    }
  };

  // If canceled, show when the subscription will end based on the periodEndsAt date
  if (activeSubscription?.canceledAt) {
    return (
      <Button className="subscription-ends-button" disabled>
        Subscription ends on {dayjs(activeSubscription.periodEndsAt).format('MMMM D, YYYY')}
      </Button>
    );
  }

  const isLoading = subscribe.isPending || cancelSubscription.isPending || changeSubscription.isPending;

  const buttonText =
    type === 'subscribe' ? 'Subscribe' : type === 'cancel' ? 'Cancel Subscription' : 'Change Subscription';
  const ariaLabel = planName
    ? type === 'subscribe'
      ? `Subscribe to ${planName}`
      : type === 'cancel'
        ? `Cancel ${planName} subscription`
        : `Change subscription to ${planName}`
    : undefined;
  const buttonProps: ComponentProps<typeof Button> = {
    color: type === 'cancel' ? 'neutral' : 'primary',
    variant: type === 'subscribe' ? 'solid' : type === 'cancel' ? 'outlined' : 'solid',
  };

  return (
    <Button
      className="subscription-action-button"
      data-testid={`subscription-${type}-btn`}
      aria-label={ariaLabel}
      loading={isLoading}
      onClick={handleClick}
      {...buttonProps}
    >
      {buttonText}
    </Button>
  );
};
export default SubscribeButton;
