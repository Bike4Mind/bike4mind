import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@client/app/contexts/ApiContext';

/**
 * Client side of the campaign-bonus admin API (apps/client/pages/api/admin/gear-promotions/*).
 * The response types mirror CampaignPromotionsView in apps/client/server/services/gears/promotionAdmin.ts;
 * keep the two in sync.
 */

export type CampaignChannel = 'email';
export type CampaignRef = { channel: CampaignChannel; id: string };
export type CampaignBonusStatus = 'draft' | 'active' | 'paused' | 'ended';
export type CampaignBonusTransition = 'activate' | 'pause' | 'resume' | 'end';

export type CampaignBonusTrigger = { kind: 'action'; action: string; params: Record<string, unknown> };
export type CampaignBonusReward = { kind: 'credits'; amount: number };

export type CampaignBonusStats = {
  recipients: number;
  recipientsStaff: number;
  clicks: number;
  claims: number;
  claimsStaff: number;
  queued: number;
  paidCredits: number;
  paidCreditsStaff: number;
  maxSpend: number;
  fullyClaimed: boolean;
};

export type CampaignBonus = {
  id: string;
  key: string;
  campaignRef: CampaignRef;
  trigger: CampaignBonusTrigger;
  reward: CampaignBonusReward;
  firstN: number | null;
  startsAt: string;
  endsAt: string;
  /** Days after Ends a reader who finished the action in time can still claim. */
  claimGraceDays: number;
  /** IANA zone Starts/Ends are entered and shown in; the server fills the default for older bonuses. */
  timeZone: string;
  /** Ends plus claimGraceDays. */
  claimBy: string;
  status: CampaignBonusStatus;
  title: string | null;
  blurb: string | null;
  createdBy: string | null;
  activatedBy: string | null;
  createdAt: string;
  stats: CampaignBonusStats;
};

export type CampaignBonuses = {
  campaignRef: CampaignRef;
  campaignName: string;
  bonuses: CampaignBonus[];
  summary: {
    bonuses: number;
    active: number;
    drafts: number;
    recipients: number;
    totalMaxCredits: number;
    activeMaxCredits: number;
    perPersonMaxCredits: number | null;
  };
  actions: { action: string; gearKey: string }[];
};

export type CreateCampaignBonusInput = {
  key?: string;
  campaignRef: CampaignRef;
  trigger: CampaignBonusTrigger;
  reward: CampaignBonusReward;
  firstN?: number | null;
  startsAt?: string;
  endsAt: string;
  claimGraceDays?: number;
  timeZone?: string;
  title?: string | null;
  blurb?: string | null;
};

export type UpdateCampaignBonusInput = Partial<Omit<CreateCampaignBonusInput, 'campaignRef'>>;

const BASE = '/api/admin/gear-promotions';

export const campaignBonusesKey = (ref: CampaignRef) => ['gear-promotions', ref.channel, ref.id] as const;
/** Also the prefix of every campaign's key on the channel. */
export const channelPromotionsKey = (channel: CampaignChannel) => ['gear-promotions', channel] as const;

/** One bonus in the Manage Gears Promotions list (PromotionListRow in promotionAdmin.ts). */
export type PromotionListRow = {
  id: string;
  key: string;
  title: string | null;
  action: string;
  campaignRef: CampaignRef;
  /** Null when the campaign was deleted after the bonus was made. */
  campaignName: string | null;
  startsAt: string;
  endsAt: string;
  timeZone: string;
  claimBy: string;
  status: CampaignBonusStatus;
  firstN: number | null;
  claims: number;
  paidCredits: number;
  maxSpend: number;
  fullyClaimed: boolean;
};

/** Every bonus on the channel across campaigns, newest window first. */
export const useChannelPromotions = (channel: CampaignChannel) =>
  useQuery<PromotionListRow[]>({
    queryKey: channelPromotionsKey(channel),
    queryFn: async () => {
      const response = await api.get(`${BASE}/campaigns/${channel}`);
      return (response.data as { promotions: PromotionListRow[] }).promotions;
    },
  });

