import { z } from 'zod';
import { ImageProviderUsage } from '../../imageProviderUsage';
import { OpenAiNativeUsageObservations } from '../../openAiCacheWrite';
import { PlatformAttribution, platformAccountingPayload } from './PlatformAccountingTypes';
import { IBaseRepository } from './BaseTypes';
import { IMongoDocument } from './common';
import { CreditHolderType } from './CreditHolderTypes';
import { TURN_PHASES, TURN_STOP_CAUSES } from './SessionTypes';
import { NamedApiKeyUsage, ISourceUsage, ILedgerUsageTotal } from './CreditTransactionTypes';
import { ApiKeyCompletionSource, COMPLETION_SOURCES, CompletionSource, IPlatformEndpointUsage } from '../analytics';
import { COMPLETION_RUN_PURPOSES, COMPLETION_RUN_ROLES } from '../../constants/completionRuns';
import type {
  SpendActorScanParams,
  SpendBreakdown,
  SpendBreakdownParams,
  SpendFeatureAggregate,
  SpendFeaturesParams,
  SpendFeatureUsersPage,
  SpendFeatureUsersParams,
  SpendTimelineParams,
  SpendTimelineRow,
} from './SpendExplorerTypes';

/**
 * Which product surface generated the provider call.
 */
export const USAGE_EVENT_FEATURES = [
  'chat',
  'image_generation',
  'image_edit',
  'video_generation',
  'voice',
  'transcription',
  'text_to_speech',
  'sound_effects',
  'music_generation',
  'agent_execution',
  'completion_api',
  'tool',
  // Operational-model spend the app incurs on the user's behalf outside a direct
  // chat turn (auto-naming, summarization, tagging, context summarization). Billed
  // to free-tier holders, and to everyone when the billOperationalUsage setting is on.
  'operations',
  // Query-embedding spend (e.g. every search_knowledge_base semantic search).
  'embedding',
  // Synchronous POST /api/v1/decisions calls.
  'decision',
] as const;

export type UsageEventFeature = (typeof USAGE_EVENT_FEATURES)[number];

// 'degenerate': the call was aborted because the output stopped making progress and began
// repeating itself (DEGENERATE_FINISH_REASON). The tokens were really spent, so the row is
// priced like any other, but the outcome is not one the user got full value from - this is
// the key a future refund sweep would filter on.
export const USAGE_EVENT_STATUSES = ['ok', 'error', 'timeout', 'refusal', 'degenerate'] as const;

export type UsageEventStatus = (typeof USAGE_EVENT_STATUSES)[number];

/**
 * Whose provider key paid for the call: the platform's (admin setting or self-host env) or the
 * user's own stored key. Only the platform's draws down the platform's vendor plan.
 */
export const USAGE_KEY_SOURCES = ['platform', 'user'] as const;

export type UsageKeySource = (typeof USAGE_KEY_SOURCES)[number];

/** Where a UsageEvent's rates came from: a ModelPrice catalog row, or the adapter literal fallback. */
export const USAGE_PRICE_SOURCES = ['catalog', 'literal'] as const;

export type UsagePriceSource = (typeof USAGE_PRICE_SOURCES)[number];

/** USD per token for the pricing tier that priced a call (see AppliedRates in models.ts). */
export const UsageEventRates = z.object({
  /** The pricing-map key (input-token threshold) of the tier applied. */
  tierKey: z.number(),
  input: z.number(),
  output: z.number(),
  cacheRead: z.number().optional(),
  cacheWrite: z.number().optional(),
  imageInput: z.number().optional(),
  /** Stamped only on a row that wrote with the 1-hour TTL. */
  cacheWrite1h: z.number().optional(),
  /** The off-peak factor (ModelInfo.offPeak) already applied to every rate above; absent for an unscheduled model. */
  offPeakMultiplier: z.number().optional(),
});

export type IUsageEventRates = z.infer<typeof UsageEventRates>;

/** One provider request of a multi-turn completion, with the tier it was priced on. */
export const UsageEventTurn = z.object({
  inputTokens: z.number(),
  outputTokens: z.number(),
  imageInputTokens: z.number().optional(),
  cacheReadTokens: z.number().optional(),
  cacheWriteTokens: z.number().optional(),
  cacheWrite1hTokens: z.number().optional(),
  tierKey: z.number(),
  /** Epoch ms the request was sent and its usage arrived (TurnUsage), which decide its off-peak multiplier. */
  startedAt: z.number().optional(),
  finishedAt: z.number().optional(),
});

export type IUsageEventTurn = z.infer<typeof UsageEventTurn>;

/** Most turns one UsageEvent stores; a longer completion keeps the first N-1 plus one aggregated tail entry. */
export const USAGE_EVENT_TURN_USAGE_CAP = 100;

/**
 * What funded the credits a usage event spent. `unknown` covers legacy-backfill lots and
 * credits no lot accounts for (lot stamping is best-effort and an admin absolute-set
 * balance can leave lots short of the real history).
 */
export const USAGE_FUNDING_SOURCES = ['granted', 'purchased', 'subscription', 'unknown'] as const;
export type UsageFundingSource = (typeof USAGE_FUNDING_SOURCES)[number];

/** Credits per funding source; the four values sum to the event's creditsCharged. */
export const UsageFundingBreakdown = z.object({
  granted: z.number(),
  purchased: z.number(),
  subscription: z.number(),
  unknown: z.number(),
});

export type IUsageFundingBreakdown = z.infer<typeof UsageFundingBreakdown>;

/**
 * The background job behind a system-sourced operational row (see recordSessionOperationalUsage).
 * Names the job on an admin usage receipt; never derived from the content the job read or wrote.
 */
export const USAGE_EVENT_OPERATIONS = [
  'notebook_naming',
  'notebook_summary',
  'notebook_tagging',
  'context_summary',
  'memento',
  'assistant_brief',
  'delegated_item',
  'document_obligation',
  'org_feedback_summary',
  'quest_export_summary',
  'lake_inconsistency_detection',
] as const;

export type UsageEventOperation = (typeof USAGE_EVENT_OPERATIONS)[number];

