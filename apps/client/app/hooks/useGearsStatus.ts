import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { isAxiosError } from 'axios';
import { api } from '@client/app/contexts/ApiContext';
import { useUser } from '@client/app/contexts/UserContext';
import type { GearKey, GearKind, GearPendingReason } from '@client/lib/gears/keys';
import type { GearPromotionState, GearPromotionView } from '@client/lib/gears/promotion';

/**
 * Gears - each gear's unlock and reward state (see pages/api/gears/status.ts and server/services/gears/catalog.ts).
 * Unlocks are derived server-side from data existence; this hook is the single
 * client source of truth for the Gears page and the sidenav's Gears tag.
 */

export type { GearKey, GearKind };

export interface GearStatus {
  key: GearKey;
  kind: GearKind;
  unlocked: boolean;
  credits: number;
  /** Conditions met, reward not taken yet - POST /api/gears/claim pays it. */
  claimable?: boolean;
  /** Paid - stays true even if the unlock later lapses (see the endpoint). */
  claimed?: boolean;
  /** Claimed while today's reward budget was spent: it pays out once the budget allows. */
  rewardQueued?: boolean;
  rewardPending?: boolean;
  /** Why rewardPending is true - drives UI copy. */
  pendingReason?: GearPendingReason;
  /** Set with pendingReason 'too_new': the account age the payout waits for. */
  minAccountAgeDays?: number;
  /** Presentation is server truth (code defaults + Manage Gears admin overrides). */
  title: string;
  tagline: string;
  intro: string;
  cta: string;
  ctaAction: string;
  /** Campaign bonuses on this gear for this user, most actionable first (see lib/gears/promotion.ts). */
  promotions?: GearPromotionView[];
}

export interface GearsStatusResponse {
  gears: GearStatus[];
  totalUnlocked: number;
}

/** Every gears/status query, with or without a `?gear=` landing key: invalidate and patch by this prefix. */
export const GEARS_STATUS_QUERY_KEY = ['gears', 'status'] as const;

/**
 * @param promotionKey The `?gear=` key a campaign link landed with. The status then reports that
 *   promotion in any state, so it is cached apart from the plain status the sidenav reads.
 */
export function useGearsStatus(promotionKey?: string) {
  const queryClient = useQueryClient();
  const emailVerified = useUser(state => state.currentUser?.emailVerified);
  const previousEmailVerified = useRef(emailVerified);
  useEffect(() => {
    if (previousEmailVerified.current === emailVerified) return;
    previousEmailVerified.current = emailVerified;
    // Verification in another tab or by an admin arrives through the user subscription.
    void queryClient.invalidateQueries({ queryKey: GEARS_STATUS_QUERY_KEY }, { cancelRefetch: false });
  }, [emailVerified, queryClient]);

  return useQuery<GearsStatusResponse>({
    queryKey: promotionKey ? [...GEARS_STATUS_QUERY_KEY, { gear: promotionKey }] : GEARS_STATUS_QUERY_KEY,
    queryFn: async () =>
      (promotionKey
        ? await api.get<GearsStatusResponse>('/api/gears/status', { params: { gear: promotionKey } })
        : await api.get<GearsStatusResponse>('/api/gears/status')
      ).data,
    // Unlocks only move forward and creations invalidate explicitly (or are
    // picked up on the next visit) - keep the nav from refetching on every mount.
    staleTime: 5 * 60_000,
    // Age eligibility changes without a user action to invalidate the cache.
    refetchInterval: query => (query.state.data?.gears.some(gear => gear.pendingReason === 'too_new') ? 60_000 : false),
  });
}

export interface ClaimGearResponse {
  key: GearKey;
  /** Set with a promotion claim (see server/services/gears/promotionClaim.ts). */
  promotion?: string;
  /** Set only on the response that actually paid - see pages/api/gears/claim.ts. */
  creditsAwarded?: number;
  alreadyClaimed?: boolean;
  /** 202: held for the reward budget and paid later. Also set when only the gear's own reward was held. */
  queued?: boolean;
  /** With a promotion: the bonus's own state, which `queued` alone cannot tell apart from the gear's. */
  promotionState?: SettledPromotionState;
  /**
   * With a promotion: why the bonus was refused while the gear's own reward still paid (e.g.
   * `credit_limit_reached`). The bonus stays claimable.
   */
  promotionRefused?: string;
}

/** The states a bonus can settle in on a claim that went through. */
export type SettledPromotionState = Extract<GearPromotionState, 'claimed' | 'queued'>;