export const useCampaignBonuses = (ref: CampaignRef | null) =>
  useQuery<CampaignBonuses>({
    queryKey: ref ? campaignBonusesKey(ref) : ['gear-promotions', 'none'],
    queryFn: async () => {
      if (!ref) throw new Error('No campaign');
      const response = await api.get(BASE, { params: { channel: ref.channel, campaignId: ref.id } });
      return response.data as CampaignBonuses;
    },
    enabled: ref !== null,
  });

/**
 * Every write refetches the channel's bonus queries (the campaign's and the cross-campaign list),
 * since stats and totals are computed server-side, and an email campaign's recipient preview, whose
 * {{bonusEndsAt}} / {{bonusClaimBy}} read the bonuses (usePreviewForUser in emailMarketing.ts).
 */
const useInvalidateBonuses = (ref: Pick<CampaignRef, 'channel'> & { id?: string }) => {
  const queryClient = useQueryClient();
  return async () => {
    await queryClient.invalidateQueries({ queryKey: channelPromotionsKey(ref.channel) });
    if (ref.channel === 'email' && ref.id) {
      await queryClient.invalidateQueries({ queryKey: ['email-preview-for-user', ref.id] });
    }
  };
};

export const useCreateCampaignBonus = (ref: CampaignRef) => {
  const invalidate = useInvalidateBonuses(ref);
  return useMutation({
    mutationFn: async (input: CreateCampaignBonusInput) =>
      (await api.post(BASE, input)).data as { id: string; key: string },
    onSettled: invalidate,
  });
};

export const useUpdateCampaignBonus = (ref: CampaignRef) => {
  const invalidate = useInvalidateBonuses(ref);
  return useMutation({
    mutationFn: async ({ id, patch }: { id: string; patch: UpdateCampaignBonusInput }) =>
      (await api.patch(`${BASE}/${encodeURIComponent(id)}`, patch)).data as { id: string; status: CampaignBonusStatus },
    onSettled: invalidate,
  });
};

export const useRemoveCampaignBonus = (ref: CampaignRef) => {
  const invalidate = useInvalidateBonuses(ref);
  return useMutation({
    mutationFn: async (id: string) => {
      await api.delete(`${BASE}/${encodeURIComponent(id)}`);
    },
    onSettled: invalidate,
  });
};

export const useTransitionCampaignBonus = (ref: Pick<CampaignRef, 'channel'>) => {
  const invalidate = useInvalidateBonuses(ref);
  return useMutation({
    mutationFn: async ({
      id,
      transition,
      confirmMaxSpend,
    }: {
      id: string;
      transition: CampaignBonusTransition;
      confirmMaxSpend?: number;
    }) => {
      const bonusId = encodeURIComponent(id);
      // Spelled out per transition so the API route inventory can match each caller to its route.
      const url = {
        activate: `${BASE}/${bonusId}/activate`,
        pause: `${BASE}/${bonusId}/pause`,
        resume: `${BASE}/${bonusId}/resume`,
        end: `${BASE}/${bonusId}/end`,
      }[transition];
      const response = await api.post(url, transition === 'activate' ? { confirmMaxSpend } : {});
      return response.data as { id: string; status: CampaignBonusStatus; maxSpend: number | null };
    },
    onSettled: invalidate,
  });
};

export const useSetCampaignBonusCeiling = (ref: CampaignRef) => {
  const invalidate = useInvalidateBonuses(ref);
  return useMutation({
    mutationFn: async (perPersonMaxCredits: number | null) =>
      (await api.put(`${BASE}/campaigns/${ref.channel}/${encodeURIComponent(ref.id)}`, { perPersonMaxCredits }))
        .data as { perPersonMaxCredits: number | null },
    onSettled: invalidate,
  });
};