/**
 * How a request was run, for the admin usage receipt. Metadata only by contract: never prompt or
 * reply text, file names or titles. Absent on rows written before it existed.
 */
export const UsageEventRequestMeta = z.object({
  /** True when this usage took the cheap lane. An absent marker counts as ordinary spend. */
  cheapLane: z.boolean().optional(),
  /** The provider's finish reason, e.g. end_turn, max_tokens, tool_use. */
  stopReason: z.string().max(64).optional(),
  /** The output ceiling the request was sent with, before any credit cap. */
  maxOutputTokens: z.number().optional(),
  /** The lowest per-round output budget the balance cap set; present only when the cap bound. */
  creditCapOutputTokens: z.number().optional(),
  /** True when the turn was stopped because the balance could not pay for more. */
  stoppedForCredits: z.boolean().optional(),
  /** The reasoning effort asked for: the user's explicit choice, or auto plus the classified complexity. */
  reasoningEffort: z.string().max(32).optional(),
  /** The extended-thinking budget sent, when thinking was on. */
  thinkingBudgetTokens: z.number().optional(),
  /** The part of outputTokens that is our estimate of thinking in a call cut off before its usage was reported. */
  estimatedThinkingTokens: z.number().optional(),
  /** Tool calls by tool name. */
  toolCalls: z.array(z.object({ name: z.string().max(128), count: z.number() })).optional(),
  attachmentCount: z.number().optional(),
  /** Total size of the attachments, in bytes. */
  attachmentBytes: z.number().optional(),
  operation: z.enum(USAGE_EVENT_OPERATIONS).optional(),
  /** What ended the turn early. Kept here too because retrying a turn overwrites its quest. */
  stopCause: z.enum(TURN_STOP_CAUSES).optional(),
  /** What the model was doing when it was cut off; `thinking` explains a charge with no output. */
  endedInPhase: z.enum(TURN_PHASES).optional(),
  /** Reply characters the user was shown; 0 is meaningful. */
  charsShown: z.number().optional(),
});

export type IUsageEventRequestMeta = z.infer<typeof UsageEventRequestMeta>;

/**
 * The verified run a completion was attributed to (CompletionRunAttributionSchema, as sent).
 * Stored as sent: an absent `purpose` reads as `turn`. Absent on rows not attributed to a run.
 */
export const UsageEventRun = z.object({
  runId: z.string(),
  role: z.enum(COMPLETION_RUN_ROLES),
  purpose: z.enum(COMPLETION_RUN_PURPOSES).optional(),
  taskId: z.string().optional(),
  attemptId: z.string().optional(),
  parentSessionId: z.string().optional(),
  // The caller's untrusted, display-only session id; never an authorization input.
  sessionId: z.string().max(128).optional(),
});

export type IUsageEventRun = z.infer<typeof UsageEventRun>;

/**
 * One row per provider API call. Ties true COGS (costUsd, frozen
 * at write time) to what the user was debited (creditsCharged) so margin per
 * model/user is queryable. Dual-written at settlement time; never part of the
 * billing path itself.
 */