export interface ClaimGearRequest {
  key: GearKey;
  /** Ready promotion bonuses on the gear, claimed one request each, in this order. */
  promotions?: string[];
}

export interface ClaimGearOutcome {
  /** Credits paid by every request that went through. */
  creditsAwarded: number;
  /** Some of the claim was queued for the reward budget rather than paid. */
  queued: boolean;
  /** The bonuses whose claim requests went through, each with the state it settled in. */
  settledPromotions: { key: string; state: SettledPromotionState }[];
  /** The error code of a bonus refused after something was paid: an earlier bonus, or this request's gear reward. */
  laterRefusal?: string;
}

const postClaim = async (key: GearKey, promotion?: string) =>
  (await api.post<ClaimGearResponse>('/api/gears/claim', promotion ? { key, promotion } : { key })).data;

const errorCode = (error: unknown): string | undefined => {
  if (!isAxiosError(error)) return undefined;
  const data: unknown = error.response?.data;
  return data && typeof data === 'object' && 'error' in data && typeof data.error === 'string' ? data.error : undefined;
};

/**
 * Claim a gear's reward and every ready bonus on it. One request per bonus, in order: the first
 * carries the gear's own reward too (the engine pays a claimable gear with its bonus), and each
 * is idempotent. A refusal on the first request throws; one after something was paid is reported
 * in `laterRefusal` instead, so the caller can still announce what was paid.
 */
async function claimGearAndBonuses({ key, promotions = [] }: ClaimGearRequest): Promise<ClaimGearOutcome> {
  if (promotions.length === 0) {
    const result = await postClaim(key);
    return { creditsAwarded: result.creditsAwarded ?? 0, queued: !!result.queued, settledPromotions: [] };
  }
  const outcome: ClaimGearOutcome = { creditsAwarded: 0, queued: false, settledPromotions: [] };
  for (const [index, promotion] of promotions.entries()) {
    try {
      const result = await postClaim(key, promotion);
      outcome.creditsAwarded += result.creditsAwarded ?? 0;
      outcome.queued ||= !!result.queued;
      if (result.promotionRefused) {
        outcome.laterRefusal = result.promotionRefused;
        break;
      }
      outcome.settledPromotions.push({ key: promotion, state: result.promotionState ?? 'claimed' });
    } catch (error) {
      if (index === 0) throw error;
      outcome.laterRefusal = errorCode(error) ?? 'unknown';
      break;
    }
  }
  return outcome;
}

/** The error code a claim was refused with, e.g. `promotion_ended`, or undefined for a network failure. */
export const claimErrorCode = errorCode;

/**
 * Claim one gear's reward, with any ready bonuses on it. The card flips at once and the status
 * is then refetched to confirm; the balance itself updates through the user subscription, so
 * nothing here touches it.
 */
export function useClaimGear() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: claimGearAndBonuses,
    onSuccess: (outcome, { key }) => {
      // Only the bonuses that went through flip; a refused one and any after it keep their state.
      const settled = new Map(outcome.settledPromotions.map(({ key: promotion, state }) => [promotion, state]));
      queryClient.setQueriesData<GearsStatusResponse>(
        { queryKey: GEARS_STATUS_QUERY_KEY },
        prev =>
          prev && {
            ...prev,
            gears: prev.gears.map(g =>
              g.key === key
                ? {
                    ...g,
                    claimable: false,
                    promotions: g.promotions?.map(p => {
                      const state = settled.get(p.key);
                      return state ? { ...p, state } : p;
                    }),
                  }
                : g
            ),
          }
      );
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: GEARS_STATUS_QUERY_KEY });
    },
  });
}

/**
 * Invalidate the gears/status query after a creation, but only while at least one
 * of the given destination gears is still locked in the cache. A creation unlocks
 * its gear server-side, yet the 5-minute staleTime would otherwise keep the new
 * reward (and the sidenav's Claim tag) hidden until a reload. Skipping the refetch once
 * the gear is already unlocked keeps routine creates from refetching every time.
 * No cached status means no observers to update, so there is nothing to invalidate.
 * Mirrors the inline pattern in SessionFilePond for the 'files' gear.
 */
export function invalidateGearsStatusWhileLocked(queryClient: QueryClient, keys: GearKey[]): void {
  const status = queryClient.getQueryData<GearsStatusResponse>(['gears', 'status']);
  if (!status) return;
  const anyStillLocked = keys.some(key => {
    const gear = status.gears.find(g => g.key === key);
    return gear && !gear.unlocked;
  });
  if (anyStillLocked) void queryClient.invalidateQueries({ queryKey: ['gears', 'status'] });
}
