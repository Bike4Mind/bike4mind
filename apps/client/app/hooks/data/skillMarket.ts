import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@client/app/contexts/ApiContext';
import { SKILL_SHARE_TOKEN_HEADER } from '@bike4mind/common';
import type {
  ISkillBundle,
  ISkillFile,
  ISkillHonestSummary,
  ISkillListing,
  ISkillListingProposal,
  ISkillListingVersion,
  ISkillSnapshot,
  SkillListingReportReason,
  SkillListingVisibility,
  SkillReviewStatus,
  SkillRiskTier,
} from '@bike4mind/common';

/** A listing as the market API returns it (share token only for its author / reviewers). */
export type MarketListing = Omit<ISkillListing, 'shareToken'> & {
  shareToken?: string;
  ratingAvg: number;
  /** Set on recommendation and "similar" items. */
  reason?: string;
};

export type MarketVersionView = {
  id: string;
  version: number;
  snapshot: ISkillSnapshot;
  honestSummary?: ISkillHonestSummary;
  riskTier?: SkillRiskTier;
  /** The listing's author approved it themselves; no second reviewer. */
  selfApproved?: boolean;
  reviewStatus?: SkillReviewStatus;
  /** Set when someone other than the listing's author submitted this version. */
  submittedByName?: string;
  createdAt: string;
};

export type ListingDetail = {
  listing: MarketListing;
  version: MarketVersionView | null;
  ratings: Array<{ stars: number; review?: string; ratedAt: string; mine: boolean }>;
  myImport: {
    version: number;
    stars?: number;
    review?: string;
    skill: { id: string; name: string } | null;
    /** The copy was edited since it was imported. */
    locallyModified?: boolean;
    /** The copy is already the live or the waiting version, so there is nothing to submit. */
    matchesListing?: boolean;
  } | null;
  viewer: {
    isAuthor: boolean;
    canReview: boolean;
    canDelist: boolean;
    canRestore: boolean;
    canImport: boolean;
    canRate: boolean;
    /** An administrator of the listing's audience, with an imported copy to submit from. */
    canSubmitVersion?: boolean;
    /** The live version came from a maintainer and the author's source skill has not caught up. */
    liveBehindAuthor?: boolean;
    /** The author's source skill was edited since it last synced with the listing. */
    sourceModified?: boolean;
    /** A member of the listing's audience, with an edited copy, who cannot submit versions directly. */
    canPropose?: boolean;
    myOpenProposal?: { id: string; status: 'open'; note?: string; createdAt: string } | null;
  };
  similar: MarketListing[];
};

export type MarketFilters = {
  q: string;
  scope: '' | 'public' | 'org' | 'space';
  /** Narrows scope 'space' to one Space; ignored for other scopes. */
  spaceId?: string;
  tools: '' | 'with' | 'without';
  minRating: number;
  sort: 'relevance' | 'top' | 'imports' | 'new' | 'updated';
  tags: string[];
};

export type MyListing = MarketListing & {
  versions: Array<ISkillListingVersion & { submittedByName?: string }>;
  openProposals?: number;
};

export type MarketMe = {
  organizations: Array<{ id: string; name: string }>;
  spaces?: Array<{ id: string; name: string }>;
  isReviewer: boolean;
  isAdmin: boolean;
  /** The caller maintains a hosted listing, so proposals can reach them even when they are not a reviewer. */
  canDecideProposals?: boolean;
};

export type SubmitResult = { listing: MarketListing; version: ISkillListingVersion };

const PAGE_SIZE = 24;

export const useMarketMe = (opts?: { enabled?: boolean }) =>
  useQuery({
    queryKey: ['skill-market', 'me'],
    queryFn: async () => (await api.get<MarketMe>('/api/skills/market/me')).data,
    staleTime: 5 * 60 * 1000,
    enabled: opts?.enabled,
  });

export const useMarketListings = (filters: MarketFilters) =>
  useInfiniteQuery({
    queryKey: ['skill-market', 'browse', filters],
    initialPageParam: 1,
    queryFn: async ({ pageParam }) => {
      const params = new URLSearchParams({ page: String(pageParam), limit: String(PAGE_SIZE), sort: filters.sort });
      if (filters.q.trim()) params.set('q', filters.q.trim());
      if (filters.scope) params.set('scope', filters.scope);
      if (filters.scope === 'space' && filters.spaceId) params.set('spaceId', filters.spaceId);
      if (filters.tools) params.set('tools', filters.tools);
      if (filters.minRating) params.set('minRating', String(filters.minRating));
      if (filters.tags.length) params.set('tags', filters.tags.join(','));
      const res = await api.get<{ data: MarketListing[]; hasMore: boolean }>(`/api/skills/market?${params}`);
      return res.data;
    },
    getNextPageParam: (last, pages) => (last.hasMore ? pages.length + 1 : undefined),
    staleTime: 60 * 1000,
  });