export const AttributedUsageEvent = z.object({
  attribution: z.undefined().optional(),
  providerCallId: z.undefined().optional(),
  usageOccurredAt: z.undefined().optional(),
  recordedAt: z.undefined().optional(),
  id: z.string().optional(), // MongoDB ObjectId
  /** App-level correlation id: questId for chat/image/video, session/run id otherwise. */
  requestId: z.string(),
  userId: z.string(),
  /** Credit holder actually debited (user or organization). */
  ownerId: z.string(),
  ownerType: z.enum(CreditHolderType),
  sessionId: z.string().optional(),
  /** Explicit project context validated against access and billing ownership at execution time. */
  projectId: z.string().optional(),
  /**
   * Data lake this call is 1:1 attributable to (ingestion embeds and research-run judge calls -
   * a query embedding can span multiple lakes and is never attributed here). Unset for
   * every other feature/call.
   */
  dataLakeId: z.string().optional(),
  feature: z.enum(USAGE_EVENT_FEATURES),
  /** Provider/backend, e.g. 'bedrock', 'openai', 'gemini'. */
  provider: z.string(),
  /** Exact model id string used for the call. */
  model: z.string(),
  /**
   * Admin-only: the provider/model that actually ran, set only when the restricted tier substituted it.
   * provider/model above keep the requested ids; costUsd prices the executed model. Never return to users.
   */
  executedProvider: z.string().optional(),
  executedModel: z.string().optional(),

  // Token quantities. inputTokens/outputTokens are ALWAYS the local tokenizer
  // estimate and providerInputTokens/providerOutputTokens ALWAYS the provider's
  // counts, so the delta stays a comparable estimate-quality metric across all
  // rows. settledBasis says which of the two priced costUsd/creditsCharged.
  // The exception: outputTokens also includes requestMeta.estimatedThinkingTokens,
  // which providerOutputTokens does not and the delta leaves out.
  inputTokens: z.number().default(0),
  outputTokens: z.number().default(0),
  cachedInputTokens: z.number().default(0),
  cacheWriteTokens: z.number().default(0),
  providerInputTokens: z.number().optional(),
  providerOutputTokens: z.number().optional(),
  settledBasis: z.enum(['provider', 'local']).optional(),
  /** Images generated / video seconds, for per-unit modalities. */
  units: z.number().optional(),

  /** True provider COGS in USD, computed and frozen at write time. */
  costUsd: z.number(),
  /**
   * Full credit cost of this call, including any part written off below; what the owner was
   * actually debited is creditsCharged - writtenOffCredits.
   */
  creditsCharged: z.number(),
  /**
   * Credits written off by the zero-balance shortfall clamp (quest-level,
   * recorded on the settlement event). Collected revenue is
   * sum(creditsCharged) - sum(writtenOffCredits); absent means nothing written off.
   */
  writtenOffCredits: z.number().optional(),
  /**
   * The credit hold the settled turn reserved before it ran (chat settlement events only). Set so a
   * turn that settled far above its hold can be found per account; absent on other events.
   */
  reservedCredits: z.number().optional(),
  /**
   * creditsCharged split by what funded it, stamped by UsageEventRepository.record() from
   * the holder's credit lots (see attributeChargeToFundingSources). Absent on zero-credit
   * rows and on rows written before stamping existed.
   */
  fundingBreakdown: UsageFundingBreakdown.optional(),

  status: z.enum(USAGE_EVENT_STATUSES).default('ok'),
  latencyMs: z.number().optional(),

  // Denormalized origin, copied from the same call's ledger write so a single
  // UsageEvent aggregation can co-slice by feature AND source AND consumer with
  // frozen COGS. Invariant: these must match the paired CreditTransaction's
  // source/apiKeyId. Both optional: recorders whose ledger write carries no
  // source leave them unset, and those rows fall into the UNCLASSIFIED_SOURCE
  // bucket in aggregation (mirrors the ledger).
  /** Originating surface (web/cli/desktop/mcp/api/agent/system); unset => unclassified. */
  source: z.enum(COMPLETION_SOURCES).optional(),
  /** API key that authed the call; present only for API-key-authed usage. */
  apiKeyId: z.string().optional(),
  /** Whose provider key served the call. Set on vendor-quota paths (ElevenLabs); unset elsewhere and on older rows. */
  keySource: z.enum(USAGE_KEY_SOURCES).optional(),

  // Price stamp, written at text-model settlement so a refund or audit can recompute the
  // charge from the rates actually applied. All optional: rows written before the stamp, and
  // non-text features (image, voice, ...), leave them unset.
  /** 'catalog' when a ModelPrice row priced the call, 'literal' when the adapter literal did. */
  priceSource: z.enum(USAGE_PRICE_SOURCES).optional(),
  /** The ModelPrice row in force; set only when priceSource is 'catalog'. */
  priceRowId: z.string().optional(),
  /**
   * Rates of the tier applied, after any off-peak discount (rates.offPeakMultiplier). A multi-turn
   * row whose turns hit different tiers or sides of an off-peak boundary carries the rates of its
   * largest turn; turnUsage has each turn's own tierKey and timestamps, but not that turn's rates,
   * so only a single-tier, single-period text charge is recomputable from its own fields. Provider-basis chat
   * rows use providerInputTokens/providerOutputTokens plus the cache buckets, with output being
   * providerOutputTokens + requestMeta.estimatedThinkingTokens. Local-estimate chat
   * rows use input * (inputTokens - cachedInputTokens) + cacheRead * cachedInputTokens
   * + output * outputTokens. Operational and CLI rows use disjoint input/cache buckets instead:
   * input * inputTokens + cacheRead * cachedInputTokens + cacheWrite * cacheWriteTokens
   * + output * outputTokens, even when settledBasis is 'local' or unset.
   * Local-estimate chat rows are inexact when a fallback uses a different tokenEstimateMultiplier:
   * inputTokens remains in the requested model's units. Tool spend on other models is not covered.
   */
  rates: UsageEventRates.optional(),
  /**
   * Per-turn usage, written only when the completion settled over more than one provider
   * request (tool loops bill turn by turn). Capped at USAGE_EVENT_TURN_USAGE_CAP entries.
   */
  turnUsage: z.array(UsageEventTurn).optional(),
  /** True when turnUsage was capped: its last entry is the sum of every turn from there on. */
  turnUsageTruncated: z.boolean().optional(),
  /** The part of cacheWriteTokens written with the 1-hour TTL, priced at rates.cacheWrite1h. Absent when none. */
  cacheWrite1hTokens: z.number().optional(),
  openAiUsageObservations: OpenAiNativeUsageObservations.optional(),
  imageProviderUsage: ImageProviderUsage.optional(),
  /** How the request ran, for the admin usage receipt (see UsageEventRequestMeta). */
  requestMeta: UsageEventRequestMeta.optional(),
  /** The completion run this call's spend belongs to (see UsageEventRun). */
  run: UsageEventRun.optional(),

  createdAt: z.date(),
  updatedAt: z.date(),
});

export const PlatformUsageEvent = AttributedUsageEvent.omit({
  attribution: true,
  providerCallId: true,
  usageOccurredAt: true,
  recordedAt: true,
})
  .extend({
    attribution: PlatformAttribution,
    providerCallId: z.string().min(1).max(128),
    usageOccurredAt: z.date(),
    recordedAt: z.date(),
    timestampSource: z.enum(['provider', 'dispatch']),
    dispatchedAt: z.date(),
    completedAt: z.date(),
    providerRequestId: z.string().max(256).optional(),
    userId: z.never().optional(),
    ownerId: z.never().optional(),
    ownerType: z.never().optional(),
    sessionId: z.never().optional(),
    projectId: z.never().optional(),
    dataLakeId: z.never().optional(),
    apiKeyId: z.never().optional(),
    fundingBreakdown: z.never().optional(),
    writtenOffCredits: z.never().optional(),
    reservedCredits: z.never().optional(),
    units: z.never().optional(),
    turnUsage: z.never().optional(),
    turnUsageTruncated: z.never().optional(),
    requestMeta: z.never().optional(),
    run: z.never().optional(),
    latencyMs: z.number().finite().nonnegative().optional(),
    feature: z.literal('operations'),
    source: z.literal('system'),
    keySource: z.literal('platform'),
    creditsCharged: z.literal(0),
    costUsd: z.number().finite().nonnegative(),
    provider: z.string().min(1).max(128),
    model: z.string().min(1).max(256),
    providerInputTokens: z.number().int().nonnegative(),
    providerOutputTokens: z.number().int().nonnegative(),
    inputTokens: z.literal(0).default(0),
    outputTokens: z.literal(0).default(0),
    cachedInputTokens: z.number().int().nonnegative(),
    cacheWriteTokens: z.number().int().nonnegative(),
    cacheWrite1hTokens: z.number().int().nonnegative().optional(),
    settledBasis: z.literal('provider'),
    priceSource: z.enum(USAGE_PRICE_SOURCES),
    executedProvider: z.never().optional(),
    executedModel: z.never().optional(),
    rates: UsageEventRates.extend({
      tierKey: z.number().finite().nonnegative(),
      input: z.number().finite().nonnegative(),
      output: z.number().finite().nonnegative(),
      cacheRead: z.number().finite().nonnegative().optional(),
      cacheWrite: z.number().finite().nonnegative().optional(),
      cacheWrite1h: z.number().finite().nonnegative().optional(),
    }),
  })
  .strict()
  .superRefine((event, ctx) => {
    const oneHour = event.cacheWrite1hTokens ?? 0;
    if (
      oneHour > event.cacheWriteTokens ||
      (event.cachedInputTokens > 0 && event.rates.cacheRead === undefined) ||
      (event.cacheWriteTokens > oneHour && event.rates.cacheWrite === undefined) ||
      (oneHour > 0 && event.rates.cacheWrite1h === undefined) ||
      (event.priceSource === 'catalog' && !event.priceRowId)
    ) {
      ctx.addIssue({ code: 'custom', message: 'Incomplete platform pricing provenance' });
    }
    const expected =
      event.providerInputTokens * event.rates.input +
      event.providerOutputTokens * event.rates.output +
      event.cachedInputTokens * (event.rates.cacheRead ?? 0) +
      (event.cacheWriteTokens - oneHour) * (event.rates.cacheWrite ?? 0) +
      oneHour * (event.rates.cacheWrite1h ?? 0);
    if (Math.abs(expected - event.costUsd) > Math.max(1e-12, Math.abs(expected) * 1e-9)) {
      ctx.addIssue({ code: 'custom', message: 'Platform cost does not match measured usage and rates' });
    }
    if (
      event.requestId !== event.attribution.executionId ||
      event.usageOccurredAt > event.completedAt ||
      (event.timestampSource === 'dispatch' && event.usageOccurredAt.getTime() !== event.dispatchedAt.getTime()) ||
      event.completedAt < event.dispatchedAt ||
      event.recordedAt < event.completedAt
    ) {
      ctx.addIssue({ code: 'custom', message: 'Invalid platform accounting timestamps' });
    }
  });

