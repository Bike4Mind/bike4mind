import '../../registerMongoosePlugins';
import mongoose, { Model, Schema, model } from 'mongoose';
import BaseRepository from '@bike4mind/db-core';
import {
  attributedUsageMatch,
  effectiveUsageDate,
  platformUsageExpression,
  usageTimeMatch,
} from './platformUsageReporting';
import {
  COMPLETION_RUN_PURPOSES,
  COMPLETION_RUN_ROLES,
  COMPLETION_SOURCES,
  CreditHolderType,
  IMongoDocument,
  IFundingCohortCost,
  ILakeUsageSummary,
  IModelDayMargin,
  ISettlementOverHold,
  IUserUsageActivity,
  INonApiUsage,
  IUsageMinute,
  UsageEventFeature,
  IOwnerSpendDay,
  IOwnerSpendFeature,
  IOwnerSpendMember,
  IAdminSpendModel,
  IOwnerSpendModel,
  IOwnerUsageSummary,
  IPlatformConsumerUsage,
  IPlatformUsageParams,
  IPlatformUsageSummary,
  IProviderMonthCogs,
  IProviderUnitsParams,
  IProviderUnitsRow,
  ISessionModelUsage,
  ISessionQuestUsage,
  ISessionUsageSummary,
  ISettlementBreakdown,
  ISpendAccountBucket,
  ISpendCostDay,
  ISpendSummary,
  ISpendSummaryFilters,
  IUsageEvent,
  IAttributedUsageEventInput,
  IPlatformUsageEvent,
  IPlatformUsageEventInput,
  PlatformUsageEvent,
  AttributedUsageEvent,
  mergeOpenAiNativeUsageObservations,
  sanitizeImageProviderUsage,
  UsageEvent as UsageEventValidator,
  platformUsagePayload,
  PlatformAccountingConflictError,
  IUsageEventRepository,
  IUsageSpendBucket,
  IUsageSpendWithTokens,
  IUserMargin,
  USAGE_EVENT_FEATURES,
  USAGE_EVENT_OPERATIONS,
  USAGE_EVENT_STATUSES,
  USAGE_KEY_SOURCES,
  USAGE_FUNDING_SOURCES,
  USAGE_PRICE_SOURCES,
  attributeChargeToFundingSources,
  type IUsageFundingBreakdown,
  type SpendBreakdown,
  type SpendBreakdownParams,
  type SpendActorScanParams,
  type SpendFeatureAggregate,
  type SpendFeaturesParams,
  type SpendFeatureUsersPage,
  type SpendFeatureUsersParams,
  type SpendFeatureTotals,
  type SpendTimelineParams,
  type SpendTimelineRow,
} from '@bike4mind/common';
import { EXECUTED_MODEL_GROUP_KEY, spendBreakdownPipeline, spendTimelinePipeline } from './spendExplorerPipelines';
import { spendActorIdsPipeline, spendFeaturesPipeline, spendFeatureUsersPipeline } from './spendFeaturePipelines';
import { loadCreditHolderFundingSnapshot, type LoadCreditHolderFundingSnapshot } from './creditHolderFundingSnapshot';
import { Logger } from '@bike4mind/observability';

export type IUsageEventDocument = IUsageEvent & IMongoDocument;

// The Spend "by account" table shows top spenders, not every holder; the
// activeAccounts count carries the true distinct total. Bounds the payload when
// spend spans many accounts.
const SPEND_ACCOUNT_LIMIT = 50;

// Same payload guard for the "by model" list, which has one row per requested/executed
// model pair; without it a large catalog would ship every one.
const SPEND_MODEL_LIMIT = 100;

// Spend explorer scans can span a year of events; stop a runaway one instead of holding a connection.
const SPEND_EXPLORER_MAX_TIME_MS = 20_000;
/** Served to the admin Detections page. */
const NON_API_USAGE_MAX_TIME_MS = 5_000;
const USAGE_TIMELINE_MAX_TIME_MS = 20_000;

const EXECUTED_MODEL_FIELDS = {
  executedProvider: '$_id.executedProvider',
  executedModel: '$_id.executedModel',
} as const;

const nativeCounterSchema = new Schema(
  { provenance: { type: String, enum: ['reported', 'not_reported', 'invalid'], required: true }, value: Number },
  { _id: false }
);
const nativeRateBindingSchema = new Schema(
  {
    status: { type: String, enum: ['resolved', 'unresolved'], required: true },
    reason: String,
    units: { type: String, enum: ['usd_per_token'] },
    returnedModel: String,
    actualServiceTier: String,
    maxInputTokens: Number,
    rates: {
      type: new Schema(
        { input: Number, output: Number, cachedRead: Number, write30m: Number, write12h: Number },
        { _id: false }
      ),
      required: false,
    },
    priceSourceId: String,
    identityContractId: String,
    capturedAt: String,
    effectiveAt: String,
  },
  { _id: false }
);
const nativeUsageAttemptSchema = new Schema(
  {
    attemptId: { type: String, required: true },
    api: { type: String, enum: ['responses'], required: true },
    endpoint: { type: String, enum: ['native_openai', 'unsupported'], required: true },
    capturedAt: { type: String, required: true },
    terminalStatus: { type: String, enum: ['pending', 'completed', 'incomplete', 'failed', 'error'], required: true },
    contractStatus: { type: String, enum: ['unsupported', 'admitted', 'invalid_context'], required: true },
    contractId: String,
    requestedModel: String,
    returnedModel: String,
    actualServiceTier: String,
    inclusiveInput: { type: nativeCounterSchema, required: true },
    output: { type: nativeCounterSchema, required: true },
    cachedReads: { type: nativeCounterSchema, required: true },
    cacheWrites: { type: nativeCounterSchema, required: true },
    writes30m: { type: nativeCounterSchema, required: true },
    writes12h: { type: nativeCounterSchema, required: true },
    partitionStatus: { type: String, enum: ['unknown', 'complete', 'aggregate_writes_only'], required: true },
    issues: { type: [String], required: true, default: undefined },
    rateBinding: { type: nativeRateBindingSchema, required: true },
  },
  { _id: false }
);
const nativeUsageObservationsSchema = new Schema(
  {
    version: { type: Number, enum: [1], required: true },
    coverage: { type: String, enum: ['app_visible_attempts'], required: true },
    truncated: { type: Boolean, required: true },
    invalidCapture: { type: Boolean, required: true },
    attempts: { type: [nativeUsageAttemptSchema], required: true, default: undefined },
  },
  { _id: false }
);

const imageUsageCounterSchema = new Schema(
  {
    status: { type: String, enum: ['reported', 'not_reported', 'invalid'], required: true },
    value: { type: Number },
  },
  { _id: false }
);
const imageProviderUsageSchema = new Schema(
  {
    version: { type: Number, enum: [1], required: true },
    provider: { type: String, enum: ['openai'], required: true },
    providerSource: { type: String, enum: ['adapter'], required: true },
    endpointProvenance: { type: String, enum: ['native_openai', 'unverified'], required: true },
    api: { type: String, enum: ['images'], required: true },
    method: { type: String, enum: ['generate', 'edit', 'variation', 'unknown'], required: true },
    attemptId: { type: String, required: true },
    requestedModel: { type: String },
    modelSource: { type: String, enum: ['request'], required: true },
    ...Object.fromEntries(
      ['input', 'output', 'total', 'inputText', 'inputImage', 'outputText', 'outputImage'].map(key => [
        key,
        { type: imageUsageCounterSchema, required: true },
      ])
    ),
    issues: { type: [String], required: true, default: undefined },
  },
  { _id: false }
);

/**
 * One row per provider API call: provider-side quantities and
 * frozen USD cost next to the credits actually debited. Dual-written at
 * settlement via UsageEventRepository.record(); never part of the billing path.
 */