export const useRecommendedListings = (enabled = true) =>
  useQuery({
    queryKey: ['skill-market', 'recommended'],
    queryFn: async () => (await api.get<{ data: MarketListing[] }>('/api/skills/market/recommended')).data.data,
    enabled,
    staleTime: 5 * 60 * 1000,
  });

/** Detail by id, or by unlisted share token when only `token` is given. */
export const useListingDetail = (args: { id?: string; token?: string }) =>
  useQuery({
    queryKey: ['skill-market', 'listing', args.id ?? null, args.id ? null : (args.token ?? null)],
    queryFn: async () => {
      if (args.id) return (await api.get<ListingDetail>(`/api/skills/market/${args.id}`)).data;
      const headers = { [SKILL_SHARE_TOKEN_HEADER]: args.token ?? '' };
      return (await api.get<ListingDetail>('/api/skills/market/by-token', { headers })).data;
    },
    enabled: Boolean(args.id || args.token),
    retry: false,
  });

const myListingsQuery = (opts?: { enabled?: boolean }) => ({
  queryKey: ['skill-market', 'mine'],
  queryFn: async () => (await api.get<{ data: MyListing[]; maintaining: MyListing[] }>('/api/skills/market/mine')).data,
  enabled: opts?.enabled,
});

export const useMyListings = (opts?: { enabled?: boolean }) =>
  useQuery({ ...myListingsQuery(opts), select: body => body.data });

/** Organization and Space listings the caller administers but did not write. */
export const useMaintainedListings = (opts?: { enabled?: boolean }) =>
  useQuery({ ...myListingsQuery(opts), select: body => body.maintaining ?? [] });

export type MarketProposal = Omit<ISkillListingProposal, 'snapshot'> & {
  proposerName: string;
  snapshot: Pick<
    ISkillSnapshot,
    | 'name'
    | 'description'
    | 'body'
    | 'files'
    | 'claudeCodeModel'
    | 'allowedTools'
    | 'claudeCodeAllowedTools'
    | 'argumentHint'
    | 'disableModelInvocation'
  >;
};

export type ProposalQueueItem = {
  proposal: MarketProposal;
  listing: { id: string; name: string; visibility: ISkillListing['visibility'] };
  live: {
    version: number;
    body: string;
    description?: string;
    claudeCodeModel?: string;
    argumentHint?: string;
    disableModelInvocation?: boolean;
    allowedTools: string[];
    claudeCodeAllowedTools: string[];
    files?: ISkillFile[];
  } | null;
  baseVersion: number | null;
  /** The live version is not the one the proposal's copy was imported from. */
  stale: boolean;
};

/** Open proposals on every listing the caller can decide, for the review page. */
export const useProposalQueue = (opts?: { enabled?: boolean }) =>
  useQuery({
    queryKey: ['skill-market', 'proposal-queue'],
    queryFn: async () => (await api.get<{ data: ProposalQueueItem[] }>('/api/skills/market/proposal-queue')).data.data,
    enabled: opts?.enabled,
  });

/** Propose the caller's edited imported copy as an update to a Space or organization listing. */
export const useProposeUpdate = () => {
  const invalidate = useInvalidateMarket();
  return useMutation({
    mutationFn: async ({ listingId, ...body }: { listingId: string; skillId: string; note?: string }) =>
      (await api.post<{ proposal: MarketProposal }>(`/api/skills/market/${listingId}/proposals`, body)).data.proposal,
    onSuccess: invalidate,
  });
};

export type ProposalAction =
  | { action: 'accept'; contentHash: string; overwrite?: boolean }
  | { action: 'decline'; contentHash: string; note: string }
  | { action: 'withdraw' };

export const useDecideProposal = () => {
  const invalidate = useInvalidateMarket();
  return useMutation({
    mutationFn: async ({ proposalId, ...body }: { proposalId: string } & ProposalAction) =>
      (await api.post<{ proposal: MarketProposal }>(`/api/skills/market/proposals/${proposalId}`, body)).data.proposal,
    onSuccess: invalidate,
  });
};

export type ReviewQueueFilter = 'pending' | 'audit' | 'reports' | 'legacy';

export type ReviewQueueVersionItem = {
  version: ISkillListingVersion;
  listing: MarketListing;
  previous: { version: number; snapshot: ISkillSnapshot } | null;
  canDecide: boolean;
};
export type ReviewQueueReportItem = {
  listing: MarketListing;
  count: number;
  /** Reports that count toward auto-hide. */
  countingCount: number;
  reports: Array<{ reason: SkillListingReportReason; details?: string; createdAt: string }>;
};
export type LegacyGlobalSkill = {
  id: string;
  name: string;
  description: string;
  body: string;
  allowedTools: string[];
  userId?: string;
  organizationId?: string;
  isGlobalWrite: boolean;
  updatedAt: string;
};