export const UsageEvent = z.union([PlatformUsageEvent, AttributedUsageEvent]);
export type IAttributedUsageEvent = z.infer<typeof AttributedUsageEvent>;
export type IPlatformUsageEvent = z.infer<typeof PlatformUsageEvent>;
export type IUsageEvent = z.infer<typeof UsageEvent>;
export type IAttributedUsageEventInput = Omit<IAttributedUsageEvent, 'id' | 'createdAt' | 'updatedAt'>;
export type IPlatformUsageEventInput = Omit<IPlatformUsageEvent, 'id' | 'createdAt' | 'updatedAt'>;

export function platformUsagePayload(event: IPlatformUsageEvent | IPlatformUsageEventInput): string {
  const {
    id: _id,
    createdAt: _createdAt,
    updatedAt: _updatedAt,
    recordedAt: _recordedAt,
    ...fact
  } = event as IPlatformUsageEvent;
  return platformAccountingPayload(fact);
}

export type IUsageEventDocument = IUsageEvent & IMongoDocument;

/** Input for recording an event (server sets id/timestamps). */
export type IUsageEventInput = IAttributedUsageEventInput;
export type IAnyUsageEventInput = IAttributedUsageEventInput | IPlatformUsageEventInput;

/** The price-stamp fields of a UsageEvent, as built by buildUsagePriceStamp. */
export type UsagePriceStamp = Pick<
  IUsageEventInput,
  'priceSource' | 'priceRowId' | 'rates' | 'turnUsage' | 'turnUsageTruncated' | 'cacheWrite1hTokens'
>;

/** One aggregation bucket of v_margin_by_model_day (schema-doc naming). */
export interface IModelDayMargin {
  day: string; // YYYY-MM-DD (UTC)
  provider: string;
  model: string;
  // Equal to provider/model unless the request was served by a substitute model.
  executedProvider?: string;
  executedModel?: string;
  requests: number;
  cogsUsd: number;
  creditsCharged: number;
}

/** One aggregation bucket of margin-by-user. */
export interface IUserMargin {
  userId: string;
  requests: number;
  cogsUsd: number;
  creditsCharged: number;
}

/** One aggregation bucket of monthly COGS by provider (invoice reconciliation). */
export interface IProviderMonthCogs {
  month: string; // YYYY-MM (UTC)
  provider: string;
  requests: number;
  cogsUsd: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
}

/**
 * One aggregation bucket of settlement basis (provider vs local pricing).
 * Rows with settledBasis unset (events predating this field) are excluded,
 * not bucketed as a third basis - they'd misrepresent estimate quality.
 */
export interface ISettlementBreakdown {
  settledBasis: 'provider' | 'local';
  requests: number;
  creditsCharged: number;
  writtenOffCredits: number;
  /** Total (providerInputTokens - inputTokens) across bucketed rows; only rows with both counts > 0 contribute. */
  inputTokenDelta: number;
  /**
   * Total (providerOutputTokens - outputTokens) across bucketed rows, with estimatedThinkingTokens taken
   * off outputTokens first; only rows with both counts > 0 contribute.
   */
  outputTokenDelta: number;
  /** Count of rows contributing to the token deltas above (providerInputTokens/providerOutputTokens both > 0). */
  deltaSampleSize: number;
}

/**
 * Provider cost and credits by funding source for one signup-week cohort over the report
 * window (admin usage-margin view 'funding-cohort').
 */
export interface IFundingCohortCost {
  /** Monday 00:00 UTC of the spending users' signup week; null when the user record is gone. */
  cohortWeek: Date | null;
  /** Distinct spending users in the cohort over the window. */
  accounts: number;
  /** Each row's costUsd split by its fundingBreakdown shares. */
  costUsd: Record<UsageFundingSource, number>;
  credits: Record<UsageFundingSource, number>;
  /**
   * Provider cost on rows without a fundingBreakdown: zero-credit calls, rows written before
   * stamping, and rows whose funding lookup failed.
   */
  unattributedCostUsd: number;
  platformCostUsd: number;
}

/** Shared spend totals for any owner-scoped usage aggregation bucket. */
export interface IUsageSpendBucket {
  requests: number;
  /** True provider COGS in USD over the bucket. */
  cogsUsd: number;
  /** Credits debited from the owner over the bucket. */
  creditsCharged: number;
}