const UsageEventSchema = new Schema<IUsageEventDocument>(
  {
    requestId: { type: String, required: true },
    userId: {
      type: String,
      required: function (this: IUsageEventDocument): boolean {
        return this.attribution?.kind !== 'platform_operation';
      },
    },
    ownerId: {
      type: String,
      required: function (this: IUsageEventDocument): boolean {
        return this.attribution?.kind !== 'platform_operation';
      },
    },
    ownerType: {
      type: String,
      required: function (this: IUsageEventDocument): boolean {
        return this.attribution?.kind !== 'platform_operation';
      },
      enum: ['User', 'Organization', 'Agent'] as CreditHolderType[],
    },
    attribution: { type: Schema.Types.Mixed },
    providerCallId: { type: String },
    usageOccurredAt: { type: Date },
    recordedAt: { type: Date },
    timestampSource: { type: String, enum: ['provider', 'dispatch'] },
    dispatchedAt: { type: Date },
    completedAt: { type: Date },
    providerRequestId: { type: String },
    sessionId: { type: String, required: false },
    projectId: { type: String, required: false },
    dataLakeId: { type: String, required: false },
    feature: { type: String, required: true, enum: [...USAGE_EVENT_FEATURES] },
    provider: { type: String, required: true },
    model: { type: String, required: true },
    executedProvider: { type: String, required: false },
    executedModel: { type: String, required: false },

    inputTokens: { type: Number, required: true, default: 0 },
    outputTokens: { type: Number, required: true, default: 0 },
    cachedInputTokens: { type: Number, required: true, default: 0 },
    cacheWriteTokens: { type: Number, required: true, default: 0 },
    providerInputTokens: { type: Number, required: false },
    providerOutputTokens: { type: Number, required: false },
    settledBasis: { type: String, required: false, enum: ['provider', 'local'] },
    units: { type: Number, required: false },

    costUsd: { type: Number, required: true },
    creditsCharged: { type: Number, required: true },
    writtenOffCredits: { type: Number, required: false },
    reservedCredits: { type: Number, required: false },

    status: { type: String, required: true, enum: [...USAGE_EVENT_STATUSES], default: 'ok' },
    latencyMs: { type: Number, required: false },

    // Denormalized origin, copied from the same call's ledger write (see
    // UsageEventTypes). Both optional; rows written before this change (or by a
    // recorder whose ledger write carries no source) leave them unset and fall
    // into the UNCLASSIFIED_SOURCE bucket in aggregation.
    source: { type: String, required: false, enum: [...COMPLETION_SOURCES] },
    apiKeyId: { type: String, required: false },
    keySource: { type: String, enum: [...USAGE_KEY_SOURCES], required: false },

    // Price stamp (see UsageEventTypes). All optional: older rows and non-text features leave
    // them unset. turnUsage defaults to undefined, not [], so a single-turn row stays without it.
    priceSource: { type: String, required: false, enum: [...USAGE_PRICE_SOURCES] },
    priceRowId: { type: String, required: false },
    rates: {
      type: new Schema(
        {
          tierKey: { type: Number, required: true },
          input: { type: Number, required: true },
          output: { type: Number, required: true },
          cacheRead: { type: Number, required: false },
          cacheWrite: { type: Number, required: false },
          imageInput: { type: Number, required: false },
          cacheWrite1h: { type: Number, required: false },
          offPeakMultiplier: { type: Number, required: false },
        },
        { _id: false }
      ),
      required: false,
    },
    turnUsage: {
      type: [
        new Schema(
          {
            inputTokens: { type: Number, required: true },
            outputTokens: { type: Number, required: true },
            cacheReadTokens: { type: Number, required: false },
            cacheWriteTokens: { type: Number, required: false },
            cacheWrite1hTokens: { type: Number, required: false },
            imageInputTokens: { type: Number, required: false },
            tierKey: { type: Number, required: true },
            startedAt: { type: Number, required: false },
            finishedAt: { type: Number, required: false },
          },
          { _id: false }
        ),
      ],
      required: false,
      default: undefined,
    },
    turnUsageTruncated: { type: Boolean, required: false },
    cacheWrite1hTokens: { type: Number, required: false },
    openAiUsageObservations: { type: nativeUsageObservationsSchema, required: false },
    imageProviderUsage: { type: imageProviderUsageSchema, required: false },
    fundingBreakdown: {
      type: new Schema(
        {
          granted: { type: Number, required: true },
          purchased: { type: Number, required: true },
          subscription: { type: Number, required: true },
          unknown: { type: Number, required: true },
        },
        { _id: false }
      ),
      required: false,
    },
    // Mirrors UsageEventRequestMeta: metadata only, never content.
    requestMeta: {
      type: new Schema(
        {
          stopReason: { type: String, required: false },
          maxOutputTokens: { type: Number, required: false },
          creditCapOutputTokens: { type: Number, required: false },
          stoppedForCredits: { type: Boolean, required: false },
          cheapLane: { type: Boolean, required: false },
          reasoningEffort: { type: String, required: false },
          thinkingBudgetTokens: { type: Number, required: false },
          estimatedThinkingTokens: { type: Number, required: false },
          toolCalls: {
            type: [
              new Schema(
                { name: { type: String, required: true }, count: { type: Number, required: true } },
                { _id: false }
              ),
            ],
            required: false,
            default: undefined,
          },
          attachmentCount: { type: Number, required: false },
          attachmentBytes: { type: Number, required: false },
          operation: { type: String, required: false, enum: [...USAGE_EVENT_OPERATIONS] },
          stopCause: { type: String, required: false },
          endedInPhase: { type: String, required: false },
          charsShown: { type: Number, required: false },
        },
        { _id: false }
      ),
      required: false,
    },
    // Mirrors UsageEventRun. No index yet: run totals are read by a later reader.
    run: {
      type: new Schema(
        {
          runId: { type: String, required: true },
          role: { type: String, required: true, enum: [...COMPLETION_RUN_ROLES] },
          purpose: { type: String, required: false, enum: [...COMPLETION_RUN_PURPOSES] },
          taskId: { type: String, required: false, maxlength: 128 },
          attemptId: { type: String, required: false, maxlength: 128 },
          parentSessionId: { type: String, required: false, maxlength: 128 },
          sessionId: { type: String, required: false, maxlength: 128 },
        },
        { _id: false }
      ),
      required: false,
    },
  },
  {
    timestamps: true,
    toJSON: { virtuals: true },
    toObject: { virtuals: true },
  }
);

UsageEventSchema.pre('validate', function () {
  const { _id, __v: _version, ...raw } = this.toObject({ virtuals: false }) as Record<string, unknown>;
  UsageEventValidator.parse({
    ...raw,
    id: _id?.toString(),
    createdAt: raw.createdAt ?? new Date(),
    updatedAt: raw.updatedAt ?? new Date(),
  });
});

UsageEventSchema.index(
  { providerCallId: 1 },
  { unique: true, partialFilterExpression: { 'attribution.kind': 'platform_operation' } }
);
UsageEventSchema.index(
  { usageOccurredAt: -1 },
  { partialFilterExpression: { 'attribution.kind': 'platform_operation' } }
);
UsageEventSchema.index(
  { provider: 1, model: 1, usageOccurredAt: -1 },
  { partialFilterExpression: { 'attribution.kind': 'platform_operation' } }
);
UsageEventSchema.index(
  { source: 1, usageOccurredAt: -1 },
  { partialFilterExpression: { 'attribution.kind': 'platform_operation' } }
);
UsageEventSchema.index({ userId: 1, createdAt: -1 });
UsageEventSchema.index({ provider: 1, model: 1, createdAt: -1 });
UsageEventSchema.index({ createdAt: -1 });
// Supports settlementBreakdown()'s $match on createdAt + settledBasis without an in-memory scan/filter.
UsageEventSchema.index({ createdAt: -1, settledBasis: 1 });
// Supports ownerUsageSummary()'s $match on ownerId + ownerType + createdAt (per-org dashboard).
UsageEventSchema.index({ ownerId: 1, ownerType: 1, createdAt: -1 });
// Supports sessionUsageSummary()'s $match on sessionId (per-session usage detail).
UsageEventSchema.index({ sessionId: 1, createdAt: -1 });
// Supports platformUsageSummary()'s optional source filter over a time window.
UsageEventSchema.index({ source: 1, createdAt: -1 });
// Supports the hourly completion sequence/synchrony sweeps' 24h scan of completion_api rows.
// Built via migration 20260921240075_ensure-usage-event-feature-status-index, not autoIndex.
UsageEventSchema.index({ feature: 1, status: 1, createdAt: -1 });
// Supports platformUsageSummary()'s byConsumer cut ($match apiKeyId present).
UsageEventSchema.index({ apiKeyId: 1, createdAt: -1 });
// Supports lakeUsageSummary()'s $match on dataLakeId (data-lake spend view).
// partialFilterExpression (not sparse): dataLakeId is only ever set on ingestion-embed and
// research-run judge rows (at most one per run), a small slice of this collection, unlike
// sessionId/apiKeyId below which are populated on most rows via their own request paths.
// Same pattern as SreErrorTrackingModel's fixVerdict.value index.
UsageEventSchema.index(
  { dataLakeId: 1, createdAt: -1 },
  { partialFilterExpression: { dataLakeId: { $exists: true } } }
);