export function useReviewQueue(filter: 'pending' | 'audit'): ReturnType<typeof useQuery<ReviewQueueVersionItem[]>>;
export function useReviewQueue(filter: 'reports'): ReturnType<typeof useQuery<ReviewQueueReportItem[]>>;
export function useReviewQueue(filter: 'legacy'): ReturnType<typeof useQuery<LegacyGlobalSkill[]>>;
export function useReviewQueue(filter: ReviewQueueFilter) {
  return useQuery({
    queryKey: ['skill-market', 'review-queue', filter],
    queryFn: async () =>
      (await api.get<{ data: unknown[] }>(`/api/skills/market/review-queue?filter=${filter}`)).data.data,
  });
}

/**
 * Invalidates everything market-shaped plus the skills list (staleness badges live there). The
 * `me` query (orgs and reviewer/admin flags) cannot change from a market mutation, so it is skipped.
 */
const useInvalidateMarket = () => {
  const qc = useQueryClient();
  return () => {
    void qc.invalidateQueries({
      queryKey: ['skill-market'],
      predicate: query => query.queryKey[1] !== 'me',
    });
    void qc.invalidateQueries({ queryKey: ['skills'] });
    void qc.invalidateQueries({ queryKey: ['skill'] });
  };
};

/** AI tag suggestions for the publish dialog. Keyed outside `['skill-market']` so a publish's
 * invalidation does not re-run the LLM call. */
export const useSuggestListingTags = (skillId: string, enabled = true) =>
  useQuery({
    queryKey: ['skill-market-suggest-tags', skillId],
    queryFn: async () => (await api.post<{ tags: string[] }>('/api/skills/market/suggest-tags', { skillId })).data.tags,
    enabled: Boolean(skillId) && enabled,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    retry: false,
  });

export const usePublishSkill = () => {
  const invalidate = useInvalidateMarket();
  return useMutation({
    mutationFn: async (input: {
      skillId: string;
      visibility: SkillListingVisibility;
      organizationId?: string;
      spaceId?: string;
      tags: string[];
    }) => (await api.post<SubmitResult>('/api/skills/market/publish', input)).data,
    onSuccess: invalidate,
  });
};

export const useSubmitNewVersion = () => {
  const invalidate = useInvalidateMarket();
  return useMutation({
    mutationFn: async ({
      listingId,
      ...body
    }: {
      listingId: string;
      tags?: string[];
      /** A maintainer's imported copy to submit instead of the author's source skill. */
      fromSkillId?: string;
      /** Confirms replacing a live or waiting version that someone else submitted. */
      overwrite?: boolean;
    }) => (await api.post<SubmitResult>(`/api/skills/market/${listingId}/versions`, body)).data,
    onSuccess: invalidate,
  });
};

/** The author copies the live version into their source skill. */
export const usePullLiveVersion = () => {
  const invalidate = useInvalidateMarket();
  return useMutation({
    mutationFn: async ({ listingId, confirmed }: { listingId: string; confirmed?: boolean }) =>
      (
        await api.post<{ skill: { id: string; name: string }; version: number }>(
          `/api/skills/market/${listingId}/pull-live`,
          confirmed ? { confirmed: true } : {}
        )
      ).data,
    onSuccess: invalidate,
  });
};

export const useRescanVersion = () => {
  const invalidate = useInvalidateMarket();
  return useMutation({
    mutationFn: async (versionId: string) =>
      (await api.post<{ version: ISkillListingVersion }>(`/api/skills/market/versions/${versionId}/rescan`)).data,
    onSuccess: invalidate,
  });
};

export const useWithdrawListing = () => {
  const invalidate = useInvalidateMarket();
  return useMutation({
    mutationFn: async (listingId: string) => {
      await api.delete(`/api/skills/market/${listingId}`);
    },
    onSuccess: invalidate,
  });
};

export const useDeleteListing = () => {
  const invalidate = useInvalidateMarket();
  return useMutation({
    mutationFn: async (listingId: string) => {
      await api.delete(`/api/skills/market/${listingId}/permanent`);
    },
    onSuccess: invalidate,
  });
};

export const useImportListing = () => {
  const invalidate = useInvalidateMarket();
  return useMutation({
    mutationFn: async ({
      listingId,
      ...body
    }: {
      listingId: string;
      token?: string;
      name?: string;
      targetSkillId?: string;
      overwrite?: boolean;
      expectedVersionId?: string;
    }) =>
      (await api.post<{ skill: { id: string; name: string } }>(`/api/skills/market/${listingId}/import`, body)).data,
    onSuccess: invalidate,
    // A 409 version_changed means the detail behind the diff is stale; refetch it.
    onError: invalidate,
  });
};