/** Owner spend for one UTC day (burn chart point). */
export interface IOwnerSpendDay extends IUsageSpendBucket {
  day: string; // YYYY-MM-DD (UTC)
}

/** Owner spend attributed to one member (the user who ran the call). */
export interface IOwnerSpendMember extends IUsageSpendBucket {
  userId: string;
}

export interface IOwnerSpendProject extends IUsageSpendBucket {
  /** Null means historical, missing or ambiguous attribution; never inferred from session membership. */
  projectId: string | null;
}

/** Owner spend for one provider/model pair. */
export interface IOwnerSpendModel extends IUsageSpendBucket {
  provider: string;
  model: string;
}

/** Admin-only spend row: executed* is the provider/model that actually ran (coalesced to requested). Never return to users. */
export interface IAdminSpendModel extends IOwnerSpendModel {
  executedProvider?: string;
  executedModel?: string;
}

/** Owner spend for one product surface (chat, agent_execution, operations, embedding, ...). */
export interface IOwnerSpendFeature extends IUsageSpendBucket {
  feature: UsageEventFeature;
}

/**
 * One owner's usage rolled up every way the dashboard needs it, computed in a
 * single pass so the cuts always reconcile against the same event set.
 * `overTime` is ascending by day (chart order); the breakdowns are descending
 * by creditsCharged (biggest spenders first).
 */
export interface IOwnerUsageSummary {
  overTime: IOwnerSpendDay[];
  byMember: IOwnerSpendMember[];
  byProject: IOwnerSpendProject[];
  byModel: IOwnerSpendModel[];
  byFeature: IOwnerSpendFeature[];
  totals: IUsageSpendBucket;
}

/**
 * Same rollup as IOwnerUsageSummary minus byMember: the data-lake spend view has no UI that
 * reads per-uploader-user rows, so the wire shape omits them rather than exposing raw userIds
 * to any owner/curator/org-admin who can view a lake's spend.
 */
export type ILakeUsageSummary = Omit<IOwnerUsageSummary, 'byMember' | 'byProject'>;

/** A member spend bucket with the user id resolved to a display name by the API. */
export type NamedOwnerSpendMember = IOwnerSpendMember & { userName?: string };

/**
 * Platform-wide spend attributed to one API-key consumer. Only completion_api
 * events carry an apiKeyId, so this is the programmatic-consumer cut with frozen
 * COGS the ledger alone cannot give (the ledger has the key but not COGS/feature).
 */
export interface IPlatformConsumerUsage extends IUsageSpendBucket {
  apiKeyId: string;
  inputTokens: number;
  outputTokens: number;
}

/** A consumer bucket with the API key + owner resolved to display labels by the API. */
export type NamedPlatformConsumerUsage = IPlatformConsumerUsage & {
  keyName?: string;
  keyPrefix?: string;
  ownerId?: string;
  ownerType?: CreditHolderType;
  ownerName?: string;
};

export interface IProviderUnitsParams {
  provider: string;
  from: Date;
  to: Date;
  /**
   * A per-call units value the vendor prices flat (ElevenLabs bills an auto-duration sound effect per generation,
   * and we record it as the default duration). Rows with exactly this value are bucketed apart, flagged atDefaultUnits.
   */
  defaultUnits?: number;
}

/** One bucket of providerUnitsBreakdown. keySource is null on rows written before it was recorded. */
export interface IProviderUnitsRow {
  day: string; // YYYY-MM-DD (UTC)
  feature: UsageEventFeature;
  model: string;
  userId?: string;
  keySource: UsageKeySource | null;
  status: UsageEventStatus;
  /** True for the bucket of rows whose units equal params.defaultUnits; always false without it. */
  atDefaultUnits: boolean;
  requests: number;
  units: number;
}

/**
 * Optional platform-summary filters. `source` and `ownerType` are applied as the
 * same kind of $match addition - not separate query paths - so omitting either
 * spans all sources / all owner types.
 */
export interface IPlatformUsageParams {
  days?: number;
  source?: CompletionSource;
  ownerType?: CreditHolderType;
}

/**
 * Cross-owner platform usage rolled up every way the admin view needs it, in a
 * single pass so all cuts reconcile against the same event set. `overTime` is
 * ascending by day; breakdowns are descending by creditsCharged.
 */
export interface IPlatformUsageSummary {
  overTime: IOwnerSpendDay[];
  byFeature: IOwnerSpendFeature[];
  byConsumer: IPlatformConsumerUsage[];
  byModel: IAdminSpendModel[];
  totals: IUsageSpendBucket;
}

/**
 * Owners the usage dashboard serves. Agent-held credit pools have no dashboard,
 * so the wire contract narrows to the two owners a human can view.
 */
export type UsageOwnerType = CreditHolderType.User | CreditHolderType.Organization;

/**
 * Wire shape of GET /api/usage: one owner's usage summary with member ids
 * resolved to names, plus the echo of the query that produced it. The shape is
 * identical for User and Organization owners. A User owner's `byMember` collapses
 * to a single self-row (the summary groups on userId unconditionally), which is
 * not meaningful, so the client renders the by-member cut only for Organizations.
 */
export interface IUsageDashboardResponse {
  ownerId: string;
  ownerType: UsageOwnerType;
  /** Trailing window the summary covers. */
  days: number;
  overTime: IOwnerSpendDay[];
  byMember: NamedOwnerSpendMember[];
  byProject: IOwnerSpendProject[];
  byModel: IOwnerSpendModel[];
  byFeature: IOwnerSpendFeature[];
  /** API-token spend grouped by key (from the ledger; only completion_api_usage and decision_usage carry a key). */
  byApiKey: NamedApiKeyUsage[];
  /**
   * Spend grouped by originating surface (from the ledger, the only source
   * carrying `source`; credits only, no COGS). Sums to the owner's ledger AI
   * spend, which can drift from `totals` - that comes from UsageEvent.
   */
  bySource: ISourceUsage[];
  /**
   * The owner's ledger spend for the same window. `totals` counts usage events only, so charges
   * written to the ledger without one (e.g. app-specific charges) show up here and not there.
   */
  ledger: ILedgerUsageTotal;
  totals: IUsageSpendBucket;
}