export type IUsageEventModel = Model<IUsageEventDocument>;

/** An account's spend from spendProfileByUsers. */
export type IUserSpendProfile = {
  firstSpendAt: Date;
  lastSpendAt: Date;
  totalCredits: number;
  /** Largest first; `model` is null for spend recorded without one. */
  byModel: { model: string | null; credits: number; events: number }[];
};

export type IUserSpendWindow = { key: string; userId: string; since: Date };

/** Credits charged for an account's own usage; `organizationCredits` is the part an organization paid. */
export type IUserSpendInWindow = { credits: number; organizationCredits: number };

export class UsageEventRepository extends BaseRepository<IUsageEventDocument> implements IUsageEventRepository {
  /** `loadFundingSnapshot` is omitted only by tests that do not exercise the funding stamp. */
  constructor(
    model: IUsageEventModel,
    private readonly loadFundingSnapshot?: LoadCreditHolderFundingSnapshot
  ) {
    super(model);
  }

  async record(event: IAttributedUsageEventInput): Promise<IUsageEventDocument | null> {
    if (event.openAiUsageObservations !== undefined) {
      event = {
        ...event,
        openAiUsageObservations: mergeOpenAiNativeUsageObservations(undefined, event.openAiUsageObservations),
      };
    }
    if (event.imageProviderUsage !== undefined) {
      event = { ...event, imageProviderUsage: sanitizeImageProviderUsage(event.imageProviderUsage) };
    }
    AttributedUsageEvent.parse({ ...event, createdAt: new Date(), updatedAt: new Date() });
    const fundingBreakdown = event.fundingBreakdown ?? (await this.resolveFundingBreakdown(event));
    return this.create({ ...event, fundingBreakdown } as IUsageEventDocument);
  }

  async recordPlatform(event: IPlatformUsageEventInput): Promise<IPlatformUsageEvent & IMongoDocument> {
    const now = new Date();
    const parsed = PlatformUsageEvent.parse({ ...event, recordedAt: now, createdAt: now, updatedAt: now });
    let existing = await this.findPlatformCall(parsed.providerCallId);
    if (!existing) {
      try {
        const created = await this.model.create(parsed);
        return { ...parsed, id: created._id.toString() };
      } catch (error) {
        if ((error as { code?: number }).code !== 11000) throw error;
        existing = await this.findPlatformCall(parsed.providerCallId);
        if (!existing) throw error;
      }
    }
    if (platformUsagePayload(existing) !== platformUsagePayload(parsed)) throw new PlatformAccountingConflictError();
    return existing as IPlatformUsageEvent & IMongoDocument;
  }

  async findPlatformCall(providerCallId: string): Promise<IPlatformUsageEvent | null> {
    const raw = await this.model.findOne({ providerCallId, 'attribution.kind': 'platform_operation' }).lean();
    if (!raw) return null;
    const { _id, __v: _version, ...fact } = raw as unknown as Record<string, unknown>;
    return PlatformUsageEvent.parse({ ...fact, id: _id?.toString() });
  }

  /**
   * Attribute the charge to the holder's credit lots as they stand now. Callers record after the
   * debit, so the charge is already in the holder's consumption; a chat turn records before its
   * final reconcile, so its slice can sit up to the unused reservation late, and events recorded
   * in parallel for one holder read the same snapshot and claim the same slice. Both skew toward
   * later-expiring lots only near a lot boundary. A lookup failure leaves the row unstamped
   * rather than losing it.
   */
  private async resolveFundingBreakdown(
    event: IAttributedUsageEventInput
  ): Promise<IUsageFundingBreakdown | undefined> {
    if (!this.loadFundingSnapshot || event.creditsCharged <= 0) {
      return undefined;
    }
    try {
      const { lots, currentCredits } = await this.loadFundingSnapshot(event.ownerId, event.ownerType);
      return attributeChargeToFundingSources(lots, currentCredits, event.creditsCharged);
    } catch (error) {
      Logger.warn('[UsageEvent] Funding breakdown lookup failed; recording without it', {
        ownerId: event.ownerId,
        ownerType: event.ownerType,
        error,
      });
      return undefined;
    }
  }

  /**
   * Tokens a user's provider calls billed to the user themself (ownerType User) settled since
   * `since`, and when the oldest of those calls landed. Input plus output, plus the cache buckets
   * where they are separate: a 'chat' row's inputTokens is the estimate of the whole prompt, so its
   * cache read and write tokens are already in it; every other feature records them disjointly
   * (see `rates` in UsageEventTypes.ts). outputTokens includes the estimated thinking of a cut-off call,
   * so that counts too. Timeout attempts are absorbed provider cost and do not
   * consume the user's quota. Served by the { userId, createdAt } index.
   */
  async userTokensSince(userId: string, since: Date): Promise<{ tokens: number; oldestAt?: Date }> {
    const [row] = await this.model.aggregate<{ tokens: number; oldestAt: Date }>([
      { $match: { userId, ownerType: CreditHolderType.User, createdAt: { $gte: since }, status: { $ne: 'timeout' } } },
      {
        $group: {
          _id: null,
          tokens: {
            $sum: {
              $add: [
                '$inputTokens',
                '$outputTokens',
                {
                  $cond: [{ $eq: ['$feature', 'chat'] }, 0, { $add: ['$cachedInputTokens', '$cacheWriteTokens'] }],
                },
              ],
            },
          },
          oldestAt: { $min: '$createdAt' },
        },
      },
    ]);
    return row ? { tokens: row.tokens, oldestAt: row.oldestAt } : { tokens: 0 };
  }

  async creditsSpentByUser(userId: string, from: Date, to: Date): Promise<number> {
    const [row] = await this.model.aggregate<{ credits: number }>([
      { $match: { userId, createdAt: { $gte: from, $lt: to } } },
      {
        $group: {
          _id: null,
          credits: { $sum: '$creditsCharged' },
        },
      },
    ]);
    return row?.credits ?? 0;
  }

  async activitySummaryByUser(userId: string, from: Date, to: Date, limit: number): Promise<IUserUsageActivity> {
    const [row] = await this.model.aggregate<IUserUsageActivity>([
      { $match: { userId, createdAt: { $gte: from, $lt: to } } },
      { $sort: { createdAt: -1 } },
      { $limit: limit },
      {
        $group: {
          _id: null,
          events: { $sum: 1 },
          completed: { $sum: { $cond: [{ $eq: ['$status', 'ok'] }, 1, 0] } },
          credits: { $sum: '$creditsCharged' },
          latestAt: { $max: '$createdAt' },
        },
      },
      {
        $project: {
          _id: 0,
          events: 1,
          completed: 1,
          failed: { $subtract: ['$events', '$completed'] },
          credits: 1,
          latestAt: 1,
        },
      },
    ]);
    return row ?? { events: 0, completed: 0, failed: 0, credits: 0, latestAt: null };
  }

  async creditsSpentByUsers(userIds: string[]): Promise<Record<string, number>> {
    if (userIds.length === 0) return {};
    // Lifetime spend on purpose; the {userId, createdAt} index serves it for a bounded id list.
    const rows = await this.model.aggregate<{ _id: string; credits: number }>([
      { $match: { userId: { $in: userIds } } },
      {
        $group: {
          _id: '$userId',
          credits: { $sum: '$creditsCharged' },
        },
      },
    ]);
    return Object.fromEntries(rows.map(row => [String(row._id), row.credits]));
  }

  async usageTimelineByUser(userId: string, from: Date, to: Date): Promise<IUsageMinute[]> {
    const nonApi = { $eq: [{ $ifNull: ['$apiKeyId', null] }, null] };
    return this.model
      .aggregate<IUsageMinute>([
        { $match: { userId, createdAt: { $gte: from, $lt: to } } },
        {
          $group: {
            _id: { $dateTrunc: { date: '$createdAt', unit: 'minute' } },
            credits: { $sum: { $subtract: ['$creditsCharged', { $ifNull: ['$writtenOffCredits', 0] }] } },
            apiEvents: { $sum: { $cond: [nonApi, 0, 1] } },
            nonApiEvents: { $sum: { $cond: [nonApi, 1, 0] } },
          },
        },
        { $sort: { _id: 1 } },
        { $project: { _id: 0, at: '$_id', credits: 1, apiEvents: 1, nonApiEvents: 1 } },
      ])
      .option({ maxTimeMS: USAGE_TIMELINE_MAX_TIME_MS });
  }