export const useRateListing = () => {
  const invalidate = useInvalidateMarket();
  return useMutation({
    mutationFn: async ({
      listingId,
      ...body
    }: {
      listingId: string;
      stars: number;
      review?: string;
      token?: string;
    }) => {
      await api.put(`/api/skills/market/${listingId}/rating`, body);
    },
    onSuccess: invalidate,
  });
};

export const useReportListing = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({
      listingId,
      ...body
    }: {
      listingId: string;
      reason: SkillListingReportReason;
      details?: string;
      token?: string;
    }) =>
      (await api.post<{ ok: boolean; alreadyReported?: boolean }>(`/api/skills/market/${listingId}/report`, body)).data,
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['skill-market', 'review-queue', 'reports'] });
      void qc.invalidateQueries({ queryKey: ['skill-market', 'listing'] });
    },
  });
};

export const useModerateListing = () => {
  const invalidate = useInvalidateMarket();
  return useMutation({
    mutationFn: async ({
      listingId,
      ...body
    }: { listingId: string } & ({ action: 'delist'; reason: string } | { action: 'restore' })) => {
      await api.post(`/api/skills/market/${listingId}/moderate`, body);
    },
    onSuccess: invalidate,
  });
};

export const useReviewVersion = () => {
  const invalidate = useInvalidateMarket();
  return useMutation({
    mutationFn: async ({
      versionId,
      ...body
    }: { versionId: string } & (
      | { action: 'approve'; ackHighRisk?: boolean; ackMismatch?: boolean; note?: string }
      | { action: 'reject'; note: string }
      | { action: 'audit' }
    )) => {
      await api.post(`/api/skills/market/versions/${versionId}/review`, body);
    },
    onSuccess: invalidate,
  });
};

/** Pull the server's `{ code, suggestedName }` extras off a 409 so the UI can offer a rename / overwrite. */
export const conflictInfo = (error: unknown): { code?: string; suggestedName?: string } | null => {
  const res = (error as { response?: { status?: number; data?: { code?: string; suggestedName?: string } } })?.response;
  return res?.status === 409 ? (res.data ?? {}) : null;
};

/** The 409 codes of a version submit that `overwrite: true` clears after the user confirms. */
export const isOverwriteConflict = (error: unknown): boolean => {
  const code = conflictInfo(error)?.code;
  return code === 'stale_base' || code === 'pending_by_other';
};

/** The 409 of a proposal decision whose content was replaced after the reviewer loaded it. */
export const isProposalChanged = (error: unknown): boolean => conflictInfo(error)?.code === 'proposal_changed';

/** An org's Claude Code skill bundles (pages/api/skills/market/bundles) and the listings they may hold. */
export type SkillBundlesView = {
  bundles: ISkillBundle[];
  listings: { id: string; name: string; pluginName: string }[];
  canEdit: boolean;
};

export type SkillBundleInput = { name: string; description: string; listingIds: string[] };

/** Who owns a bundle set: an org (a bare id string stays accepted) or a Space. */
export type SkillBundleOwner = { orgId: string } | { spaceId: string };

const toBundleOwner = (owner: string | SkillBundleOwner): SkillBundleOwner =>
  typeof owner === 'string' ? { orgId: owner } : owner;

const bundlesKey = (owner: SkillBundleOwner) =>
  'spaceId' in owner ? ['skill-market', 'bundles', 'space', owner.spaceId] : ['skill-market', 'bundles', owner.orgId];

export const useSkillBundles = (ownerArg: string | SkillBundleOwner) => {
  const owner = toBundleOwner(ownerArg);
  return useQuery({
    queryKey: bundlesKey(owner),
    queryFn: async () => (await api.get<SkillBundlesView>('/api/skills/market/bundles', { params: owner })).data,
  });
};

export const useSaveSkillBundle = (ownerArg: string | SkillBundleOwner) => {
  const qc = useQueryClient();
  const owner = toBundleOwner(ownerArg);
  const ownerBody = 'spaceId' in owner ? { spaceId: owner.spaceId } : { organizationId: owner.orgId };
  return useMutation({
    mutationFn: async ({ id, ...input }: SkillBundleInput & { id?: string }) =>
      id
        ? (await api.put<ISkillBundle>(`/api/skills/market/bundles/${id}`, input)).data
        : (await api.post<ISkillBundle>('/api/skills/market/bundles', { ...input, ...ownerBody })).data,
    onSuccess: () => qc.invalidateQueries({ queryKey: bundlesKey(owner) }),
  });
};

export const useDeleteSkillBundle = (ownerArg: string | SkillBundleOwner) => {
  const qc = useQueryClient();
  const owner = toBundleOwner(ownerArg);
  return useMutation({
    mutationFn: async (id: string) => {
      await api.delete(`/api/skills/market/bundles/${id}`);
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: bundlesKey(owner) }),
  });
};