/**
 * Wire shape of GET /api/admin/platform-usage: the platform-wide usage summary
 * (feature/COGS/credits from UsageEvent, source- and ownerType-filterable) with
 * consumers resolved to key/owner labels. Endpoint/latency data is a separate
 * route (IPlatformEndpointUsageResponse) so the frontend never implies
 * COGS-per-endpoint.
 */
export interface IPlatformUsageDashboardResponse {
  /** Trailing window the UsageEvent summary covers. */
  days: number;
  /** Echo of the source filter, if any (default: all sources). */
  source?: CompletionSource;
  /** Echo of the ownerType filter, if any (default: all owner types). */
  ownerType?: CreditHolderType;
  overTime: IOwnerSpendDay[];
  byFeature: IOwnerSpendFeature[];
  byConsumer: NamedPlatformConsumerUsage[];
  byModel: IAdminSpendModel[];
  totals: IUsageSpendBucket;
}

/**
 * Wire shape of GET /api/admin/platform-usage/endpoints: the endpoint/latency
 * rollup from ApiKeyUsageLog (request counts only, no COGS/credits). Served
 * separately from the credit summary so its filter is independent of the
 * dashboard-wide source/owner/window controls.
 */
export interface IPlatformEndpointUsageResponse {
  /** Echo of the source filter, if any (default: all API-key sources). */
  source?: ApiKeyCompletionSource;
  /** Always the log's full TTL; mirrors ENDPOINT_TTL_DAYS in pages/api/admin/platform-usage/endpoints.ts. */
  windowDays: number;
  endpoints: IPlatformEndpointUsage;
}

/** A spend bucket that also carries token quantities, for session-level detail. */
export interface IUsageSpendWithTokens extends IUsageSpendBucket {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
}

/** Session spend for one quest (requestId is the questId for chat/image/video). */
export interface ISessionQuestUsage extends IUsageSpendWithTokens {
  requestId: string;
}

/** Session spend for one provider/model pair. */
export interface ISessionModelUsage extends IUsageSpendWithTokens {
  provider: string;
  model: string;
  /** Admin-only: the provider/model that actually ran. Present only when requested via includeExecuted. */
  executedProvider?: string;
  executedModel?: string;
}

/**
 * One session's usage rolled up by quest and by model in a single pass, plus
 * totals. Powers the per-session usage-detail drill-down.
 */
export interface ISessionUsageSummary {
  totals: IUsageSpendWithTokens;
  byQuest: ISessionQuestUsage[];
  byModel: ISessionModelUsage[];
}

/**
 * Filters for the admin Spend rollup. Date bounds map to `createdAt` as the half-open
 * window `[from, to)` - the upper bound is exclusive so a window and the equal-length
 * prior window before it (whose `to` is this window's `from`) don't both count an event
 * at the shared instant. Omitting a field spans all. `userId`/`model` mirror the
 * ModelMetrics user/model filters. Status is intentionally not a filter here: it would
 * distort the error-rate KPI, which is derived from the same event set.
 */
export interface ISpendSummaryFilters {
  from?: Date;
  to?: Date;
  userId?: string;
  model?: string;
}

/** Spend for one credit holder (the account behind the events) over the window. */
export interface ISpendAccountBucket extends IUsageSpendBucket {
  ownerId: string;
  ownerType: CreditHolderType;
  /** error + timeout events, the same fold as the window-level error rate. */
  failures: number;
  /** p95 latency in ms over this account's events; 0 when none carries latencyMs. */
  p95LatencyMs: number;
}

/** COGS for one UTC day (Spend daily-cost line point). */
export interface ISpendCostDay {
  day: string; // YYYY-MM-DD (UTC)
  cogsUsd: number;
}

/** p50/p95 request latency in ms over the window; 0 when no event carries latencyMs. */
export interface ISpendLatency {
  p50: number;
  p95: number;
}

/**
 * Request-outcome counts over the window. The error rate folds `errors` and
 * `timeouts` together (both are failed calls); `refusals` and `degenerates` are counted
 * separately so each COULD read as its own rate rather than an error - a degenerate call did
 * return content and bill normally, it just stopped making progress first. `degenerates` are
 * written via `earlyStopStamp.ts`; `refusals` there too for a settled refusal, and by the
 * chat/CLI completion paths for a safety-classifier refusal that fell back (an unbilled row
 * per refused call, so the fallback's own row still counts in `total`).
 */
export interface ISpendStatusCounts {
  total: number;
  errors: number;
  timeouts: number;
  refusals: number;
  degenerates: number;
}

/**
 * One window's spend rolled up every way the admin Spend tab needs it, in a
 * single aggregation so all cuts reconcile against the same event set. `byModel`
 * and `byAccount` are descending by cogsUsd (both are capped, and the tab ranks
 * and truncates them by cost); `dailyCost` is ascending by day. p50/p95 latency
 * and status counts are not available from the margin rollups, hence this
 * dedicated summary. The API layer adds vs-prior deltas, owner-name resolution,
 * and the client SpendData shape on top.
 */
export interface ISpendSummary {
  totals: IUsageSpendBucket;
  /** Distinct credit holders (ownerId) with at least one event in the window. */
  activeAccounts: number;
  latency: ISpendLatency;
  status: ISpendStatusCounts;
  byModel: IAdminSpendModel[];
  byAccount: ISpendAccountBucket[];
  dailyCost: ISpendCostDay[];
}

/*
 * Spend-tab wire contract. This is the shape GET /api/admin/spend returns and the
 * admin Spend tab renders - the single source of truth shared by the handler and
 * the client. The handler maps the raw ISpendSummary rollups (above) into this,
 * layering display labels, formatting hints, and vs-prior deltas.
 */

/** How a KPI's raw numeric value should be rendered. */
export type SpendKpiFormat = 'currency' | 'currencyPrecise' | 'number' | 'ms' | 'percent';