  async nonApiUsageByUsers(userIds: string[]): Promise<Record<string, INonApiUsage>> {
    if (userIds.length === 0) return {};
    const rows = await this.model
      .aggregate<{ _id: string; events: number; lastAt: Date }>([
        { $match: { userId: { $in: userIds }, apiKeyId: null } },
        { $group: { _id: '$userId', events: { $sum: 1 }, lastAt: { $max: '$createdAt' } } },
      ])
      .option({ maxTimeMS: NON_API_USAGE_MAX_TIME_MS });
    return Object.fromEntries(rows.map(({ _id, events, lastAt }) => [String(_id), { events, lastAt }]));
  }

  /**
   * Per account since `since`: when it first spent credits and its spend by model (largest first,
   * at most `maxModels`). Served by {userId, createdAt}; ids with no spend are absent.
   * Use 'all' when ranking the combined model spend of several accounts.
   */
  async spendProfileByUsers(
    userIds: string[],
    since: Date,
    maxModels: number | 'all' = 5,
    until?: Date
  ): Promise<Record<string, IUserSpendProfile>> {
    if (userIds.length === 0) return {};
    // creditsCharged already includes the written-off portion of the event's cost.
    const createdAt = until ? { $gte: since, $lte: until } : { $gte: since };
    const rows = await this.model
      .aggregate<{
        _id: { userId: string; model: string };
        credits: number;
        events: number;
        firstAt: Date;
        lastAt: Date;
      }>([
        { $match: { userId: { $in: userIds }, createdAt, creditsCharged: { $gt: 0 } } },
        {
          $group: {
            _id: { userId: '$userId', model: { $ifNull: ['$model', ''] } },
            credits: { $sum: '$creditsCharged' },
            events: { $sum: 1 },
            firstAt: { $min: '$createdAt' },
            lastAt: { $max: '$createdAt' },
          },
        },
      ])
      .option({ maxTimeMS: 2000 });
    const profiles = new Map<string, IUserSpendProfile>();
    for (const row of rows) {
      const id = String(row._id.userId);
      const profile = profiles.get(id) ?? {
        firstSpendAt: row.firstAt,
        lastSpendAt: row.lastAt,
        totalCredits: 0,
        byModel: [],
      };
      profiles.set(id, profile);
      if (row.firstAt < profile.firstSpendAt) profile.firstSpendAt = row.firstAt;
      if (row.lastAt > profile.lastSpendAt) profile.lastSpendAt = row.lastAt;
      profile.totalCredits += row.credits;
      profile.byModel.push({ model: row._id.model || null, credits: row.credits, events: row.events });
    }
    for (const profile of profiles.values()) {
      profile.byModel.sort((a, b) => {
        const leftModel = a.model ?? '';
        const rightModel = b.model ?? '';
        const modelOrder = leftModel < rightModel ? -1 : leftModel > rightModel ? 1 : 0;
        return b.credits - a.credits || modelOrder;
      });
      if (maxModels !== 'all') profile.byModel = profile.byModel.slice(0, maxModels);
    }
    return Object.fromEntries(profiles);
  }

  /**
   * Credits charged in [since, until) for each account's own usage, whoever paid, keyed by window key.
   * Usage by other members of a paying organization is not counted. Windows with no charge are absent.
   * Served by {userId, createdAt}.
   */
  async creditsChargedInWindows(
    windows: readonly IUserSpendWindow[],
    until = new Date()
  ): Promise<Record<string, IUserSpendInWindow>> {
    const startsByUser = new Map<string, Map<number, string[]>>();
    for (const { userId, since, key } of windows) {
      if (since >= until) continue;
      const starts = startsByUser.get(userId) ?? new Map<number, string[]>();
      const timestamp = since.getTime();
      const keys = starts.get(timestamp) ?? [];
      keys.push(key);
      starts.set(timestamp, keys);
      startsByUser.set(userId, starts);
    }

    // Scan each account's timeline in disjoint indexed ranges. Running totals in reverse
    // chronological order reconstruct overlapping windows without visiting an event twice.
    const periods = [...startsByUser].flatMap(([userId, starts]) => {
      const orderedStarts = [...starts].sort(([left], [right]) => right - left);
      return orderedStarts.map(([start, keys], index) => ({
        userId,
        since: new Date(start),
        until: index === 0 ? until : new Date(orderedStarts[index - 1][0]),
        keys,
      }));
    });
    if (periods.length === 0) return {};

    const database = this.model.db.db;
    if (!database) throw new Error('Usage event database is not connected');
    const rows = await database
      .aggregate<{ index: number } & IUserSpendInWindow>(
        [
          {
            $documents: {
              $literal: periods.map(({ userId, since, until }, index) => ({ index, userId, since, until })),
            },
          },
          {
            $lookup: {
              from: this.model.collection.name,
              let: { userId: '$userId', since: '$since', until: '$until' },
              pipeline: [
                {
                  $match: {
                    $expr: {
                      $and: [
                        { $eq: ['$userId', '$$userId'] },
                        { $gte: ['$createdAt', '$$since'] },
                        { $lt: ['$createdAt', '$$until'] },
                      ],
                    },
                  },
                },
                {
                  $project: {
                    ownerType: 1,
                    credits: { $subtract: ['$creditsCharged', { $ifNull: ['$writtenOffCredits', 0] }] },
                  },
                },
                {
                  $group: {
                    _id: null,
                    credits: { $sum: '$credits' },
                    organizationCredits: {
                      $sum: { $cond: [{ $eq: ['$ownerType', CreditHolderType.Organization] }, '$credits', 0] },
                    },
                  },
                },
              ],
              as: 'debit',
            },
          },
          {
            $project: {
              index: 1,
              credits: { $ifNull: [{ $first: '$debit.credits' }, 0] },
              organizationCredits: { $ifNull: [{ $first: '$debit.organizationCredits' }, 0] },
            },
          },
        ],
        { maxTimeMS: 2000 }
      )
      .toArray();

    const debitByPeriod = new Map(rows.map(row => [row.index, row]));
    const runningTotals = new Map<string, IUserSpendInWindow>();
    const result = new Map<string, IUserSpendInWindow>();
    periods.forEach(({ userId, keys }, index) => {
      const later = runningTotals.get(userId);
      const debit = debitByPeriod.get(index);
      const total = {
        credits: (later?.credits ?? 0) + (debit?.credits ?? 0),
        organizationCredits: (later?.organizationCredits ?? 0) + (debit?.organizationCredits ?? 0),
      };
      runningTotals.set(userId, total);
      if (total.credits > 0) keys.forEach(key => result.set(key, total));
    });
    return Object.fromEntries(result);
  }

  async largestSettlementOverHold(userIds: string[], since: Date): Promise<Record<string, ISettlementOverHold>> {
    if (userIds.length === 0) return {};
    // The {userId, createdAt} index serves the match for a bounded id list and window.
    const rows = await this.model.aggregate<{ _id: string } & ISettlementOverHold>([
      { $match: { userId: { $in: userIds }, createdAt: { $gte: since }, reservedCredits: { $gt: 0 } } },
      {
        $project: {
          userId: 1,
          reservedCredits: 1,
          settledCredits: '$creditsCharged',
        },
      },
      { $addFields: { ratio: { $divide: ['$settledCredits', '$reservedCredits'] } } },
      { $sort: { ratio: -1 } },
      {
        $group: {
          _id: '$userId',
          reservedCredits: { $first: '$reservedCredits' },
          settledCredits: { $first: '$settledCredits' },
          ratio: { $first: '$ratio' },
        },
      },
    ]);
    return Object.fromEntries(
      rows.map(({ _id, reservedCredits, settledCredits, ratio }) => [
        String(_id),
        { reservedCredits, settledCredits, ratio },
      ])
    );
  }