/** Stable identifier for each KPI card so wiring can map query results by key. */
export type SpendKpiKey =
  | 'estCost'
  | 'requests'
  | 'costPerRequest'
  | 'creditsUsed'
  | 'activeAccounts'
  | 'p50Latency'
  | 'p95Latency'
  | 'errorRate'
  | 'refusalRate'
  | 'degenerateRate';

export interface SpendKpi {
  key: SpendKpiKey;
  label: string;
  /** Raw value for the current period; the component handles formatting. */
  value: number;
  /** Raw value for the immediately prior period, used to compute the delta. */
  priorValue: number;
  format: SpendKpiFormat;
  /**
   * Whether an increase is a good thing. Drives the delta color: cost/latency
   * rising is bad (red), requests/credits rising is good (green).
   */
  higherIsBetter: boolean;
}

/** A fixed limit an account crossed in the window (see SPEND_ACCOUNT_FLAG_THRESHOLDS). */
export type SpendAccountFlag = 'dailyCost' | 'errorRate' | 'p95Latency';

/**
 * Fixed limits for flagging an account on the Spend tab. Cost is the window's
 * average per day (estCost / window days, at least one day), not the peak day.
 * The rate and latency flags need `minRequests` events so a handful of calls
 * can't trip them. The tab prints these values, so a change here shows there.
 */
export const SPEND_ACCOUNT_FLAG_THRESHOLDS = {
  dailyCostUsd: 50,
  errorRate: 0.05,
  p95LatencyMs: 120_000,
  minRequests: 20,
} as const;

export interface SpendByAccountRow {
  accountId: string;
  accountName: string;
  estCost: number;
  requests: number;
  creditsUsed: number;
  costPerRequest: number;
  /** (errors + timeouts) / requests, 0..1. */
  errorRate: number;
  p95LatencyMs: number;
  /** Limits this account crossed; empty when none. */
  flags: SpendAccountFlag[];
}

export interface CostByModelRow {
  modelId: string;
  modelName: string;
  estCost: number;
  requests: number;
  /** Share of total est. cost across all models, 0..1. */
  share: number;
}

export interface DailyCostPoint {
  /** ISO date, YYYY-MM-DD. */
  date: string;
  cost: number;
}

/** Default spend window (in days) when no explicit range is selected. */
export const SPEND_DEFAULT_WINDOW_DAYS = 30;

export interface SpendData {
  /**
   * Human label for the selected period, echoing the ControlPanel range. Formatted
   * on the CLIENT in the viewer's local timezone (see spendPeriodLabels / useSpend),
   * NOT part of the server payload: the handler only has UTC instants and never
   * receives the caller's timezone, so a local-midnight range formatted server-side
   * lands a day early east of UTC. See SpendServerPayload.
   */
  periodLabel: string;
  /** Human label for the prior comparison period; client-formatted, see periodLabel. */
  priorPeriodLabel: string;
  /**
   * Whether any events settled in the window. Authoritative empty-state signal
   * so the tab does not have to infer it from whichever derived cut happens to be
   * empty.
   */
  hasData: boolean;
  /**
   * True distinct credit-holder count in the window. `byAccount` is capped to the
   * top spenders, so the tab compares this against `byAccount.length` to tell when
   * the table is partial.
   */
  activeAccounts: number;
  kpis: SpendKpi[];
  byAccount: SpendByAccountRow[];
  byModel: CostByModelRow[];
  dailyCost: DailyCostPoint[];
}

/**
 * What GET /api/admin/spend actually returns. The tz-local period labels are added
 * by the client (they can't be formatted server-side, and are omitted from the 12h
 * response cache so a label can't leak across callers in different timezones).
 */
export type SpendServerPayload = Omit<SpendData, 'periodLabel' | 'priorPeriodLabel'>;

/** One model's slice of an agent execution's iteration billing. */
export interface ISessionAgentModelUsage {
  model: string;
  iterations: number;
  credits: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

/**
 * An agent execution that ran in a session, with its iteration billing rolled
 * up by model. `totalCreditsUsed` is the execution's own atomic total (includes
 * children rolled up on completion); `parentExecutionId` marks subagent runs.
 */
export interface ISessionAgentExecution {
  executionId: string;
  status?: string;
  parentExecutionId?: string;
  totalCreditsUsed: number;
  iterationCount: number;
  byModel: ISessionAgentModelUsage[];
}

/** Wire shape of GET /api/admin/session-usage. */
export interface ISessionUsageResponse {
  sessionId: string;
  usage: ISessionUsageSummary;
  executions: ISessionAgentExecution[];
}

/** The settlement that most exceeded its hold, from largestSettlementOverHold. */
export interface ISettlementOverHold {
  reservedCredits: number;
  settledCredits: number;
  /** settledCredits / reservedCredits. */
  ratio: number;
}

export interface IUserUsageActivity {
  events: number;
  completed: number;
  failed: number;
  credits: number;
  latestAt: Date | null;
}

/** One minute of an account's usage that had any events. */
export interface IUsageMinute {
  /** Start of the UTC minute. */
  at: Date;
  /** Credits the account paid: charged less written off. */
  credits: number;
  apiEvents: number;
  /** Events not made with an API key. */
  nonApiEvents: number;
}

/** An account's usage events that were not made with an API key; `lastAt` is the newest one's time. */
export interface INonApiUsage {
  events: number;
  lastAt: Date;
}

export interface IUsageEventRepository extends IBaseRepository<IUsageEventDocument> {
  /** Append one event. Must never throw into the billing path; callers fire-and-forget. */
  record(event: IAttributedUsageEventInput): Promise<IUsageEventDocument | null>;
  recordPlatform(event: IPlatformUsageEventInput): Promise<IPlatformUsageEvent & IMongoDocument>;
  findPlatformCall(providerCallId: string): Promise<IPlatformUsageEvent | null>;

  /** Margin buckets per model per day since the given date (default 30 days back). */
  marginByModelDay(since?: Date): Promise<IModelDayMargin[]>;

  /** Credits the user spent in [from, to); creditsCharged already includes any write-off. */
  creditsSpentByUser(userId: string, from: Date, to: Date): Promise<number>;