  async marginByModelDay(since?: Date): Promise<IModelDayMargin[]> {
    const from = since ?? new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    return this.model.aggregate<IModelDayMargin>([
      { $match: usageTimeMatch(from) },
      {
        $group: {
          _id: {
            day: { $dateToString: { format: '%Y-%m-%d', date: effectiveUsageDate, timezone: 'UTC' } },
            provider: '$provider',
            model: '$model',
            ...EXECUTED_MODEL_GROUP_KEY,
          },
          requests: { $sum: 1 },
          cogsUsd: { $sum: '$costUsd' },
          creditsCharged: { $sum: '$creditsCharged' },
        },
      },
      {
        $project: {
          _id: 0,
          day: '$_id.day',
          provider: '$_id.provider',
          model: '$_id.model',
          ...EXECUTED_MODEL_FIELDS,
          requests: 1,
          cogsUsd: 1,
          creditsCharged: 1,
        },
      },
      { $sort: { day: -1, provider: 1, model: 1, executedProvider: 1, executedModel: 1 } },
    ]);
  }

  async marginByUser(days: number = 30): Promise<IUserMargin[]> {
    const from = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    return this.model.aggregate<IUserMargin>([
      { $match: { ...attributedUsageMatch, userId: { $type: 'string' }, createdAt: { $gte: from } } },
      {
        $group: {
          _id: '$userId',
          requests: { $sum: 1 },
          cogsUsd: { $sum: '$costUsd' },
          creditsCharged: { $sum: '$creditsCharged' },
        },
      },
      {
        $project: {
          _id: 0,
          userId: '$_id',
          requests: 1,
          cogsUsd: 1,
          creditsCharged: 1,
        },
      },
      // Worst margin first: lowest credits-to-cost ratio surfaces negative-margin users.
      {
        $addFields: {
          creditsPerUsd: { $cond: [{ $gt: ['$cogsUsd', 0] }, { $divide: ['$creditsCharged', '$cogsUsd'] }, null] },
        },
      },
      { $sort: { creditsPerUsd: 1 } },
      { $project: { creditsPerUsd: 0 } },
    ]);
  }