  /**
   * The user's usage in [from, to): event count, `ok` events, the rest (error/timeout/refusal/
   * degenerate), credits charged (write-offs included), and the newest event's time (null when none).
   * Reads at most `limit` of the newest events, so `events === limit` means the counts are a floor.
   */
  activitySummaryByUser(userId: string, from: Date, to: Date, limit: number): Promise<IUserUsageActivity>;

  /** Credits each user has spent in total (write-offs included); users with none are absent. */
  creditsSpentByUsers(userIds: string[]): Promise<Record<string, number>>;

  /** The user's usage in [from, to) per minute, oldest first; minutes without usage are absent. */
  usageTimelineByUser(userId: string, from: Date, to: Date): Promise<IUsageMinute[]>;

  /** Each user's lifetime usage made without an API key; users with none are absent. */
  nonApiUsageByUsers(userIds: string[]): Promise<Record<string, INonApiUsage>>;

  /**
   * Per user, the chat settlement since `since` that settled furthest above its hold: settled credits
   * (creditsCharged, write-offs included) over reservedCredits. Only events that recorded a hold count; users
   * with none are absent.
   */
  largestSettlementOverHold(userIds: string[], since: Date): Promise<Record<string, ISettlementOverHold>>;

  /** Margin buckets per user over the trailing N days (default 30), worst margin first. */
  marginByUser(days?: number): Promise<IUserMargin[]>;

  /**
   * Monthly COGS per provider for invoice reconciliation, newest month first, over the
   * trailing N whole UTC months including the current one (default 12).
   */
  monthlyCogsByProvider(months?: number): Promise<IProviderMonthCogs[]>;

  /**
   * Spend rollup for the admin Spend tab over a bounded window, honoring optional
   * user/model filters, in a single aggregation. Includes p50/p95 latency and
   * status-outcome counts (neither available from the margin rollups). Call once
   * per window (current + prior) to build vs-prior KPI deltas.
   */
  spendSummary(filters?: ISpendSummaryFilters): Promise<ISpendSummary>;

  /**
   * Admin Spend explorer: cost per (bucket, series key) over [from, to), one row per
   * non-empty pair, ascending by bucket. The caller fills empty buckets and folds small series.
   */
  spendTimeline(params: SpendTimelineParams): Promise<SpendTimelineRow[]>;

  /** Admin Spend explorer: total, provider and segment cuts, and the top accounts over [from, to). */
  spendBreakdown(params: SpendBreakdownParams): Promise<SpendBreakdown>;

  /** Admin Spend explorer feature view: per-feature totals, distinct users and daily cost. */
  spendFeatures(params: SpendFeaturesParams): Promise<SpendFeatureAggregate[]>;

  /** Admin Spend explorer feature view: one page of a feature's acting users by cost. */
  spendFeatureUsers(params: SpendFeatureUsersParams): Promise<SpendFeatureUsersPage>;

  /** Distinct acting users over the feature view's scan window, for audience classification. */
  spendActorIds(params: SpendActorScanParams): Promise<string[]>;

  /** Settlement-basis rollup over the trailing N days (default 30): provider-vs-local token delta and written-off credits. */
  settlementBreakdown(days?: number): Promise<ISettlementBreakdown[]>;

  /** Provider cost by funding source per signup-week cohort over the trailing N days (default 30), newest cohort first. */
  costByFundingCohort(days?: number): Promise<IFundingCohortCost[]>;

  /**
   * All spend for one credit holder (org/user/agent) over the trailing N days
   * (default 30), rolled up by day, member, model, and feature in a single
   * aggregation. Powers the per-org usage dashboard.
   */
  ownerUsageSummary(ownerId: string, ownerType: CreditHolderType, days?: number): Promise<IOwnerUsageSummary>;

  /**
   * Cross-owner platform-wide usage over the trailing N days (default 30),
   * rolled up by day, feature, API-key consumer, and model in a single
   * aggregation. `source` and `ownerType` are optional $match filters applied
   * the same way (not separate query paths); omitting them spans all
   * sources / all owner types. Admin-only surface.
   */
  platformUsageSummary(params?: IPlatformUsageParams): Promise<IPlatformUsageSummary>;

  /**
   * One provider's usage over [from, to), summed per (UTC day, feature, model, user, key source,
   * status): request count and `units` (characters, seconds, ...). Powers the vendor-plan views,
   * which convert units to vendor credits (see ../../vendorQuota).
   */
  providerUnitsBreakdown(params: IProviderUnitsParams): Promise<IProviderUnitsRow[]>;

  /**
   * One session's usage rolled up by quest and by model. Defaults to all events
   * for the session; pass `owner` to scope to a single credit holder - a session
   * can carry events billed to more than one owner (billing owner is resolved
   * per-request, not pinned to the session), so a non-admin caller must scope to
   * their org or they would see another owner's spend in the same session.
   * `includeExecuted` splits byModel by the model that ran; admin callers only.
   */
  sessionUsageSummary(
    sessionId: string,
    owner?: { ownerId: string; ownerType: CreditHolderType },
    options?: { includeExecuted?: boolean }
  ): Promise<ISessionUsageSummary>;

  /**
   * True if any usage event for the session was billed to (ownerId, ownerType).
   * Sessions carry no org of their own; the billing owner lives on the usage
   * events, so this is how a non-admin caller proves a session's spend belongs
   * to an org they can access (session-usage detail authorization).
   */
  sessionBelongsToOwner(sessionId: string, ownerId: string, ownerType: CreditHolderType): Promise<boolean>;

  /**
   * One data lake's ledgered spend (ingestion embeds and research-run judge calls, see
   * `dataLakeId` on UsageEvent) rolled up by day, model, and feature, over the trailing N days
   * (default 30). Same $facet shape as `ownerUsageSummary` minus byMember - a lake
   * is just a different $match key over the same event set, but the owner-facing
   * spend view has no use for raw per-uploader userIds. Powers the owner-facing
   * data-lake spend view.
   */
  lakeUsageSummary(dataLakeId: string, days?: number): Promise<ILakeUsageSummary>;

  /** Lifetime USD COGS of research spend attributed to one data lake (feature: 'operations'). */
  lakeResearchLifetimeUsd(dataLakeId: string): Promise<number>;
}