  async monthlyCogsByProvider(months: number = 12): Promise<IProviderMonthCogs[]> {
    const now = new Date();
    // Align the bound to a UTC month start so the oldest month in the window is whole,
    // matching the timezone: 'UTC' group key below. A rolling now - N*30d bound would
    // return a silently truncated oldest month.
    const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - (months - 1), 1));
    return this.model.aggregate<IProviderMonthCogs>([
      { $match: usageTimeMatch(from) },
      {
        $group: {
          _id: {
            month: { $dateToString: { format: '%Y-%m', date: effectiveUsageDate, timezone: 'UTC' } },
            // Providers invoice the model that ran, which differs from the requested one when substituted.
            provider: { $ifNull: ['$executedProvider', '$provider'] },
          },
          requests: { $sum: 1 },
          cogsUsd: { $sum: '$costUsd' },
          inputTokens: { $sum: { $cond: [platformUsageExpression, '$providerInputTokens', '$inputTokens'] } },
          outputTokens: { $sum: { $cond: [platformUsageExpression, '$providerOutputTokens', '$outputTokens'] } },
          cachedInputTokens: { $sum: '$cachedInputTokens' },
          cacheWriteTokens: { $sum: '$cacheWriteTokens' },
        },
      },
      {
        $project: {
          _id: 0,
          month: '$_id.month',
          provider: '$_id.provider',
          requests: 1,
          cogsUsd: 1,
          inputTokens: 1,
          outputTokens: 1,
          cachedInputTokens: 1,
          cacheWriteTokens: 1,
        },
      },
      { $sort: { month: -1, provider: 1 } },
    ]);
  }

  // Served by the { provider, model, createdAt } index: the provider prefix bounds the scan and the
  // createdAt range is checked on index keys.
  async providerUnitsBreakdown({
    provider,
    from,
    to,
    defaultUnits,
  }: IProviderUnitsParams): Promise<IProviderUnitsRow[]> {
    return this.model.aggregate<IProviderUnitsRow>([
      { $match: { provider, ...usageTimeMatch(from, to) } },
      {
        $group: {
          _id: {
            day: { $dateToString: { format: '%Y-%m-%d', date: effectiveUsageDate, timezone: 'UTC' } },
            feature: '$feature',
            model: '$model',
            userId: '$userId',
            keySource: { $ifNull: ['$keySource', null] },
            status: '$status',
            atDefaultUnits: defaultUnits === undefined ? { $literal: false } : { $eq: ['$units', defaultUnits] },
          },
          requests: { $sum: 1 },
          units: { $sum: { $ifNull: ['$units', 0] } },
        },
      },
      {
        $project: {
          _id: 0,
          day: '$_id.day',
          feature: '$_id.feature',
          model: '$_id.model',
          userId: '$_id.userId',
          keySource: '$_id.keySource',
          status: '$_id.status',
          atDefaultUnits: '$_id.atDefaultUnits',
          requests: 1,
          units: 1,
        },
      },
      { $sort: { day: 1 } },
    ]);
  }

  // Requires MongoDB 7.0+ for the $percentile accumulator (latency facet).
  async spendSummary(filters: ISpendSummaryFilters = {}): Promise<ISpendSummary> {
    const { from, to, userId, model } = filters;

    const match: Record<string, unknown> = usageTimeMatch(from, to);
    if (userId) match.userId = userId;
    if (model) match.$and = [{ $or: [{ model }, { executedModel: model }] }];

    const spendSums = {
      requests: { $sum: 1 },
      cogsUsd: { $sum: '$costUsd' },
      creditsCharged: { $sum: '$creditsCharged' },
    } as const;
    const spendFields = { requests: 1, cogsUsd: 1, creditsCharged: 1 } as const;

    // One $match, fan out with $facet so every cut reconciles against the same
    // event set in a single index scan.
    const [result] = await this.model.aggregate<{
      totals: IUsageSpendBucket[];
      activeAccounts: Array<{ count: number }>;
      latency: Array<{ values: number[] }>;
      status: Array<{ _id: string; count: number }>;
      byModel: IAdminSpendModel[];
      byAccount: ISpendAccountBucket[];
      dailyCost: ISpendCostDay[];
    }>([
      { $match: match },
      {
        $facet: {
          totals: [{ $group: { _id: null, ...spendSums } }, { $project: { _id: 0, ...spendFields } }],
          activeAccounts: [
            { $match: { ...attributedUsageMatch, ownerId: { $type: 'string' } } },
            { $group: { _id: '$ownerId' } },
            { $count: 'count' },
          ],
          latency: [
            { $match: { latencyMs: { $ne: null } } },
            {
              $group: {
                _id: null,
                // $percentile (Mongo 7.0+) keeps this memory-bounded vs pushing every latency into
                // one doc. any: the operator postdates mongoose's typed AccumulatorOperator.
                values: { $percentile: { input: '$latencyMs', p: [0.5, 0.95], method: 'approximate' } } as any,
              },
            },
          ],
          status: [{ $group: { _id: '$status', count: { $sum: 1 } } }],
          // Both spend facets rank by cogsUsd, not creditsCharged like the sibling
          // usage summaries below: this is a cost dashboard, and cost with zero
          // credits is a normal path (embeds with enforcement off, abort
          // settlements, media), so a credit sort would truncate away real top cost
          // drivers. Secondary keys make the cap deterministic across equal-cost ties.
          byModel: [
            { $group: { _id: { provider: '$provider', model: '$model', ...EXECUTED_MODEL_GROUP_KEY }, ...spendSums } },
            {
              $project: {
                _id: 0,
                provider: '$_id.provider',
                model: '$_id.model',
                ...EXECUTED_MODEL_FIELDS,
                ...spendFields,
              },
            },
            { $sort: { cogsUsd: -1, provider: 1, model: 1, executedProvider: 1, executedModel: 1 } },
            { $limit: SPEND_MODEL_LIMIT },
          ],
          // failures and p95 feed the Spend tab's per-account threshold flags.
          byAccount: [
            { $match: { ...attributedUsageMatch, ownerId: { $type: 'string' } } },
            {
              $group: {
                _id: { ownerId: '$ownerId', ownerType: '$ownerType' },
                ...spendSums,
                failures: { $sum: { $cond: [{ $in: ['$status', ['error', 'timeout']] }, 1, 0] } },
                // $percentile skips non-numeric values, so rows without latencyMs drop out on their own.
                // any: the operator postdates mongoose's typed AccumulatorOperator.
                p95: { $percentile: { input: '$latencyMs', p: [0.95], method: 'approximate' } } as any,
              },
            },
            {
              $project: {
                _id: 0,
                ownerId: '$_id.ownerId',
                ownerType: '$_id.ownerType',
                ...spendFields,
                failures: 1,
                p95LatencyMs: { $round: [{ $ifNull: [{ $first: '$p95' }, 0] }, 0] },
              },
            },
            { $sort: { cogsUsd: -1, ownerId: 1 } },
            { $limit: SPEND_ACCOUNT_LIMIT },
          ],
          // Uncapped by design: one row per UTC day in the window feeds the line
          // chart, which needs every point. Bounded by the window length (days),
          // not by event volume, so it stays small even for wide ranges.
          dailyCost: [
            {
              $group: {
                _id: { $dateToString: { format: '%Y-%m-%d', date: effectiveUsageDate, timezone: 'UTC' } },
                cogsUsd: { $sum: '$costUsd' },
              },
            },
            { $project: { _id: 0, day: '$_id', cogsUsd: 1 } },
            { $sort: { day: 1 } },
          ],
        },
      },
    ]);

    const emptyTotals: IUsageSpendBucket = { requests: 0, cogsUsd: 0, creditsCharged: 0 };
    const statusRows = result?.status ?? [];
    const countFor = (s: string) => statusRows.find(r => r._id === s)?.count ?? 0;
    // $percentile emits [p50, p95] in the requested order; empty window => no group => [].
    const latencyValues = result?.latency?.[0]?.values ?? [];

    return {
      totals: result?.totals?.[0] ?? emptyTotals,
      activeAccounts: result?.activeAccounts?.[0]?.count ?? 0,
      latency: { p50: Math.round(latencyValues[0] ?? 0), p95: Math.round(latencyValues[1] ?? 0) },
      status: {
        total: statusRows.reduce((sum, r) => sum + r.count, 0),
        errors: countFor('error'),
        timeouts: countFor('timeout'),
        refusals: countFor('refusal'),
        degenerates: countFor('degenerate'),
      },
      byModel: result?.byModel ?? [],
      byAccount: result?.byAccount ?? [],
      dailyCost: result?.dailyCost ?? [],
    };
  }

  async spendTimeline(params: SpendTimelineParams): Promise<SpendTimelineRow[]> {
    return this.model
      .aggregate<SpendTimelineRow>(spendTimelinePipeline(params))
      .option({ maxTimeMS: SPEND_EXPLORER_MAX_TIME_MS });
  }

  async spendBreakdown(params: SpendBreakdownParams): Promise<SpendBreakdown> {
    const [result] = await this.model
      .aggregate<{
        totals: Array<{ costUsd: number }>;
        byProvider: SpendBreakdown['byProvider'];
        bySegment: SpendBreakdown['bySegment'];
        topActors: SpendBreakdown['topActors'];
      }>(spendBreakdownPipeline(params))
      .option({ maxTimeMS: SPEND_EXPLORER_MAX_TIME_MS });
    return {
      totalCostUsd: result?.totals?.[0]?.costUsd ?? 0,
      byProvider: result?.byProvider ?? [],
      bySegment: result?.bySegment ?? [],
      topActors: result?.topActors ?? [],
    };
  }

  async spendFeatures(params: SpendFeaturesParams): Promise<SpendFeatureAggregate[]> {
    const [result] = await this.model
      .aggregate<{
        totals: Array<SpendFeatureTotals & { feature: string; distinctUsers: number }>;
        daily: Array<{ feature: string; day: string; costUsd: number }>;
      }>(spendFeaturesPipeline(params))
      .allowDiskUse(true)
      .option({ maxTimeMS: SPEND_EXPLORER_MAX_TIME_MS });
    const dailyByFeature = new Map<string, Array<{ day: string; costUsd: number }>>();
    for (const row of result?.daily ?? []) {
      const days = dailyByFeature.get(row.feature) ?? [];
      days.push({ day: row.day, costUsd: row.costUsd });
      dailyByFeature.set(row.feature, days);
    }
    return (result?.totals ?? []).map(row => ({
      ...row,
      daily: (dailyByFeature.get(row.feature) ?? []).sort((a, b) => a.day.localeCompare(b.day)),
    }));
  }

  async spendFeatureUsers(params: SpendFeatureUsersParams): Promise<SpendFeatureUsersPage> {
    const [result] = await this.model
      .aggregate<{
        summary: Array<{ users: number; costUsd: number }>;
        page: SpendFeatureUsersPage['users'];
      }>(spendFeatureUsersPipeline(params))
      .allowDiskUse(true)
      .option({ maxTimeMS: SPEND_EXPLORER_MAX_TIME_MS });
    return {
      users: result?.page ?? [],
      totalUsers: result?.summary?.[0]?.users ?? 0,
      featureCostUsd: result?.summary?.[0]?.costUsd ?? 0,
    };
  }

  async spendActorIds(params: SpendActorScanParams): Promise<string[]> {
    const rows = await this.model
      .aggregate<{ _id: string }>(spendActorIdsPipeline(params))
      .allowDiskUse(true)
      .option({ maxTimeMS: SPEND_EXPLORER_MAX_TIME_MS });
    return rows.map(row => row._id);
  }

  async settlementBreakdown(days: number = 30): Promise<ISettlementBreakdown[]> {
    const from = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    // Both provider counts must be real positive counts to compare against the
    // local estimate. A row settled 'local' can still carry a partial provider
    // report (one axis zero); gating on > 0 keeps those out of the delta.
    // Timeout rows use zero quota sentinels rather than measured local estimates.
    const hasProviderCounts = {
      $and: [
        { $ne: ['$status', 'timeout'] },
        { $gt: [{ $ifNull: ['$providerInputTokens', 0] }, 0] },
        { $gt: [{ $ifNull: ['$providerOutputTokens', 0] }, 0] },
      ],
    };
    // A cut-off call's estimated thinking is in no provider count.
    const measuredOutputTokens = {
      $subtract: ['$outputTokens', { $ifNull: ['$requestMeta.estimatedThinkingTokens', 0] }],
    };
    return this.model.aggregate<ISettlementBreakdown>([
      { $match: { ...attributedUsageMatch, createdAt: { $gte: from }, settledBasis: { $in: ['provider', 'local'] } } },
      {
        $group: {
          _id: '$settledBasis',
          requests: { $sum: 1 },
          creditsCharged: { $sum: '$creditsCharged' },
          writtenOffCredits: { $sum: { $ifNull: ['$writtenOffCredits', 0] } },
          inputTokenDelta: {
            $sum: { $cond: [hasProviderCounts, { $subtract: ['$providerInputTokens', '$inputTokens'] }, 0] },
          },
          outputTokenDelta: {
            $sum: { $cond: [hasProviderCounts, { $subtract: ['$providerOutputTokens', measuredOutputTokens] }, 0] },
          },
          deltaSampleSize: { $sum: { $cond: [hasProviderCounts, 1, 0] } },
        },
      },
      {
        $project: {
          _id: 0,
          settledBasis: '$_id',
          requests: 1,
          creditsCharged: 1,
          writtenOffCredits: 1,
          inputTokenDelta: 1,
          outputTokenDelta: 1,
          deltaSampleSize: 1,
        },
      },
      { $sort: { settledBasis: 1 } },
    ]);
  }

  async costByFundingCohort(days: number = 30): Promise<IFundingCohortCost[]> {
    const from = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    const creditsOf = (source: string) => ({ $ifNull: [`$fundingBreakdown.${source}`, 0] });
    const hasBreakdown = { $gt: ['$fundingTotal', 0] };
    const costShareOf = (source: string) => ({
      $cond: [hasBreakdown, { $multiply: ['$costUsd', { $divide: [creditsOf(source), '$fundingTotal'] }] }, 0],
    });
    // Flat `cost_granted`-style fields between the two $group stages, nested per source in the output.
    const fieldsPerSource = (prefix: string, build: (source: string) => unknown) =>
      Object.fromEntries(USAGE_FUNDING_SOURCES.map(source => [`${prefix}${source}`, build(source)]));

    return this.model.aggregate<IFundingCohortCost>([
      { $match: usageTimeMatch(from) },
      { $addFields: { fundingTotal: { $add: USAGE_FUNDING_SOURCES.map(creditsOf) } } },
      // Per user first, so the users join runs once per spender rather than once per row.
      {
        $group: {
          _id: { userId: { $ifNull: ['$userId', null] }, platform: platformUsageExpression },
          ...fieldsPerSource('cost_', source => ({ $sum: costShareOf(source) })),
          ...fieldsPerSource('credits_', source => ({ $sum: creditsOf(source) })),
          unattributedCostUsd: { $sum: { $cond: [{ $or: [hasBreakdown, platformUsageExpression] }, 0, '$costUsd'] } },
          platformCostUsd: { $sum: { $cond: [platformUsageExpression, '$costUsd', 0] } },
        },
      },
      // userId is a free-form string; $convert (not $toObjectId) so one non-ObjectId value fails its own join only.
      { $addFields: { userObjectId: { $convert: { input: '$_id.userId', to: 'objectId', onError: null } } } },
      {
        $lookup: {
          from: 'users',
          localField: 'userObjectId',
          foreignField: '_id',
          pipeline: [{ $project: { createdAt: 1 } }],
          as: 'user',
        },
      },
      {
        $addFields: {
          cohortWeek: { $dateTrunc: { date: { $first: '$user.createdAt' }, unit: 'week', startOfWeek: 'monday' } },
        },
      },
      {
        $group: {
          _id: '$cohortWeek',
          accounts: { $sum: { $cond: ['$_id.platform', 0, 1] } },
          ...fieldsPerSource('cost_', source => ({ $sum: `$cost_${source}` })),
          ...fieldsPerSource('credits_', source => ({ $sum: `$credits_${source}` })),
          unattributedCostUsd: { $sum: '$unattributedCostUsd' },
          platformCostUsd: { $sum: '$platformCostUsd' },
        },
      },
      { $sort: { _id: -1 } },
      {
        $project: {
          _id: 0,
          cohortWeek: '$_id',
          accounts: 1,
          costUsd: fieldsPerSource('', source => `$cost_${source}`),
          credits: fieldsPerSource('', source => `$credits_${source}`),
          unattributedCostUsd: 1,
          platformCostUsd: 1,
        },
      },
    ]);
  }

  async ownerUsageSummary(
    ownerId: string,
    ownerType: CreditHolderType,
    days: number = 30
  ): Promise<IOwnerUsageSummary> {
    // setDate, like the ledger queries, so both cuts of GET /api/usage share one cutoff.
    const from = new Date();
    from.setDate(from.getDate() - days);

    // Every breakdown shares the same three sums, so $group + $project them once.
    const spendSums = {
      requests: { $sum: 1 },
      cogsUsd: { $sum: '$costUsd' },
      creditsCharged: { $sum: '$creditsCharged' },
    } as const;
    const spendFields = { requests: 1, cogsUsd: 1, creditsCharged: 1 } as const;

    // One $match, then fan out with $facet so all cuts reconcile against the
    // same event set in a single index scan.
    const [result] = await this.model.aggregate<{
      overTime: IOwnerSpendDay[];
      byMember: IOwnerSpendMember[];
      byProject: IOwnerUsageSummary['byProject'];
      byModel: IOwnerSpendModel[];
      byFeature: IOwnerSpendFeature[];
      totals: IUsageSpendBucket[];
    }>([
      { $match: { ownerId, ownerType, createdAt: { $gte: from } } },
      {
        $facet: {
          overTime: [
            {
              $group: {
                _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: 'UTC' } },
                ...spendSums,
              },
            },
            { $project: { _id: 0, day: '$_id', ...spendFields } },
            { $sort: { day: 1 } },
          ],
          byMember: [
            { $group: { _id: '$userId', ...spendSums } },
            { $project: { _id: 0, userId: '$_id', ...spendFields } },
            { $sort: { creditsCharged: -1 } },
          ],
          byProject: [
            { $group: { _id: { $ifNull: ['$projectId', null] }, ...spendSums } },
            { $project: { _id: 0, projectId: '$_id', ...spendFields } },
            { $sort: { creditsCharged: -1, projectId: 1 } },
          ],
          byModel: [
            { $group: { _id: { provider: '$provider', model: '$model' }, ...spendSums } },
            { $project: { _id: 0, provider: '$_id.provider', model: '$_id.model', ...spendFields } },
            { $sort: { creditsCharged: -1 } },
          ],
          byFeature: [
            { $group: { _id: '$feature', ...spendSums } },
            { $project: { _id: 0, feature: '$_id', ...spendFields } },
            { $sort: { creditsCharged: -1 } },
          ],
          totals: [{ $group: { _id: null, ...spendSums } }, { $project: { _id: 0, ...spendFields } }],
        },
      },
    ]);

    const emptyTotals: IUsageSpendBucket = { requests: 0, cogsUsd: 0, creditsCharged: 0 };
    return {
      overTime: result?.overTime ?? [],
      byMember: result?.byMember ?? [],
      byProject: result?.byProject ?? [],
      byModel: result?.byModel ?? [],
      byFeature: result?.byFeature ?? [],
      // $facet yields totals as a 0- or 1-element array; unwrap to a scalar bucket.
      totals: result?.totals?.[0] ?? emptyTotals,
    };
  }

  async platformUsageSummary(params: IPlatformUsageParams = {}): Promise<IPlatformUsageSummary> {
    const { days = 30, source, ownerType } = params;
    const from = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

    // Shared across every day/feature/model cut.
    const spendSums = {
      requests: { $sum: 1 },
      cogsUsd: { $sum: '$costUsd' },
      creditsCharged: { $sum: '$creditsCharged' },
    } as const;
    const spendFields = { requests: 1, cogsUsd: 1, creditsCharged: 1 } as const;

    // source and ownerType are optional filters applied the same way - extra
    // $match predicates, never a separate query path. Omitting either spans all.
    const match: Record<string, unknown> = usageTimeMatch(from);
    if (source) match.source = source;
    if (ownerType) match.ownerType = ownerType;

    const [result] = await this.model.aggregate<{
      overTime: IOwnerSpendDay[];
      byFeature: IOwnerSpendFeature[];
      byConsumer: IPlatformConsumerUsage[];
      byModel: IAdminSpendModel[];
      totals: IUsageSpendBucket[];
    }>([
      { $match: match },
      {
        $facet: {
          overTime: [
            {
              $group: {
                _id: { $dateToString: { format: '%Y-%m-%d', date: effectiveUsageDate, timezone: 'UTC' } },
                ...spendSums,
              },
            },
            { $project: { _id: 0, day: '$_id', ...spendFields } },
            { $sort: { day: 1 } },
          ],
          byFeature: [
            { $group: { _id: '$feature', ...spendSums } },
            { $project: { _id: 0, feature: '$_id', ...spendFields } },
            { $sort: { creditsCharged: -1 } },
          ],
          // Consumers are API-key holders; only key-authed events carry apiKeyId.
          // Tokens ride along so the admin view shows per-consumer input/output.
          byConsumer: [
            { $match: { apiKeyId: { $exists: true, $ne: null } } },
            {
              $group: {
                _id: '$apiKeyId',
                ...spendSums,
                inputTokens: { $sum: '$inputTokens' },
                outputTokens: { $sum: '$outputTokens' },
              },
            },
            { $project: { _id: 0, apiKeyId: '$_id', ...spendFields, inputTokens: 1, outputTokens: 1 } },
            { $sort: { creditsCharged: -1 } },
          ],
          byModel: [
            { $group: { _id: { provider: '$provider', model: '$model', ...EXECUTED_MODEL_GROUP_KEY }, ...spendSums } },
            {
              $project: {
                _id: 0,
                provider: '$_id.provider',
                model: '$_id.model',
                ...EXECUTED_MODEL_FIELDS,
                ...spendFields,
              },
            },
            { $sort: { creditsCharged: -1, provider: 1, model: 1, executedProvider: 1, executedModel: 1 } },
          ],
          totals: [{ $group: { _id: null, ...spendSums } }, { $project: { _id: 0, ...spendFields } }],
        },
      },
    ]);

    const emptyTotals: IUsageSpendBucket = { requests: 0, cogsUsd: 0, creditsCharged: 0 };
    return {
      overTime: result?.overTime ?? [],
      byFeature: result?.byFeature ?? [],
      byConsumer: result?.byConsumer ?? [],
      byModel: result?.byModel ?? [],
      totals: result?.totals?.[0] ?? emptyTotals,
    };
  }

  async sessionUsageSummary(
    sessionId: string,
    owner?: { ownerId: string; ownerType: CreditHolderType },
    options: { includeExecuted?: boolean } = {}
  ): Promise<ISessionUsageSummary> {
    const executedKey = options.includeExecuted ? EXECUTED_MODEL_GROUP_KEY : {};
    const executedFields = options.includeExecuted ? EXECUTED_MODEL_FIELDS : {};
    // Every cut shares the same sums (spend + token quantities), so define once.
    const sums = {
      requests: { $sum: 1 },
      cogsUsd: { $sum: '$costUsd' },
      creditsCharged: { $sum: '$creditsCharged' },
      inputTokens: { $sum: '$inputTokens' },
      outputTokens: { $sum: '$outputTokens' },
      cachedInputTokens: { $sum: '$cachedInputTokens' },
    } as const;
    const fields = {
      requests: 1,
      cogsUsd: 1,
      creditsCharged: 1,
      inputTokens: 1,
      outputTokens: 1,
      cachedInputTokens: 1,
    } as const;

    const [result] = await this.model.aggregate<{
      byQuest: ISessionQuestUsage[];
      byModel: ISessionModelUsage[];
      totals: IUsageSpendWithTokens[];
    }>([
      {
        $match: {
          ...attributedUsageMatch,
          ...(owner ? { sessionId, ownerId: owner.ownerId, ownerType: owner.ownerType } : { sessionId }),
        },
      },
      {
        $facet: {
          byQuest: [
            { $group: { _id: '$requestId', ...sums } },
            { $project: { _id: 0, requestId: '$_id', ...fields } },
            { $sort: { creditsCharged: -1 } },
          ],
          byModel: [
            { $group: { _id: { provider: '$provider', model: '$model', ...executedKey }, ...sums } },
            { $project: { _id: 0, provider: '$_id.provider', model: '$_id.model', ...executedFields, ...fields } },
            { $sort: { creditsCharged: -1 } },
          ],
          totals: [{ $group: { _id: null, ...sums } }, { $project: { _id: 0, ...fields } }],
        },
      },
    ]);

    const emptyTotals: IUsageSpendWithTokens = {
      requests: 0,
      cogsUsd: 0,
      creditsCharged: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
    };
    return {
      byQuest: result?.byQuest ?? [],
      byModel: result?.byModel ?? [],
      totals: result?.totals?.[0] ?? emptyTotals,
    };
  }

  async sessionBelongsToOwner(sessionId: string, ownerId: string, ownerType: CreditHolderType): Promise<boolean> {
    // Existence-only probe; the { sessionId, createdAt } index bounds the scan to
    // the session's events (ownerId/ownerType are then matched in memory).
    const doc = await this.model.exists({ ...attributedUsageMatch, sessionId, ownerId, ownerType });
    return doc !== null;
  }

  async lakeUsageSummary(dataLakeId: string, days: number = 30): Promise<ILakeUsageSummary> {
    const from = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

    const spendSums = {
      requests: { $sum: 1 },
      cogsUsd: { $sum: '$costUsd' },
      creditsCharged: { $sum: '$creditsCharged' },
    } as const;
    const spendFields = { requests: 1, cogsUsd: 1, creditsCharged: 1 } as const;

    // Same $facet shape as ownerUsageSummary minus byMember - a lake is just a different
    // $match key over the same event set (only ingestion embeds and research-run judge calls
    // carry dataLakeId, see recordOperationalUsage's own dataLakeId doc comment), but the
    // owner-facing spend view has no use for raw per-uploader userIds.
    const [result] = await this.model.aggregate<{
      overTime: IOwnerSpendDay[];
      byModel: IOwnerSpendModel[];
      byFeature: IOwnerSpendFeature[];
      totals: IUsageSpendBucket[];
    }>([
      { $match: { ...attributedUsageMatch, dataLakeId, createdAt: { $gte: from } } },
      {
        $facet: {
          overTime: [
            {
              $group: {
                // UTC, deliberately - not the viewer's zone. No caller threads a timezone/offset
                // through this method today, so bucketing by a per-viewer zone would need a new
                // param end to end; the client instead labels this explicitly as UTC so an
                // evening run's day is legible rather than silently wrong.
                _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: 'UTC' } },
                ...spendSums,
              },
            },
            { $project: { _id: 0, day: '$_id', ...spendFields } },
            { $sort: { day: 1 } },
          ],
          byModel: [
            { $group: { _id: { provider: '$provider', model: '$model' }, ...spendSums } },
            { $project: { _id: 0, provider: '$_id.provider', model: '$_id.model', ...spendFields } },
            { $sort: { cogsUsd: -1 } },
          ],
          byFeature: [
            { $group: { _id: '$feature', ...spendSums } },
            { $project: { _id: 0, feature: '$_id', ...spendFields } },
            { $sort: { cogsUsd: -1 } },
          ],
          totals: [{ $group: { _id: null, ...spendSums } }, { $project: { _id: 0, ...spendFields } }],
        },
      },
    ]);

    const emptyTotals: IUsageSpendBucket = { requests: 0, cogsUsd: 0, creditsCharged: 0 };
    return {
      overTime: result?.overTime ?? [],
      byModel: result?.byModel ?? [],
      byFeature: result?.byFeature ?? [],
      totals: result?.totals?.[0] ?? emptyTotals,
    };
  }

  async lakeResearchLifetimeUsd(dataLakeId: string): Promise<number> {
    const [result] = await this.model.aggregate<{ usd: number }>([
      { $match: { ...attributedUsageMatch, dataLakeId, feature: 'operations' } },
      { $group: { _id: null, usd: { $sum: '$costUsd' } } },
      { $project: { _id: 0, usd: 1 } },
    ]);
    return result?.usd ?? 0;
  }

  /**
   * Personal credits spent since UTC midnight. writtenOffCredits is already part of
   * creditsCharged, so adding it would double count. The cap's read-before-request
   * check is non-atomic; concurrent requests may overshoot the allowance.
   * The cheap-lane filter uses the recorded admission. Rows without a marker count as ordinary spend.
   */
  async findDailySpendByUser(
    userId: string,
    since: Date,
    options?: { cheapLane?: 'only' | 'exclude' }
  ): Promise<number> {
    const laneMatch =
      options?.cheapLane === 'only'
        ? { 'requestMeta.cheapLane': true }
        : options?.cheapLane === 'exclude'
          ? { 'requestMeta.cheapLane': { $ne: true } }
          : {};
    // {ownerId, ownerType, createdAt} index covers this; ownerType: 'User' excludes org-billed turns.
    const [result] = await this.model.aggregate<{ total: number }>([
      { $match: { ownerId: userId, ownerType: 'User', createdAt: { $gte: since }, ...laneMatch } },
      {
        $group: {
          _id: null,
          total: { $sum: '$creditsCharged' },
        },
      },
      { $project: { _id: 0, total: 1 } },
    ]);
    return result?.total ?? 0;
  }

  /** findDailySpendByUser narrowed to `features`; the same index and cheap-lane filter apply. */
  async findDailySpendByUserForFeatures(
    userId: string,
    since: Date,
    features: readonly UsageEventFeature[],
    options?: { cheapLane?: 'exclude' }
  ): Promise<number> {
    const [result] = await this.model.aggregate<{ total: number }>([
      {
        $match: {
          ownerId: userId,
          ownerType: 'User',
          createdAt: { $gte: since },
          feature: { $in: [...features] },
          ...(options?.cheapLane === 'exclude' ? { 'requestMeta.cheapLane': { $ne: true } } : {}),
        },
      },
      { $group: { _id: null, total: { $sum: '$creditsCharged' } } },
    ]);
    return result?.total ?? 0;
  }

  /**
   * Provider cost (USD) of the system-sourced calls a user triggered since `since`, charged or not.
   * Keyed on the acting user, not the billing owner, so org-billed system work still counts.
   */
  async systemCostUsdByUserSince(userId: string, since: Date): Promise<number> {
    const [result] = await this.model.aggregate<{ usd: number }>([
      { $match: { userId, source: 'system', createdAt: { $gte: since } } },
      { $group: { _id: null, usd: { $sum: '$costUsd' } } },
    ]);
    return result?.usd ?? 0;
  }
}

export const UsageEvent =
  (mongoose.models['UsageEvent'] as unknown as IUsageEventModel) ??
  model<IUsageEventDocument>('UsageEvent', UsageEventSchema);
export const usageEventRepository = new UsageEventRepository(UsageEvent, loadCreditHolderFundingSnapshot);
