import '../../registerMongoosePlugins';
import { randomBytes } from 'crypto';
import mongoose, { Model, Schema } from 'mongoose';
import {
  IChatHistoryItem,
  IChatHistoryItemRepository,
  IChatHistoryItemDocument,
  PromptMeta,
  IAttachmentDelivery,
  IQuestCallback,
  MessageContentObject,
  QuestCallbackState,
  QuestCallbackStateSchema,
  ChatToolModeSchema,
  type GenerationJobRef,
  type AgentGenerationSlotKind,
  QUEST_GENERATION_JOB_KINDS,
  PENDING_ACTION_OUTCOMES,
  type IPendingActionResolution,
  type SessionQuestCursor,
  turnStopNow,
  TURN_PHASES,
} from '@bike4mind/common';
import { softDeletePlugin } from '../../utils/mongo';
import { applyQuestToolRetention } from '../../utils/turnScopedToolRetention';
import BaseRepository, { convertId } from '@bike4mind/db-core';

export interface IChatHistoryItemModel extends Model<IChatHistoryItemDocument> {}

/**
 * One corrected turn as the correction-chain walk reads it. Structurally the `CorrectedTurn` shape
 * in @bike4mind/services' buildCorrectionContext.ts plus identity - the two must stay assignable,
 * which is what lets the service take this repository as a plain reader and stay DB-free.
 */
export type CorrectionLinkView = {
  id: string;
  sessionId: string;
  correctsQuestId?: string | null;
  prompt?: string;
  reply?: string | null;
  replies?: string[];
  structuredReplies?: Array<{ role?: string; content?: MessageContentObject[] } | null | undefined> | null;
  timestamp?: Date;
};

// Single source of truth for the CorrectionLinkView projection - shared by
// findCorrectionLinksBySessionId and findCorrectionTurnsByIds so the two reads cannot drift apart.
const CORRECTION_LINK_PROJECTION = {
  _id: 1,
  sessionId: 1,
  correctsQuestId: 1,
  prompt: 1,
  reply: 1,
  replies: 1,
  structuredReplies: 1,
  timestamp: 1,
} as const;

// The conversation fields a session's turn listing returns; shared by the page-numbered and keyset reads.
const SESSION_PAGE_FIELDS =
  'sessionId timestamp type status errorCode prompt reply replies fabFileIds images promptMeta creditsUsed attachmentNotices attachmentDelivery turnTiming suggestedChoices pinned';

// PromptMetaSchema must cover every path in PromptMetaZodSchema (@bike4mind/common), minus a
// short deliberate exclusion list. Mongoose runs strict, so an undeclared subpath is dropped in
// silence on both save() and the findOneAndUpdate + $set path production actually uses.
// PromptMetaSchema.parity.test.ts fails CI on any new drift; add the declaration there and here
// in one commit, or add the path to that test's INTENTIONALLY_NOT_PERSISTED with a reason.
//
// Each of these is its own Schema, not an inline object, so the parent can set
// `default: undefined` and keep an unwritten field ABSENT. An inline nested object containing an
// array materializes on every document, and clients test these for presence.
//
// None of them constrain a string field with `enum`. Writers here outrun their declared unions
// (ModelInfo['type'] has a member the promptMeta union does not), and BaseRepository.create runs
// validators, so an enum would turn a field that used to be dropped in silence into a thrown
// quest-creation. Zod remains the contract; this schema's job is to not lose the value.
const subSchema = (definition: Record<string, unknown>) => new Schema(definition, { _id: false });

const MessageTruncationSchema = subSchema({
  wasTruncated: { type: Boolean, required: false },
  originalMessageCount: { type: Number, required: false },
  truncatedMessageCount: { type: Number, required: false },
  truncationMethod: { type: String, required: false },
  removedMessages: {
    type: [{ role: { type: String }, tokens: { type: Number }, priority: { type: Number } }],
    required: false,
    default: undefined,
  },
});

// A dedicated sub-schema (not an inline nested object) so `default: undefined` can suppress Mongoose
// auto-vivification: the `dataLakeTags` array would otherwise default to `[]` and materialize a
// `lakeMemory: { dataLakeTags: [] }` on EVERY quest, which then fails the Zod re-parse on read (the Zod
// `beliefCount` is required). Absent-or-fully-present, matching how the feature writes it.
const LakeMemorySchema = subSchema({
  beliefCount: { type: Number, required: false },
  beliefBudget: { type: Number, required: false },
  dataLakeTags: [{ type: String, required: false }],
});

// Injected retrieval volume (passages + characters + best similarity). Its own subSchema for a
// DIFFERENT reason than LakeMemorySchema below: it has no array child, so nothing auto-vivifies
// here. Declared inline, its `required` children would become unconditional validators, and a
// quest carrying `retrieval` without a volume - the documented absent case - would throw
// ValidationError on `promptMeta.retrieval.injected.chunks`. Absent-or-fully-present, and absence
// is load-bearing: it means the volume is unknown, which `{ chunks: 0 }` explicitly does not.
// `default: undefined` on the path below is inert for a single nested subdocument (nothing
// vivifies it) and kept only for symmetry with the siblings, where it does work.
//
// pre/postRelativeFloorCandidates: optional like topScore, and for the same reason - only forced
// retrieval's ranked pool has a relative floor to trim, so no other surface ever writes them. They
// are written and absent together, so a rollup over one is a rollup over the same turns as the
// other. See the pair's own comment in promptMeta.ts for why they are only ever compared to each
// other and never to `chunks`.
const InjectedVolumeSchema = subSchema({
  chunks: { type: Number, required: true },
  chars: { type: Number, required: true },
  topScore: { type: Number, required: false },
  preRelativeFloorCandidates: { type: Number, required: false },
  postRelativeFloorCandidates: { type: Number, required: false },
  postSpreadFloorCandidates: { type: Number, required: false },
  backgroundScore: { type: Number, required: false },
});

// Written by the offline answerability replay, not by the turn - see the field's comment in
// promptMeta.ts for why the measurement is reconstructed rather than computed live, and for the
// two drifts that follow from that. Date is stored as a real Date; the Zod side accepts its JSON
// form too (JsonSafeDate) because promptMeta round-trips through the client.
const AnswerabilityProbeSchema = subSchema({
  topScore: { type: Number, required: true },
  candidatesAboveFloor: { type: Number, required: true },
  floor: { type: Number, required: true },
  scanTruncated: { type: Boolean, required: true },
  probedAt: { type: Date, required: true },
});

// Count + reason only (#3055) - no lake id/name field belongs here even informally, since the
// caller may not be permitted to know the excluded lake exists. No enum on `reason`, matching the
// file header's rule: Zod (RetrievalSummarySchema, promptMeta.ts) is the validating contract.
const ExcludedLakesSchema = subSchema({
  count: { type: Number, required: true },
  reason: { type: String, required: true },
});

// Same count + reason only shape and rationale as ExcludedLakesSchema above.
const NotServingLakesSchema = subSchema({
  count: { type: Number, required: true },
  reason: { type: String, required: true },
});

// ITurnTiming. No enum on `reason`, per the file header's rule: TURN_RETRY_REASONS is the contract.
const TurnRetrySchema = subSchema({
  reason: { type: String, required: true },
  status: { type: Number, required: false },
  retryAfterMs: { type: Number, required: false },
  requestId: { type: String, required: false },
  delayMs: { type: Number, required: true },
  model: { type: String, required: true },
  at: { type: Date, required: true },
});

const TurnTimingSchema = subSchema({
  queueMs: { type: Number, required: true },
  contextBuildMs: { type: Number, required: false },
  semaphoreWaitMs: { type: Number, required: true },
  totalMs: { type: Number, required: false },
  retries: { type: [TurnRetrySchema], required: true },
  fallbackHops: { type: Number, required: true },
});

const TurnStopSchema = subSchema({
  cause: { type: String, required: true },
  at: { type: Date, required: true },
});

// Mirrors ITurnDiagnostics. Kept in sync by hand; QuestModel.test.ts round-trips every field.
const TurnDiagnosticsSchema = subSchema({
  observedMs: { type: Number, required: true },
  phase: { type: String, required: true },
  phaseMs: {
    type: subSchema(Object.fromEntries(TURN_PHASES.map(phase => [phase, { type: Number, required: false }]))),
    required: true,
  },
  attempts: { type: Number, required: true },
  firstEventMs: { type: Number, required: false },
  lastEventMs: { type: Number, required: false },
  lastSignalMs: { type: Number, required: false },
  quietMs: { type: Number, required: true },
  reportsKeepalive: { type: Boolean, required: true },
  firstThinkingMs: { type: Number, required: false },
  longestSignalGapMs: { type: Number, required: true },
  longestSilenceMs: { type: Number, required: true },
  charsShown: { type: Number, required: true },
  delivery: {
    type: subSchema({
      frames: { type: Number, required: true },
      noConnectionFrames: { type: Number, required: true },
      failedFrames: { type: Number, required: true },
      maxFrameBytes: { type: Number, required: true },
      lastDeliveredMs: { type: Number, required: false },
    }),
    required: false,
  },
});

// Same rationale as LakeMemorySchema above (subSchema + default:undefined to suppress
// auto-vivification of `surfaces`/`dataLakeTags` as empty arrays, which would fail the Zod
// re-parse since `attempted` is required). Top-level on promptMeta, not nested under
// `context` - see the field's own comment in QuestModel.ts and in promptMeta.ts for why a
// one-level spread merge (ToolBuilder.applyQuestStatusChanges) makes nesting unsafe here.
const RetrievalSummarySchema = subSchema({
  attempted: { type: Boolean, required: true },
  // No enum -- see the file header on why this schema's job is to not lose the value, not
  // to validate it. Zod (RetrievalSummarySchema, promptMeta.ts) remains the contract.
  // Optional because it is present iff `attempted`: the seeded not-attempted turn has no outcome.
  outcome: { type: String, required: false },
  mode: { type: String, required: false },
  // Optional, and an explicit `false` is meaningful (the A/B control arm) rather than a blank -
  // see the field's comment on the Zod side.
  knowledgeBaseGuidanceInjected: { type: Boolean, required: false },
  forcedSkipReason: { type: String, required: false },
  surfaces: [{ type: String, required: false }],
  dataLakeTags: [{ type: String, required: false }],
  // The subset of dataLakeTags that actually contributed files - see the Zod field's doc for why
  // absent means "attribution inconclusive", not "no lake contributed".
  dataLakeTagsWithCandidates: [{ type: String, required: false }],
  // default: undefined for the same auto-vivification reason as dataLakeTags above - and here it
  // also preserves the presence contract the offline replay depends on: absence means the turn's
  // scope was never recorded, which a materialized empty array would report as "no lake in scope".
  lakeScope: { type: [String], required: false, default: undefined },
  // default: undefined for the same auto-vivification reason as dataLakeTags above.
  injectedLakePromptIds: { type: [String], required: false, default: undefined },
  injectedLakePromptCount: { type: Number, required: false },
  // default: undefined for the same auto-vivification reason as the paths above - and here it also
  // preserves the field's presence contract, since a materialized empty object would report
  // "unknown volume" as a recorded one.
  injected: { type: InjectedVolumeSchema, required: false, default: undefined },
  // default: undefined for the same auto-vivification reason as `injected` above - and here it
  // also preserves the presence contract that absence means NOT PROBED, never "not answerable".
  answerability: { type: AnswerabilityProbeSchema, required: false, default: undefined },
  // default: undefined for the same auto-vivification reason as injectedLakePromptIds above.
  preauthorizedLakeIdsUsed: { type: [String], required: false, default: undefined },
  // Same shape and the same default:undefined reason as preauthorizedLakeIdsUsed above - its
  // per-arm sibling, which the two overlap by design (see both fields on the Zod side).
  grantedLakeIdsUsed: { type: [String], required: false, default: undefined },
  // Same shape and default:undefined reason as its per-arm siblings above (see the Zod side).
  readerOptInLakeIdsUsed: { type: [String], required: false, default: undefined },
  // default: undefined for the same auto-vivification reason as `injected` above - and here it
  // also preserves the presence contract that absence means NOT RECORDED, never "nothing excluded".
  excludedLakes: { type: ExcludedLakesSchema, required: false, default: undefined },
  // default: undefined for the same presence contract as excludedLakes: absent means NOT MEASURED.
  notServingLakes: { type: NotServingLakesSchema, required: false, default: undefined },
});

// Partial-grounding-coverage detail. subSchema + default:undefined for the same reason as
// RetrievalSummarySchema above: without it Mongoose auto-vivifies `{ reasons: [] }` on every
// quest, which has no `partial` and so fails the Zod re-parse - and the client reads this field's
// mere presence to decide whether to banner the reply, so every reply would carry the banner.
const RetrievalCoverageSchema = subSchema({
  partial: { type: Boolean, required: true },
  reasons: [{ type: String, required: false }],
});

// Required fields and default: undefined for the reason RetrievalCoverageSchema gives: the client
// banners a reply on this field's presence.
const RetrievalFloorRejectionSchema = subSchema({
  floorPct: { type: Number, required: true },
  measuredPct: { type: Number, required: true },
  embeddingModel: { type: String, required: true },
});

// `content` is deliberately absent - see the exclusion note on the context path below.
const SystemPromptSourceSchema = subSchema({
  fileId: { type: String, required: false },
  fileName: { type: String, required: false },
  source: { type: String, required: false },
  priority: { type: Number, required: false },
  enabled: { type: Boolean, required: false },
});

// Per-source system prompt breakdown derived from the tagged assembly (see
// services systemPromptSources). Declared or Mongoose strict mode silently strips
// it on save; the API's includePromptDetails and any DB read depend on it persisting.
// Kept in sync with SystemPromptDetailSchema in @bike4mind/common contextTelemetry.
const SystemPromptDetailSubSchema = subSchema({
  source: { type: String, required: false },
  name: { type: String, required: false },
  tokenCount: { type: Number, required: false },
  wasIncluded: { type: Boolean, required: false },
  exclusionReason: { type: String, required: false },
});

const ArtifactSchema = subSchema({
  // No enum: writers emit internal artifact types and can fall back to a raw MIME string.
  // Kept in sync with PromptMetaArtifactSchema, which is deliberately open for the same reason.
  type: { type: String, required: false },
  content: { type: String, required: false },
  metadata: { type: mongoose.Schema.Types.Mixed, required: false },
  timestamp: { type: Date, required: false },
});

const ToolHealthSchema = subSchema({
  toolName: { type: String, required: false },
  available: { type: Boolean, required: false },
  failureCount: { type: Number, required: false },
  lastError: { type: String, required: false },
  lastChecked: { type: Date, required: false },
  lastExecutionTime: { type: Number, required: false },
  successRate: { type: Number, required: false },
});

const ExecutionTrackingSchema = subSchema({
  steps: {
    type: [
      subSchema({
        name: { type: String, required: false },
        status: { type: String, required: false },
        startTime: { type: Date, required: false },
        endTime: { type: Date, required: false },
        result: { type: String, required: false },
        error: { type: String, required: false },
      }),
    ],
    required: false,
    default: undefined,
  },
  currentStep: { type: String, required: false },
  completedSteps: { type: [String], required: false, default: undefined },
  failedSteps: { type: [String], required: false, default: undefined },
});

// Nothing writes humanReview today. Declared anyway so the shape is pinned and the parity guard
// stays satisfied; do not go looking for the writer.
const HumanReviewSchema = subSchema({
  required: { type: Boolean, required: false },
  approved: { type: Boolean, required: false },
  comments: { type: String, required: false },
  modifications: { type: String, required: false },
  reviewedBy: { type: String, required: false },
  reviewedAt: { type: Date, required: false },
});

// The artifact-elision verdict. Its own sub-Schema (via subSchema, like the rest) so the parent can
// set `default: undefined` and keep "no elision detected" as an ABSENT field - the client reads mere
// presence as the server verdict (`!!promptMeta?.suspectedElision`), and an inline object with an
// array would materialize `{ details: [] }` on every quest and banner every artifact ever rendered.
// No `enum` on `confidence`, matching the block's rule above: BaseRepository.create runs validators,
// so an enum would throw on quest creation rather than drop silently, and this path must never eat a
// completed reply. Zod's `suspectedElision` is the contract that constrains it to 'high' | 'low'.
const SuspectedElisionSchema = subSchema({
  confidence: { type: String, required: false },
  signalCount: { type: Number, required: false },
  details: { type: [String], required: false, default: undefined },
});

// Reply-choices outcome. Sub-Schema with `default: undefined` so a turn that never finalized has no
// field rather than an empty object. No `enum` on status/reason, for the same reason as
// SuspectedElisionSchema: Zod's `replyChoices` is the contract, and a validator must never eat a reply.
const ReplyChoicesOutcomeSchema = subSchema({
  offered: { type: Boolean, required: false },
  status: { type: String, required: false },
  reason: { type: String, required: false },
});

// A tool call the model wrote as text and finalize stripped. Sub-Schema with `default: undefined`
// so a turn without one has no field rather than an empty object.
const NarratedToolCallSchema = subSchema({
  toolNames: { type: [String], required: false, default: undefined },
});

export const PromptMetaSchema: Schema<PromptMeta> = new Schema<PromptMeta>(
  {
    model: {
      name: { type: String, required: false },
      type: { type: String, required: false },
      backend: { type: String, required: false },
      contextWindow: { type: Number, required: false },
      maxTokens: { type: Number, required: false },
      canStream: { type: Boolean, required: false },
      canThink: { type: Boolean, required: false },
      supportsVision: { type: Boolean, required: false },
      supportsTools: { type: Boolean, required: false },
      supportsImageVariation: { type: Boolean, required: false },
      supportsSafetyTolerance: { type: Boolean, required: false },
      trainingCutoff: { type: String, required: false },
      parameters: {
        temperature: { type: Number, required: false },
        topP: { type: Number, required: false },
        maxTokens: { type: Number, required: false },
        presencePenalty: { type: Number, required: false },
        frequencyPenalty: { type: Number, required: false },
        // Mixed rather than Map: the Zod type is Record<string, number>, and a Map would surface
        // to callers as a Map instance.
        logitBias: { type: mongoose.Schema.Types.Mixed, required: false },
        stream: { type: Boolean, required: false },
        // Image and video generation parameters.
        n: { type: Number, required: false },
        quality: { type: String, required: false },
        style: { type: String, required: false },
        size: { type: String, required: false },
        width: { type: Number, required: false },
        height: { type: Number, required: false },
        aspect_ratio: { type: String, required: false },
        safety_tolerance: { type: Number, required: false },
        prompt_upsampling: { type: Boolean, required: false },
        seed: { type: Number, required: false },
        output_format: { type: String, required: false },
        background: { type: String, required: false },
        response_format: { type: String, required: false },
        seconds: { type: Number, required: false },
        model: { type: String, required: false },
      },
    },
    tokenUsage: {
      inputTokens: { type: Number, required: false },
      outputTokens: { type: Number, required: false },
      totalTokens: { type: Number, required: false },
      actualInputTokens: { type: Number, required: false },
      actualOutputTokens: { type: Number, required: false },
      actualTotalTokens: { type: Number, required: false },
      // Billing audit fields. Without these declared, Mongoose strict mode silently
      // strips them from the persisted doc (the Zod PromptMetaTokenUsageSchema allows
      // them, but the runtime write goes through this subschema). cacheReadInputTokens
      // is the capped cache-read count used for the discount; estimatedCost /
      // creditsUsed are the billed amounts (previously computed but not persisted).
      cacheReadInputTokens: { type: Number, required: false },
      // cacheCreationInputTokens is the billed cache-WRITE count (1.25x rate), the most
      // expensive component of a cold turn. Must stay declared alongside the Zod field or
      // strict mode strips it and the write rate becomes unmeasurable again.
      cacheCreationInputTokens: { type: Number, required: false },
      cacheWrite1hInputTokens: { type: Number, required: false },
      promptCacheTtl: { type: String, enum: ['5m', '1h'], required: false },
      estimatedThinkingTokens: { type: Number, required: false },
      estimatedCost: { type: Number, required: false },
      creditsUsed: { type: Number, required: false },
      settledBasis: { type: String, enum: ['provider', 'local'], required: false },
    },
    // Stays a nested path literal rather than a sub-Schema. Both strip identically under strict,
    // so converting buys nothing, and ChatCompletionProcess assigns through
    // `quest.promptMeta!.context!.x = ...`, which depends on the path being auto-created.
    //
    // NOT declared here, and must not be: systemPrompt, userPrompt, conversationContext,
    // extraContextMessages, and systemPromptSources[].content. Those carry prompt and
    // conversation CONTENT, and the quest document is serialized to the client on many read
    // paths, so persisting them leaks a server-owned prompt. See the note at the
    // extraContextMessages write site in ChatCompletionProcess.
    context: {
      attachedFiles: [
        {
          id: { type: String, required: false },
          name: { type: String, required: false },
          type: { type: String, required: false },
          size: { type: Number, required: false },
          mimeType: { type: String, required: false },
          lastModified: { type: Date, required: false },
        },
      ],
      knowledgeBaseEntries: [{ type: String, required: false }],
      messageHistoryLength: { type: Number, required: false },
      requestedHistoryCount: { type: Number, required: false },
      totalMessageCount: { type: Number, required: false },
      mementoCount: { type: Number, required: false },
      mementoIds: [{ type: String, required: false }],
      systemPromptSources: { type: [SystemPromptSourceSchema], required: false, default: undefined },
      systemPromptDetails: { type: [SystemPromptDetailSubSchema], required: false, default: undefined },
      dedupedSystemPrompts: { type: [String], required: false, default: undefined },
      totalSystemPromptCount: { type: Number, required: false },
      duplicateSystemPromptCount: { type: Number, required: false },
      sessionFileIds: { type: [String], required: false, default: undefined },
      messageFileIds: { type: [String], required: false, default: undefined },
      globalSystemFileIds: { type: [String], required: false, default: undefined },
      userSystemFileIds: { type: [String], required: false, default: undefined },
      projectSystemFileIds: { type: [String], required: false, default: undefined },
      // Corpus inline-vs-retrieve decision for the turn (ChatCompletionProcess.resolveCorpusInlinePlan).
      // Must stay in sync with the Zod PromptMeta `context.knowledgeInlining` (parity test enforces it).
      knowledgeInlining: {
        attachedCount: { type: Number, required: false },
        retrievableCount: { type: Number, required: false },
        deferredCount: { type: Number, required: false },
        deferredToRetrieval: { type: Boolean, required: false },
        minInlineTokensPerDoc: { type: Number, required: false },
      },
      // Must stay in sync with the Zod PromptMeta `context.lakeMemory` (parity test enforces it).
      // Sub-schema + default:undefined so it never auto-vivifies to a partial object (see above).
      lakeMemory: { type: LakeMemorySchema, required: false, default: undefined },
      messageTruncation: { type: MessageTruncationSchema, required: false, default: undefined },
      tokensBySource: {
        systemPrompts: { type: Number, required: false },
        conversationHistory: { type: Number, required: false },
        mementos: { type: Number, required: false },
        fabFiles: { type: Number, required: false },
        urlContent: { type: Number, required: false },
        toolSchemas: { type: Number, required: false },
        userPrompt: { type: Number, required: false },
        // Must stay in sync with the Zod PromptMeta `context.tokensBySource.lakeRetrieval` (parity
        // test enforces it). Optional: a turn recorded before this bucket existed has no value, which
        // readers must treat as UNKNOWN rather than as zero.
        lakeRetrieval: { type: Number, required: false },
      },
      // Assembled context-window usage for the completed turn. Like the billing
      // audit fields above, this must be declared or Mongoose strict mode silently
      // strips it on save (it is set in ChatCompletionProcess and read by the
      // client's useSessionContextUsage to surface effective context size).
      contextWindowUsage: {
        contextLimit: { type: Number, required: false },
        maxOutputTokens: { type: Number, required: false },
        safeMaxInputTokens: { type: Number, required: false },
        actualInputTokens: { type: Number, required: false },
        bufferTokens: { type: Number, required: false },
        utilizationPercentage: { type: Number, required: false },
        overflowDetected: { type: Boolean, required: false },
        overflowAmount: { type: Number, required: false },
        verbatimTurnsExcluded: { type: Number, required: false },
      },
    },
    // Must stay in sync with the Zod PromptMeta `retrieval` (parity test enforces it). Top-level,
    // not nested under `context` above - see RetrievalSummarySchema's comment.
    retrieval: { type: RetrievalSummarySchema, required: false, default: undefined },
    // Must stay in sync with the Zod PromptMeta `retrievalCoverage` (parity test enforces it).
    retrievalCoverage: { type: RetrievalCoverageSchema, required: false, default: undefined },
    // Must stay in sync with the Zod PromptMeta `retrievalFloorRejection` (parity test enforces it).
    retrievalFloorRejection: { type: RetrievalFloorRejectionSchema, required: false, default: undefined },
    functionCalls: [
      {
        name: { type: String, required: false },
        parameters: { type: mongoose.Schema.Types.Mixed, required: false },
        returnValue: { type: String, required: false },
        creditsUsed: { type: Number, required: false },
        executionTime: { type: Number, required: false },
        success: { type: Boolean, required: false },
        error: { type: String, required: false },
        // Provider tool-call id, required to pair a replayed tool_use with its tool_result.
        // Dropping it is what kept the replay path in @bike4mind/utils unreachable.
        id: { type: String, required: false },
      },
    ],
    offeredTools: [{ type: String, required: false }],
    toolMode: { type: String, enum: ChatToolModeSchema.options, required: false },
    redirectedFrom: { type: String, required: false },
    performance: {
      totalResponseTime: { type: Number, required: false },
      contextRetrievalTime: { type: Number, required: false },
      modelInferenceTime: { type: Number, required: false },
      // Unset means nothing visible ever streamed - see PromptMetaPerformanceSchema.
      firstTokenTime: { type: Number, required: false },
      firstChunkTime: { type: Number, required: false },
      // Legacy: written here before it moved to the top-level `clientFirstTokenTime`. Kept for old quests.
      clientFirstTokenTime: { type: Number, required: false },
      streamingPerformance: {
        chunkCount: { type: Number, required: false },
        totalStreamTime: { type: Number, required: false },
        totalChars: { type: Number, required: false },
        charsPerSecond: { type: Number, required: false },
      },
      featureExecutionTimes: { type: Map, of: Number, required: false },
      databaseOperationTimes: { type: Map, of: Number, required: false },
      phases: { type: Map, of: Number, required: false },
    },
    session: {
      id: { type: String, required: true },
      userId: { type: String, required: true },
      organizationId: { type: String, required: false },
      projectId: { type: String, required: false },
      agentId: { type: String, required: false },
      agentName: { type: String, required: false },
      inputMode: { type: String, enum: ['voice'], required: false },
    },
    prompt: { type: String, required: false },
    questId: { type: String, required: false },
    promptId: { type: String, required: false },
    replyIds: [{ type: String, required: false }],
    generatedImageReferences: [{ type: String, required: false }],
    promptErrors: [{ type: String, required: false }],
    warnings: [{ type: String, required: false }],
    // ISO 8601 string, not a Date - the Zod field is z.string().
    generatedAt: { type: String, required: false },
    finishReason: { type: String, required: false },
    // Must stay in sync with the Zod PromptMeta `replyChoices` (parity test enforces it).
    replyChoices: { type: ReplyChoicesOutcomeSchema, required: false, default: undefined },
    // Must stay in sync with the Zod PromptMeta `narratedToolCall`.
    narratedToolCall: { type: NarratedToolCallSchema, required: false, default: undefined },
    artifacts: { type: [ArtifactSchema], required: false, default: undefined },
    toolHealth: { type: [ToolHealthSchema], required: false, default: undefined },
    executionTracking: { type: ExecutionTrackingSchema, required: false, default: undefined },
    humanReview: { type: HumanReviewSchema, required: false, default: undefined },
    // Suspected-elision verdict from the artifact scan. MUST be declared or strict mode drops it on
    // save; sub-Schema with `default: undefined` keeps an unwritten verdict ABSENT (see the schema
    // definition above for why presence matters to the client).
    suspectedElision: { type: SuspectedElisionSchema, required: false, default: undefined },
    statusLog: [{ status: { type: String, required: true }, timestamp: { type: Date, required: true } }],
    // Citable sources referenced in AI responses (from web_search, deep_research, RAG, MCP)
    citables: [
      {
        id: { type: String, required: true },
        type: { type: String, enum: ['web_url', 'document', 'dataset', 'mcp'], required: true },
        title: { type: String, required: true },
        url: { type: String, required: false },
        description: { type: String, required: false },
        timestamp: { type: String, required: false },
        author: { type: String, required: false },
        status: { type: String, enum: ['pending', 'processing', 'complete', 'error'], required: false },
        metadata: { type: mongoose.Schema.Types.Mixed, required: false },
      },
    ],
    // Context telemetry for debugging and monitoring (privacy-first, no PII)
    // Uses Mixed type as the structure is validated by Zod schema before assignment
    contextTelemetry: { type: mongoose.Schema.Types.Mixed, required: false },
  },
  { _id: false }
);

export const ChatHistoryItemSchema: Schema<IChatHistoryItemDocument> = new Schema<IChatHistoryItemDocument>(
  {
    sessionId: { type: String, required: true },
    conversationItemId: { type: String, required: false },
    openaiMessageId: { type: String, required: false },
    claudeMessageId: { type: String, required: false },
    timestamp: { type: Date, required: true },
    type: { type: String, required: true },
    // NOT required, despite the TS type being `prompt: string`. An assistant-side voice turn is
    // created by upsertVoiceTranscriptTurn (a bare upsert - no validators) which sets
    // only replies/status/type/timestamp, so prompt-less quests are normal on disk. `required: true`
    // could therefore never protect the write that omits it; it only fired on create(), the copy
    // path, turning someone else's prompt-less turn into a failed fork/snip/clone of a whole
    // notebook. Same reasoning as promptMeta.session (see rebindPromptMetaSession), one field over.
    // Note `prompt ?? ''` is not an alternative: Mongoose's `required` on a String rejects '' too.
    prompt: { type: String, required: false },
    fabFileIds: { type: [String], required: false },
    attachmentsSentBy: { type: String, required: false },
    agentIds: { type: [String], required: false },
    reply: { type: String, required: false },
    replies: { type: [String], required: false },
    // Structured content blocks for assistant replies (tool_use, thinking, etc.)
    // Preserves full message structure for Anthropic API tool pairing
    structuredReplies: {
      type: [
        {
          role: { type: String, required: true },
          content: { type: [Schema.Types.Mixed], required: true },
        },
      ],
      required: false,
    },
    // Tool results corresponding to tool_use blocks in structuredReplies
    // Stored separately for proper message reconstruction with correct ordering
    toolResults: {
      type: [
        {
          tool_use_id: { type: String, required: true },
          content: { type: String, required: true },
          is_error: { type: Boolean, required: false },
        },
      ],
      required: false,
    },
    questMasterReply: { type: String, required: false },
    questMasterPlanId: { type: String, required: false },
    // Set when this Quest was created from an agent_execute terminal path
    // (see `persistRunAsQuest` in agentExecutor.ts). Points to the originating
    // AgentExecution doc so the chat-history disclosure can lazy-load the
    // iteration trace on demand.
    agentExecutionId: { type: String, required: false },
    // Set when this turn corrects an earlier one (correct-and-retry). Points at the PREVIOUS
    // attempt, so the chain walks backwards through every retry. Must stay in sync with
    // `IChatHistoryItem.correctsQuestId` - a field declared only on the type is dropped on write
    // by Mongoose strict mode, with no error.
    correctsQuestId: { type: String, required: false },
    // See `IChatHistoryItem.clientFirstTokenTime` for why this is not under promptMeta.performance.
    clientFirstTokenTime: { type: Number, required: false },
    // Provenance of the routing decision that produced this quest.
    // Drives the `AutoRouteBadge` rendering above auto-routed responses
    // (classifier- or rule-based complexity-routed).
    routingSource: {
      type: String,
      enum: ['mention', 'agent_literal', 'toggle', 'classifier', 'user-default', 'complexity'],
      required: false,
    },
    images: { type: [String], required: false },
    videos: { type: [String], required: false },
    // Legacy: read only (see questGenerationJobs); new jobs go to generationJobs.
    videoJobIds: { type: [String], default: undefined },
    generationJobs: {
      type: [
        {
          _id: false,
          id: { type: String, required: true },
          kind: { type: String, enum: QUEST_GENERATION_JOB_KINDS, required: true },
        },
      ],
      default: undefined,
    },
    // Agent-mode jobs claimed by this run, one per-run cap counter per kind (see claimAgentGenerationSlot).
    agentVideoClipsClaimed: { type: Number, required: false },
    agentMusicTracksClaimed: { type: Number, required: false },
    agentImagesClaimed: { type: Number, required: false },
    agentSpeechClipsClaimed: { type: Number, required: false },
    agentSoundEffectsClaimed: { type: Number, required: false },
    // Data lake saves claimed by this turn (see claimLakeSaveSlot). Declared so strict mode keeps the $inc.
    lakeSaveCount: { type: Number, required: false },
    oob: { type: String, required: false },
    promptMeta: { type: PromptMetaSchema, required: false },
    status: { type: String, required: false },
    // Machine-readable classifier for `type: 'error'` quests (e.g. 'insufficient_credits'),
    // set server-side so the client can render a targeted error state. Declared so Mongoose
    // strict mode persists it (otherwise the error UI would not survive a reload).
    errorCode: { type: String, required: false },
    // Set only for a quest created by a federated exchange key, so per-app outcomes can be counted.
    apiKeyId: { type: String, required: false, select: false },
    oauthClientId: { type: String, required: false, select: false },
    // Completion callback for an API-key generation job (see IQuestCallback). select: false keeps
    // the caller's endpoint and key id out of every quest payload and out of the whole-doc
    // update() writes the generation services make, so a stale in-memory quest can never
    // rewind `state` and re-arm a callback that already went out.
    callback: {
      type: new Schema(
        {
          url: { type: String, required: true },
          apiKeyId: { type: String, required: true },
          eventId: { type: String, required: true },
          state: { type: String, enum: QuestCallbackStateSchema.options, required: true },
          dispatchedAt: { type: Date },
          redispatchCount: { type: Number },
          completedAt: { type: Date },
          lastStatusCode: { type: Number },
          lastError: { type: String },
        },
        { _id: false }
      ),
      required: false,
      select: false,
    },
    creditsUsed: { type: Number, required: false },
    pinned: { type: Boolean, required: false, default: false },
    researchModeResults: [
      {
        configurationId: { type: String, required: true },
        model: { type: String, required: false },
        label: { type: String, required: false },
        parameters: {
          temperature: { type: Number, required: false },
          maxTokens: { type: Number, required: false },
          topP: { type: Number, required: false },
          presencePenalty: { type: Number, required: false },
          frequencyPenalty: { type: Number, required: false },
        },
        success: { type: Boolean, required: true },
        response: { type: String, required: false },
        error: { type: String, required: false },
        completionInfo: {
          inputTokens: { type: Number, required: false },
          outputTokens: { type: Number, required: false },
        },
      },
    ],
    deepResearchState: {
      type: {
        findings: [
          {
            text: { type: String, required: true },
            source: { type: String, required: true },
          },
        ],
        activities: [
          {
            type: {
              type: String,
              enum: ['search', 'extract', 'analyze', 'reasoning', 'synthesis', 'thought'],
              required: true,
            },
            status: { type: String, enum: ['pending', 'complete', 'error'], required: true },
            message: { type: String, required: true },
            timestamp: { type: String, required: true },
            depth: { type: Number, required: true },
          },
        ],
        sources: [
          {
            url: { type: String, required: true },
            title: { type: String, required: true },
            description: { type: String, required: true },
            status: { type: String, enum: ['found', 'analyzing', 'complete', 'error'], required: true },
            timestamp: { type: String, required: true },
            type: { type: String, required: true },
          },
        ],
        depth: { type: Number, required: false },
        completed: { type: Boolean, required: false },
        nextSearchQueries: [{ type: String }],
        completedSteps: { type: Number, required: false },
        totalExpectedSteps: { type: Number, required: false },
        topic: { type: String, required: false },
        startTime: { type: Number, required: false },
        endTime: { type: Number, required: false },
      },
      required: false,
    },
    promptEnhancement: {
      originalPrompt: { type: String, required: false },
      enhancedPrompt: { type: String, required: false },
      promptWasEnhanced: { type: Boolean, required: false },
      intent: { type: String, enum: ['fresh', 'continuation'], required: false },
    },
    // Which model actually answered when the requested one failed over. Must stay in sync with
    // FallbackInfoSchema (@bike4mind/common schemas/llm.ts); strict mode drops any path not
    // declared here, and this is the only durable record of a fallback that ignores telemetry
    // opt-outs. Not `required` inside: losing one field beats throwing on the quest write.
    fallbackInfo: {
      type: {
        sessionId: String,
        primaryModel: String,
        primaryModelName: String,
        fallbackModel: String,
        fallbackModelName: String,
        primaryModelBackend: String,
        fallbackModelBackend: String,
        reason: String,
        timestamp: Number,
      },
      required: false,
      _id: false,
    },
    // Pre-computed embedding for semantic search (generated by Zen Garden Spider)
    embedding: {
      vector: { type: [Number], required: false },
      model: { type: String, required: false },
      generatedAt: { type: Date, required: false },
      contentHash: { type: String, required: false },
    },
    // Pending action for Slack/Web button-based confirmation flow
    // Stores structured data from MCP tool results for direct execution on confirm
    pendingAction: {
      type: {
        tool: { type: String, required: true },
        params: { type: Schema.Types.Mixed, required: true },
        ts: { type: Number, required: true },
        customConnector: {
          type: {
            connectionId: { type: String, required: true },
            slug: { type: String, required: true },
            displayName: { type: String, required: true },
            urlHost: { type: String, required: true },
          },
          required: false,
          _id: false,
        },
      },
      required: false,
    },
    // What became of the last pending action taken off this quest; written by claimPendingAction
    // (packages/server-utils/src/utils/pendingActionExecutor.ts) and read by the brief serializer.
    pendingActionResolution: {
      type: {
        ts: { type: Number, required: true },
        outcome: { type: String, enum: PENDING_ACTION_OUTCOMES, required: true },
        at: { type: Date, required: true },
      },
      required: false,
      _id: false,
    },
    // Slack notification info for async message editing
    // Used by Quest Processor to edit status message with final response
    slackNotification: {
      type: {
        workspaceId: { type: String, required: true },
        channelId: { type: String, required: true },
        threadTs: { type: String, required: true },
        messageTs: { type: String, required: true },
        isPaintCommand: { type: Boolean, required: false },
      },
      required: false,
    },
    // Attachment list for interactive download buttons (Slack and web UI)
    // Stores attachment metadata from MCP list tools for button generation
    attachmentList: {
      type: {
        source: { type: String, enum: ['jira', 'confluence'], required: true },
        issueKey: { type: String, required: false }, // For Jira
        pageId: { type: String, required: false }, // For Confluence
        pageTitle: { type: String, required: false }, // For Confluence (user-friendly display)
        attachments: [
          {
            id: { type: String, required: true },
            filename: { type: String, required: true },
            emoji: { type: String, required: true },
            sizeFormatted: { type: String, required: true },
            mimeType: { type: String, required: false },
            author: { type: String, required: false }, // Who uploaded the attachment
          },
        ],
      },
      required: false,
    },
    // Navigation intents from navigate_view tool - inline action buttons in chat
    navigationIntents: {
      type: [
        {
          viewId: { type: String, required: true },
          label: { type: String, required: true },
          description: { type: String, required: true },
          navigationType: { type: String, enum: ['route', 'tab', 'action'], required: true },
          target: { type: String, required: true },
          reason: { type: String, required: true },
          surface: { type: String, required: false },
        },
      ],
      required: false,
    },
    // Next-step options stripped from the reply's trailing choices block - see replyChoices in
    // common. The 2-4 option count there is enforced only by parseChoiceOptions at write time;
    // Mongoose defaults a missing `options` array to [] rather than rejecting it, so `required`
    // on the array path would not add real validation here.
    suggestedChoices: {
      type: subSchema({
        options: [
          subSchema({
            label: { type: String, required: true },
            description: { type: String, required: true },
          }),
        ],
        selectedIndex: { type: Number, required: false },
      }),
      required: false,
    },
    // Per-file attachment delivery problems, shown under the reply. Must stay in the
    // findPageBySessionId projection below or the banner vanishes on reload.
    attachmentNotices: { type: [String], required: false },
    // The affirmative half of the same report: written even when every attachment succeeded and
    // there are no notices, which is the case nothing else on the quest records. Same projection
    // requirement as attachmentNotices.
    attachmentDelivery: {
      type: {
        requested: { type: Number, required: true },
        delivered: { type: Number, required: true },
        fullyDelivered: { type: Number, required: true },
        dropped: { type: Number, required: true },
        droppedIds: { type: [String], required: true },
      },
      required: false,
      _id: false,
    },
    // Same projection requirement as attachmentNotices.
    turnTiming: { type: TurnTimingSchema, required: false },
    turnStop: { type: TurnStopSchema, required: false },
    turnDiagnostics: { type: TurnDiagnosticsSchema, required: false },
    retryRequestedAt: { type: Date, required: false },
    // Generalized UI side-effects extracted from tool __uiSideEffect sentinels
    uiSideEffects: {
      type: [
        {
          type: { type: String, required: true },
          payload: { type: Schema.Types.Mixed, required: true },
        },
      ],
      required: false,
    },
    // Jupyter notebook execution state
    jupyterNotebook: {
      type: {
        status: {
          type: String,
          enum: ['pending', 'generating', 'executing', 'completed', 'failed'],
          required: true,
        },
        notebookPath: { type: String, required: false },
        fabFileId: { type: String, required: false }, // Stored executed notebook
        kernelName: { type: String, required: false },
        cellCount: { type: Number, required: false },
        executedCells: { type: Number, required: false },
        lastError: { type: String, required: false },
        retryCount: { type: Number, required: false },
        startedAt: { type: Date, required: false },
        completedAt: { type: Date, required: false },
      },
      required: false,
    },
  },
  {
    timestamps: true,
    toJSON: {
      virtuals: true,
      transform: function (_, ret: Record<string, unknown>) {
        delete ret._id;
      },
    },
    toObject: {
      virtuals: true,
    },
  }
);

/**
 * The statuses that mean a quest will never be written to again. Anything else
 * (`pending`, `running`) is still claiming to be live, and is what a settle pass
 * is allowed to take over. Shared by the two halves of that pass so its read and
 * its write cannot drift on what "unfinished" means. Exported so the generation
 * callback handler can check a quest is still settled before delivering against it.
 */
export const TERMINAL_QUEST_STATUSES: readonly NonNullable<IChatHistoryItemDocument['status']>[] = ['done', 'stopped'];

/** Which `dispatched` callbacks count as stuck; one value feeds both the sweep's read and its reclaim. */
export type StaleCallbackDispatchCriteria = {
  /** Claims made before this are past every delivery the queue could still be retrying. */
  dispatchedBefore: Date;
  /** Claims made before this are too old to re-send: the caller has stopped waiting for them. */
  dispatchedAfter: Date;
  /** Reclaims allowed per arm; a callback that has used them all is failed by failExhaustedCallbacks. */
  maxRedispatches: number;
};

function staleCallbackDispatchFilter({
  dispatchedBefore,
  dispatchedAfter,
  maxRedispatches,
}: StaleCallbackDispatchCriteria): mongoose.QueryFilter<IChatHistoryItemDocument> {
  return {
    'callback.state': 'dispatched',
    'callback.dispatchedAt': { $lt: dispatchedBefore, $gte: dispatchedAfter },
    // $not rather than $lt, so a callback never reclaimed (field absent) also matches.
    'callback.redispatchCount': { $not: { $gte: maxRedispatches } },
  };
}

/**
 * The shared keyset filter for paging and history at a specific turn. Exported so the index
 * test uses the same filter as the repository.
 * @internal
 */
export function sessionKeysetFilter(
  sessionId: string,
  cursor?: SessionQuestCursor,
  order: 'asc' | 'desc' = 'asc',
  includeCursor = false
) {
  const filter: Record<string, unknown> = { sessionId, deletedAt: null };
  if (cursor) {
    // The $gte/$lte bound is implied by the $or but lets the planner range-scan sessionId_timestamp_id.
    const [bound, strict] = order === 'asc' ? ['$gte', '$gt'] : ['$lte', '$lt'];
    const idComparison = includeCursor ? bound : strict;
    filter.timestamp = { [bound]: cursor.timestamp };
    filter.$or = [
      { timestamp: { [strict]: cursor.timestamp } },
      { timestamp: cursor.timestamp, _id: { [idComparison]: convertId(cursor.id) } },
    ];
  }
  return filter;
}

const AGENT_GENERATION_SLOT_FIELDS = {
  video: 'agentVideoClipsClaimed',
  music: 'agentMusicTracksClaimed',
  image: 'agentImagesClaimed',
  speech: 'agentSpeechClipsClaimed',
  sound_effect: 'agentSoundEffectsClaimed',
} as const satisfies Record<AgentGenerationSlotKind, keyof IChatHistoryItem>;

class QuestRepository extends BaseRepository<IChatHistoryItemDocument> implements IChatHistoryItemRepository {
  ctx: mongoose.mongo.ClientSession | null;

  constructor(private questModel: IChatHistoryItemModel) {
    super(questModel);
    this.ctx = null;
  }

  /** Partial update of one live quest, matched only inside `sessionId` so it cannot land on another session's quest. */
  async updateInSession(
    sessionId: string,
    data: Partial<IChatHistoryItemDocument> & { id: string }
  ): Promise<IChatHistoryItemDocument | null> {
    const { id, ...updateData } = data;
    if (!mongoose.isObjectIdOrHexString(id)) return null;
    // deletedAt: null is explicit for readability; without it the softDeletePlugin update hook
    // would add the same guard.
    return this._plainUpdate({ _id: convertId(id), sessionId, deletedAt: null }, updateData as Record<string, unknown>);
  }

  // Soft-deleted turns count, or deleting one would change what a later send records.
  async existsFileFromOtherSender(sessionId: string, fileIds: string[], userId: string): Promise<boolean> {
    return !!(await this.model
      .exists({ sessionId, fabFileIds: { $in: fileIds }, attachmentsSentBy: { $ne: userId } })
      .setOptions({ includeDeleted: true }));
  }

  async findBySessionIdAndId(sessionId: string, id: string) {
    // A non-ObjectId id can never address a row - report no such row, not a CastError the
    // calling route cannot attribute. Same contract as `BaseRepository.findById`.
    if (!mongoose.isObjectIdOrHexString(id)) return null;
    const result = await this.model.findOne({ sessionId, _id: id });
    if (!result) return null;
    const doc = result.toJSON();
    return { ...doc } as IChatHistoryItemDocument;
  }

  /**
   * The live corrected turns of one session, oldest first: the quests that point at an earlier
   * attempt through `correctsQuestId`, soft-deleted ones excluded. `limit` caps the export the
   * route serves; omitted, the whole session comes back.
   *
   * The `sessionId_correctsQuestId` index serves the match, not the sort: `correctsQuestId` is a
   * range bound ahead of `timestamp`, so the sort runs in memory over the corrected turns of one
   * session, which is what the index keeps small.
   *
   * Projected to the prose the eval-pair walk quotes (`buildCorrectionPairs` in
   * @bike4mind/services). promptMeta, toolResults and images are left out on purpose: this feeds
   * an export of verbatim prompts and answers, so widen the projection only together with the
   * consumer's redaction decision.
   */
  async findCorrectionLinksBySessionId(sessionId: string, limit?: number): Promise<CorrectionLinkView[]> {
    // limit: 0 means "return nothing" to the caller, but Mongo's .limit(0) means "no limit" -
    // so it must be short-circuited before the query runs rather than passed through.
    if (limit === 0) return [];
    const query = this.model
      .find({ sessionId, correctsQuestId: { $nin: [null, ''] }, deletedAt: null }, CORRECTION_LINK_PROJECTION)
      // Stable oldest-first: the walk emits one pair per hop in the order the corrections happened,
      // and turns can share a millisecond.
      .sort({ timestamp: 1, _id: 1 })
      .lean<Array<Omit<CorrectionLinkView, 'id'> & { _id: mongoose.Types.ObjectId }>>();
    const docs = await ((limit ?? 0) > 0 ? query.limit(limit as number) : query);
    return docs.map(({ _id, ...rest }) => ({ ...rest, id: _id.toString() }));
  }

  /**
   * Batched, session-scoped read of specific corrected turns by id - the chain-root lookup a
   * correction-pairs walk needs for each hop, sharing CORRECTION_LINK_PROJECTION with
   * findCorrectionLinksBySessionId so the two cannot drift apart. Soft-deleted rows are excluded.
   * An empty/undefined `ids` and any id that is not a valid ObjectId are both skipped rather than
   * letting a cast throw on caller-controlled input.
   */
  async findCorrectionTurnsByIds(sessionId: string, ids: string[]): Promise<CorrectionLinkView[]> {
    const objectIds = (ids ?? [])
      .filter(id => mongoose.isObjectIdOrHexString(id))
      .map(id => new mongoose.Types.ObjectId(id));
    if (objectIds.length === 0) return [];

    const docs = await this.model
      .find({ sessionId, _id: { $in: objectIds }, deletedAt: null }, CORRECTION_LINK_PROJECTION)
      .lean<Array<Omit<CorrectionLinkView, 'id'> & { _id: mongoose.Types.ObjectId }>>();
    return docs.map(({ _id, ...rest }) => ({ ...rest, id: _id.toString() }));
  }

  async findAllBySessionId(sessionId: string) {
    const query = this.model.find({ sessionId }).sort({ timestamp: -1 });
    // Only attach an explicit session when one is set; .session(null) overrides
    // transactionAsyncLocalStorage propagation. `ctx` defaults to `null`, so an
    // unconditional `.session(this.ctx)` would silently defeat ALS for every caller.
    if (this.ctx) {
      query.session(this.ctx);
    }
    const result = await query;
    return result.map(d => {
      const doc = d.toJSON();
      return { ...doc } as IChatHistoryItemDocument;
    });
  }

  /**
   * One page of a session's turns, oldest-first by default - the read shape a
   * support view needs (a long notebook must not be loaded whole). Projects only
   * the conversation fields, so bulk payloads like `structuredReplies` and
   * `deepResearchState` stay out of the response. `hasMore` comes from fetching
   * one extra row, matching the pagination contract used by the chat endpoints.
   *
   * Sorts on `_id` as a tiebreaker: `timestamp` is required but NOT unique, and
   * with `.skip()` an ambiguous order lets turns sharing a millisecond repeat
   * across a page boundary or be skipped entirely - which would also make the
   * audited page/returned counts an inaccurate record of what was read.
   */
  async findPageBySessionId(
    sessionId: string,
    options: { limit: number; page: number; sort?: 'asc' | 'desc' }
  ): Promise<{ data: IChatHistoryItemDocument[]; hasMore: boolean }> {
    const { limit, page, sort = 'asc' } = options;
    const result = await this.model
      .find({ sessionId, deletedAt: null })
      .select(SESSION_PAGE_FIELDS)
      .sort({ timestamp: sort, _id: sort })
      .skip(limit * (page - 1))
      .limit(limit + 1);

    const hasMore = result.length > limit;
    const rows = hasMore ? result.slice(0, limit) : result;
    return {
      data: rows.map(d => ({ ...d.toJSON() }) as IChatHistoryItemDocument),
      hasMore,
    };
  }

  /**
   * Keyset twin of findPageBySessionId, by (timestamp, _id), oldest first unless `order` is 'desc':
   * pass the last row of the previous page as `after` to continue strictly past it in that order.
   * Same filter and projection (plus the fields the public listing needs), so the two cannot
   * disagree on which turns a session holds.
   */
  async findPageAfterBySessionId(
    sessionId: string,
    options: { limit: number; after?: SessionQuestCursor; order?: 'asc' | 'desc' }
  ): Promise<IChatHistoryItemDocument[]> {
    const { limit, after, order = 'asc' } = options;
    const direction = order === 'asc' ? 1 : -1;
    const rows = await this.model
      .find(sessionKeysetFilter(sessionId, after, order))
      .select(`${SESSION_PAGE_FIELDS} createdAt pendingAction`)
      .sort({ timestamp: direction, _id: direction })
      .limit(limit);
    return rows.map(d => ({ ...d.toJSON() }) as IChatHistoryItemDocument);
  }

  async findAllBySessionIdAndLessThanOrEqualToTimestamp(sessionId: string, timestamp: Date) {
    const query = this.model.find({ sessionId, timestamp: { $lte: timestamp } }).sort({ timestamp: -1 });
    // See `findAllBySessionId` above.
    if (this.ctx) {
      query.session(this.ctx);
    }
    const result = await query;
    return result.map(d => {
      const doc = d.toJSON();
      return { ...doc } as IChatHistoryItemDocument;
    });
  }

  async findAllBySessionIdAndGreaterThanOrEqualToTimestamp(sessionId: string, timestamp: Date) {
    const query = this.model.find({ sessionId, timestamp: { $gte: timestamp } }).sort({ timestamp: -1 });
    // See `findAllBySessionId` above.
    if (this.ctx) {
      query.session(this.ctx);
    }
    const result = await query;
    return result.map(d => {
      const doc = d.toJSON();
      return { ...doc } as IChatHistoryItemDocument;
    });
  }

  async getMostRecentChatHistory(sessionId: string, limit: number, through?: SessionQuestCursor) {
    const result = await this.model
      .find(sessionKeysetFilter(sessionId, through, 'desc', true))
      // Include structuredReplies, toolResults, promptMeta for tool pairing reconstruction
      // Include jupyterNotebook for notebook execution state display
      // Include fabFileIds so image generation can use an image the user attached to an
      // earlier turn as an input image (see ImageGenerationService.selectInputImage).
      // Include suggestedChoices so history can re-attach a turn's stored choices (see
      // withStoredChoices in @bike4mind/utils).
      // Include pinned: IChatHistoryItemDocument types it, so omitting it hands every caller undefined.
      // Include status so history can skip a prompt stopped before any reply (see isStoppedBeforeReply
      // in @bike4mind/utils).
      // Include generationJobs so the recent-images note can see job-made images (recentImageJobs in
      // @bike4mind/utils).
      // Include updatedAt so history can tell a turn still in flight from a dead one (isTurnInFlight in
      // @bike4mind/utils).
      .select(
        'sessionId timestamp type prompt reply replies structuredReplies toolResults promptMeta images fabFileIds researchModeResults jupyterNotebook oob suggestedChoices pinned status generationJobs updatedAt _id'
      )
      .sort(through ? { timestamp: -1, _id: -1 } : { timestamp: -1 })
      .limit(limit)
      .lean();

    // Because we're using .lean(), we need to convert the _id to a string. Virtuals like id are not included when using .lean().
    // Filter out documents with null _id to prevent toString() errors
    return result
      .filter(doc => doc._id != null)
      .map(doc => ({ ...doc, id: doc._id.toString() }) as IChatHistoryItemDocument);
  }

  async countBySessionId(sessionId: string, before?: SessionQuestCursor) {
    return this.model.countDocuments(sessionKeysetFilter(sessionId, before, 'desc'));
  }

  async findByIdWithStatus(id: string) {
    const result = await this.model.findById(id).select('_id status turnStop retryRequestedAt');
    if (!result) return null;
    return { ...result.toObject(), id: result._id.toString() } as Pick<
      IChatHistoryItemDocument,
      'id' | 'status' | 'turnStop' | 'retryRequestedAt'
    >;
  }

  /**
   * Upsert the quest row for one voice-transcript turn.
   *
   * Keyed on (sessionId, conversationItemId, OWNER) - not on the first two alone. The
   * conversationItemId is minted by the voice client, so on a session shared with write access a
   * second user could otherwise reuse another user's item id and overwrite their turn in place.
   * With the owner in the key a reused id creates that caller's own row instead of taking one
   * over.
   *
   * `promptMeta.session.id` is written on insert because Mongo seeds an upserted document only
   * from the equality filter, which supplies the owner but not the session id its sub-schema
   * also requires. Rows written before this owner binding existed carry no promptMeta at all and
   * so will no longer be matched - a voice session live across the deploy inserts a fresh row
   * rather than updating its earlier one.
   */
  async upsertVoiceTranscriptTurn(
    sessionId: string,
    conversationItemId: string,
    ownerUserId: string,
    data: Partial<IChatHistoryItemDocument>
  ) {
    return this.model.findOneAndUpdate(
      { sessionId, conversationItemId, 'promptMeta.session.userId': ownerUserId },
      { $set: data, $setOnInsert: { 'promptMeta.session.id': sessionId } },
      { upsert: true, returnDocument: 'after' }
    );
  }

  /**
   * One row per exchange of a browser-to-provider realtime call, keyed like upsertVoiceTranscriptTurn.
   * A reply-less turn is written 'stopped', never 'running', which the quest timeout sweep would fail.
   * The sessionId_realtimeVoiceTurn index keeps the key unique; of two first writes, the one that
   * loses the insert updates the winner's row.
   */
  async upsertRealtimeVoiceTurn(
    sessionId: string,
    turnId: string,
    ownerUserId: string,
    turn: { prompt: string; reply: string }
  ) {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.model.findOneAndUpdate(
          { sessionId, conversationItemId: turnId, 'promptMeta.session.userId': ownerUserId },
          {
            $set: {
              type: 'message',
              prompt: turn.prompt,
              replies: turn.reply ? [turn.reply] : [],
              status: turn.reply ? 'done' : 'stopped',
              'promptMeta.session.inputMode': 'voice',
            },
            $setOnInsert: { timestamp: new Date(), 'promptMeta.session.id': sessionId },
          },
          { upsert: true, returnDocument: 'after', runValidators: true }
        );
      } catch (err) {
        if (attempt > 1 || (err as { code?: number }).code !== 11000) throw err;
      }
    }
  }

  // Flag a quest as stopped so an in-flight ChatCompletionProcess cancellation
  // watcher aborts the underlying LLM request. Used when a voice turn's client
  // (ElevenLabs) disconnects mid-stream so we don't keep burning tokens.
  async markStopped(id: string) {
    await this.model.findOneAndUpdate({ _id: id }, { status: 'stopped', turnStop: turnStopNow('voice_cancel') });
  }

  /**
   * Quests still showing as in-flight for the given agent executions.
   * Shape is `UnfinishedQuestView`, declared below the class.
   *
   * Used by the abandoned sweep to find bubbles stranded by an execution it just
   * terminated: the execution reaches a terminal status but nothing else writes
   * the quest, so without this the UI spins forever on a run the backend knows
   * is dead. Returns only the content fields the terminal-patch decision reads
   * (`terminalRecoveryFor`), not whole quest documents - a sweep can match many
   * rows and the checkpoint/context fields are large. `agentExecutionId` is
   * included so a caller whose write to a specific quest fails can attribute
   * that failure back to the execution that owns it.
   *
   * `done` and `stopped` are the terminal statuses; anything else (`pending`,
   * `running`) is still claiming to be live. Terminal quests are excluded rather
   * than re-patched so a natural completion racing the sweep always wins.
   */
  async findUnfinishedByAgentExecutionIds(agentExecutionIds: string[]): Promise<UnfinishedQuestView[]> {
    if (agentExecutionIds.length === 0) return [];
    // MUST STAY IN SYNC with `QuestContentView` in
    // packages/server-utils/src/chatCompletion/questTimeoutRecovery.ts: a
    // content field the decision reads but this does not project reads as
    // absent, and a run that produced that content gets stamped as a failure.
    const docs = await this.model
      .find(
        { agentExecutionId: { $in: agentExecutionIds }, status: { $nin: TERMINAL_QUEST_STATUSES } },
        {
          _id: 1,
          agentExecutionId: 1,
          reply: 1,
          replies: 1,
          images: 1,
          videos: 1,
          videoJobIds: 1,
          generationJobs: 1,
          structuredReplies: 1,
          toolResults: 1,
        }
      )
      .lean<Array<Omit<UnfinishedQuestView, 'id'> & { _id: mongoose.Types.ObjectId }>>();
    return docs.map(({ _id, ...content }) => ({ ...content, id: _id.toString() }));
  }

  /**
   * `update`, but only while the stored quest is still unfinished; null when it already reached a
   * terminal status. The streaming pipeline saves its in-memory 'running' copy mid-turn, and an
   * `_id`-only write would put 'running' back over a user Stop before the cancellation watcher saw it.
   */
  async updateIfUnfinished(data: Partial<IChatHistoryItemDocument> & { id: string }) {
    const { id, ...updateData } = data;
    if (!id) throw new Error('id is required');
    return this._plainUpdate(
      { _id: convertId(id), status: { $nin: TERMINAL_QUEST_STATUSES } },
      updateData as Record<string, unknown>
    );
  }

  /**
   * Write a terminal patch to a quest only while it is still unfinished, and
   * report whether a document actually matched.
   *
   * The status predicate is the atomic half of the settle pass. Candidates are
   * read in one query and written one at a time, so a natural completion can
   * land in the gap; an `_id`-only write (`BaseRepository.update`) would then
   * overwrite a real answer with the abandoned-run error. Callers count only
   * the writes that matched, so a quest that finished in that window is
   * reported as not settled rather than as settled.
   *
   * `finishReason` lands on `promptMeta.finishReason` through an update
   * pipeline, not a dotted `$set`: a quest whose `promptMeta` is null would make
   * the dotted path fail on every attempt, so that quest could never settle,
   * while `$mergeObjects` treats a null or missing operand as empty. Values go
   * through `$literal` because a pipeline reads a string starting with `$` as a
   * field path, and a reply can start with one.
   */
  async settleIfUnfinished(
    id: string,
    patch: Partial<
      Pick<IChatHistoryItem, 'status' | 'type' | 'reply' | 'replies' | 'fallbackInfo' | 'errorCode' | 'turnStop'>
    > & {
      finishReason?: string;
    }
  ): Promise<boolean> {
    const filter = { _id: id, status: { $nin: TERMINAL_QUEST_STATUSES } };
    const { finishReason, ...fields } = patch;
    const result = finishReason
      ? await this.model.updateOne(
          filter,
          [
            {
              $set: {
                ...Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, { $literal: value }])),
                promptMeta: { $mergeObjects: ['$promptMeta', { finishReason: { $literal: finishReason } }] },
              },
            },
          ],
          { updatePipeline: true }
        )
      : await this.model.updateOne(filter, { $set: fields });
    return result.matchedCount > 0;
  }

  /**
   * Set only the top-level `clientFirstTokenTime`, which the client posts while the quest is still
   * streaming. A single-field `$set` leaves the pipeline's concurrent writes alone, and the
   * pipeline's whole-`promptMeta` saves cannot erase a field outside `promptMeta`. Returns whether a
   * quest matched.
   */
  async setClientFirstTokenTime(id: string, clientFirstTokenTime: number): Promise<boolean> {
    const result = await this.model.updateOne({ _id: id }, { $set: { clientFirstTokenTime } });
    return result.matchedCount > 0;
  }

  /**
   * Record one agent run's attachment outcome on the quest it is linked to.
   *
   * The agent path builds the same notices the chat path does but had nowhere to put them, so an
   * agent run's attachment failures left no durable record at all. Keyed on `agentExecutionId`
   * because the executor knows its execution, not its quest; a run with no linked quest matches
   * nothing and is a no-op, which is the correct outcome rather than an error.
   *
   * `notices` is only written when non-empty so a clean run cannot blank a value another writer
   * set; `delivery` is written unconditionally, since the all-succeeded case is the one it exists
   * to record.
   */
  async recordAttachmentOutcomeByAgentExecutionId(
    agentExecutionId: string,
    outcome: { notices: string[]; delivery: IAttachmentDelivery }
  ) {
    await this.model.updateOne(
      { agentExecutionId },
      {
        $set: {
          ...(outcome.notices.length > 0 ? { attachmentNotices: outcome.notices } : {}),
          attachmentDelivery: outcome.delivery,
        },
      }
    );
  }

  /**
   * Append generated-file names to a Quest's `images` array, keyed by the agent execution
   * that produced them. Uses `$addToSet` so concurrent writers - the parent run and any
   * subagents, each in its own Lambda - accumulate into the same array instead of clobbering
   * each other. No-op if no Quest matches (best-effort; the files also persist as FabFiles).
   */
  async addImagesByAgentExecutionId(agentExecutionId: string, images: string[]) {
    if (!images.length) return;
    await this.model.updateOne({ agentExecutionId }, { $addToSet: { images: { $each: images } } });
  }

  /**
   * Approvals still waiting on the user in the given sessions: a `pendingAction` raised after
   * `raisedAfterTs` (ms epoch; older ones have lapsed). Served by the partial `sessionId_pendingActionTs` index.
   */
  async findPendingActionsBySessionIds(sessionIds: string[], raisedAfterTs: number, limit: number) {
    if (sessionIds.length === 0) return [];
    const quests = await this.model
      .find({ sessionId: { $in: sessionIds }, 'pendingAction.ts': { $gt: raisedAfterTs } })
      .select('_id sessionId pendingAction.tool pendingAction.ts pendingAction.params')
      .sort({ 'pendingAction.ts': -1 })
      .limit(limit)
      .lean<
        Array<{
          _id: { toString(): string };
          sessionId: string;
          pendingAction: { tool: string; ts: number; params: Record<string, unknown> };
        }>
      >();
    return quests.map(quest => ({
      questId: quest._id.toString(),
      sessionId: quest.sessionId,
      tool: quest.pendingAction.tool,
      ts: quest.pendingAction.ts,
      params: quest.pendingAction.params,
    }));
  }

  /**
   * Questions an agent left open in the given sessions: the latest turn of each session when it ends on
   * suggested choices the user has not picked, carries no pending action, and was asked at or after
   * `since`. Newest first.
   */
  async findOpenQuestionsBySessionIds(sessionIds: string[], since: Date, limit: number) {
    if (sessionIds.length === 0) return [];
    const latest = await Promise.all(
      sessionIds.map(sessionId =>
        this.model
          .findOne({ sessionId, deletedAt: null })
          .sort({ timestamp: -1 })
          .select('_id sessionId timestamp reply suggestedChoices pendingAction.ts')
          .lean<{
            _id: { toString(): string };
            sessionId: string;
            timestamp: Date;
            reply?: string;
            suggestedChoices?: { options: Array<{ label: string }>; selectedIndex?: number | null };
            pendingAction?: { ts: number };
          }>()
      )
    );
    return latest
      .filter((quest): quest is NonNullable<typeof quest> => quest !== null)
      .filter(
        quest =>
          (quest.suggestedChoices?.options?.length ?? 0) > 0 &&
          quest.suggestedChoices?.selectedIndex == null &&
          quest.pendingAction == null &&
          quest.timestamp >= since
      )
      .sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime())
      .slice(0, limit)
      .map(quest => ({
        questId: quest._id.toString(),
        sessionId: quest.sessionId,
        reply: quest.reply ?? '',
        options: (quest.suggestedChoices?.options ?? []).map(option => option.label),
      }));
  }

  /**
   * What has become of each cited question: whether its choice was picked and whether it is still the
   * latest turn of its session. A quest that no longer exists is absent from the result.
   */
  async findQuestionStates(questIds: string[]) {
    const ids = questIds.filter(id => mongoose.Types.ObjectId.isValid(id));
    if (ids.length === 0) return [];
    const quests = await this.model
      .find({ _id: { $in: ids } })
      .select('_id sessionId suggestedChoices.selectedIndex')
      .lean<
        Array<{ _id: { toString(): string }; sessionId: string; suggestedChoices?: { selectedIndex?: number | null } }>
      >();
    const sessionIds = [...new Set(quests.map(quest => quest.sessionId))];
    const latest = await Promise.all(
      sessionIds.map(async sessionId => {
        const newest = await this.model
          .findOne({ sessionId, deletedAt: null })
          .sort({ timestamp: -1 })
          .select('_id')
          .lean<{ _id: { toString(): string } }>();
        return { sessionId, questId: newest?._id.toString() };
      })
    );
    const latestBySession = new Map(latest.map(row => [row.sessionId, row.questId]));
    return quests.map(quest => ({
      questId: quest._id.toString(),
      selected: quest.suggestedChoices?.selectedIndex != null,
      isLatest: latestBySession.get(quest.sessionId) === quest._id.toString(),
    }));
  }

  /** Records which suggested choice a reply picked, once and only within range. */
  async selectSuggestedChoice(questId: string, index: number): Promise<boolean> {
    if (!mongoose.Types.ObjectId.isValid(questId)) return false;
    const result = await this.model.updateOne(
      {
        _id: questId,
        'suggestedChoices.selectedIndex': null,
        [`suggestedChoices.options.${index}`]: { $exists: true },
      },
      { $set: { 'suggestedChoices.selectedIndex': index } },
      { runValidators: true }
    );
    return result.modifiedCount === 1;
  }

  /**
   * The current pending action and the last resolution of each quest, for reporting what became of an
   * approval a brief cited. A quest that no longer exists is absent from the result.
   */
  async findPendingActionStates(questIds: string[]) {
    const ids = questIds.filter(id => mongoose.Types.ObjectId.isValid(id));
    if (ids.length === 0) return [];
    const quests = await this.model
      .find({ _id: { $in: ids } })
      .select('_id pendingAction.ts pendingActionResolution')
      .lean<
        Array<{
          _id: { toString(): string };
          pendingAction?: { ts: number };
          pendingActionResolution?: IPendingActionResolution;
        }>
      >();
    return quests.map(quest => ({
      questId: quest._id.toString(),
      pendingActionTs: quest.pendingAction?.ts,
      resolution: quest.pendingActionResolution
        ? { ts: quest.pendingActionResolution.ts, outcome: quest.pendingActionResolution.outcome }
        : undefined,
    }));
  }

  /**
   * How many approvals in the given sessions can still be answered: raised at or after `raisedSinceTs` (ms
   * epoch), the bound the pending-actions endpoints accept. Served by the partial `sessionId_pendingActionTs` index.
   */
  async countPendingActionsBySessionIds(sessionIds: string[], raisedSinceTs: number): Promise<number> {
    if (sessionIds.length === 0) return 0;
    // countDocuments skips the soft-delete plugin's find hooks, so the tombstone filter is explicit.
    return this.model.countDocuments({
      sessionId: { $in: sessionIds },
      'pendingAction.ts': { $gte: raisedSinceTs },
      deletedAt: null,
    });
  }

  /**
   * Stores the MCP write preview a Confirm card renders from, for runs that have no in-memory quest
   * to assign it to (Agent mode). Replaces any earlier action, as classic chat does. No-op if no
   * Quest matches.
   */
  async setPendingAction(questId: string, action: { tool: string; params: Record<string, unknown>; ts: number }) {
    await this.model.updateOne({ _id: convertId(questId) }, { $set: { pendingAction: action } });
  }

  /**
   * Append generation jobs to a chat Quest the moment each job is created. `$addToSet` makes a
   * replayed tool call a no-op. Whole-quest saves keep the id because the caller merges it into the
   * in-memory quest first (see ToolBuilder's onStatusUpdate); only a save already in flight can
   * briefly drop a second id, and the next save restores it. No-op if no Quest matches.
   */
  async addGenerationJobs(questId: string, jobs: GenerationJobRef[]): Promise<void> {
    if (!jobs.length) return;
    // $addToSet matches a subdocument on its fields in order, so rebuild each ref as { id, kind }.
    const refs = jobs.map(({ id, kind }) => ({ id, kind }));
    await this.model.updateOne({ _id: convertId(questId) }, { $addToSet: { generationJobs: { $each: refs } } });
  }

  /**
   * Claim one of an agent run's `limit` slots for a `kind` of generation job. The run's parent, its in-process subagents and its
   * checkpoint continuations share this Quest and can claim concurrently, so the check and the increment must be one atomic update.
   * Returns false when the cap is reached or no Quest matches.
   */
  async claimAgentGenerationSlot(questId: string, kind: AgentGenerationSlotKind, limit: number): Promise<boolean> {
    if (limit <= 0) return false;
    const field = AGENT_GENERATION_SLOT_FIELDS[kind];
    const result = await this.model.updateOne(
      {
        _id: convertId(questId),
        $or: [{ [field]: { $exists: false } }, { [field]: { $lt: limit } }],
      },
      { $inc: { [field]: 1 } }
    );
    return result.modifiedCount === 1;
  }

  /**
   * Refuses once the voice turn is stopped; the counter doubles as the marker the voice retry guard reads.
   */
  async claimVoiceVideoStart(questId: string): Promise<boolean> {
    const result = await this.model.updateOne(
      { _id: convertId(questId), status: { $ne: 'stopped' } },
      { $inc: { agentVideoClipsClaimed: 1 } }
    );
    return result.modifiedCount === 1;
  }

  /**
   * Claim one of a turn's `limit` save_content_to_data_lake saves. Every tool build in the turn (the chat loop, research mode,
   * subagents, agent continuations) shares this Quest, so the check and the increment are one atomic update.
   */
  async claimLakeSaveSlot(questId: string, limit: number): Promise<boolean> {
    if (limit <= 0) return false;
    const result = await this.model.updateOne(
      {
        _id: convertId(questId),
        $or: [{ lakeSaveCount: { $exists: false } }, { lakeSaveCount: { $lt: limit } }],
      },
      { $inc: { lakeSaveCount: 1 } },
      { runValidators: true }
    );
    return result.modifiedCount === 1;
  }

  /** Give back a slot from claimAgentGenerationSlot whose call started no new job. */
  async releaseAgentGenerationSlot(questId: string, kind: AgentGenerationSlotKind): Promise<void> {
    const field = AGENT_GENERATION_SLOT_FIELDS[kind];
    await this.model.updateOne({ _id: convertId(questId), [field]: { $gt: 0 } }, { $inc: { [field]: -1 } });
  }

  // Cheap existence check (Mongo `exists` returns just the `_id` of the first
  // match). The voice proxy uses this to decide whether to emit an ElevenLabs
  // buffer chunk on the very first turn of a fresh session (no prior quests).
  // No `deletedAt` filter on purpose: a soft-deleted prior turn still means the
  // session has been used before, so it should not count as brand-new.
  async existsBySessionId(sessionId: string): Promise<boolean> {
    return !!(await this.model.exists({ sessionId }));
  }

  // Session ids of every quest whose `images` array references this generated-file key. Generated
  // images are stored under owner-less keys, so this is the only server-side link from a key back
  // to the chat (and thus the owner) that produced it - see userCanAccessGeneratedImage. Includes
  // soft-deleted quests: a key from a deleted turn still belongs to that session's owner.
  async findSessionIdsByImage(image: string): Promise<string[]> {
    if (!image) return [];
    const docs = await this.model.find({ images: image }, { sessionId: 1 }).setOptions({ includeDeleted: true });
    return [...new Set(docs.map(d => d.sessionId))];
  }

  // Session ids of every quest whose `images` or `videos` references this generated key, soft-deleted
  // quests included. The video-aware sibling of findSessionIdsByImage, for deciding whether the
  // bytes still have an owner before they are deleted.
  async findSessionIdsByMedia(key: string): Promise<string[]> {
    if (!key) return [];
    const docs = await this.model
      .find({ $or: [{ images: key }, { videos: key }] }, { sessionId: 1 })
      .setOptions({ includeDeleted: true });
    return [...new Set(docs.map(d => d.sessionId))];
  }

  // Batched findSessionIdsByMedia: key -> session ids of every quest (soft-deleted included) whose
  // `images` or `videos` holds it. Keys nothing references are absent from the map.
  async findSessionIdsByMediaKeys(keys: string[]): Promise<Map<string, string[]>> {
    const wanted = new Set(keys.filter(Boolean));
    const byKey = new Map<string, Set<string>>();
    if (wanted.size === 0) return new Map();
    const list = [...wanted];
    const docs = await this.model
      .find({ $or: [{ images: { $in: list } }, { videos: { $in: list } }] }, { sessionId: 1, images: 1, videos: 1 })
      .setOptions({ includeDeleted: true })
      .lean();
    for (const doc of docs) {
      for (const key of [...(doc.images ?? []), ...(doc.videos ?? [])]) {
        if (!wanted.has(key)) continue;
        const ids = byKey.get(key) ?? new Set<string>();
        ids.add(String(doc.sessionId));
        byKey.set(key, ids);
      }
    }
    return new Map([...byKey].map(([key, ids]) => [key, [...ids]]));
  }

  // key -> session id of the earliest-created quest (soft-deleted included) whose `images` or `videos`
  // holds it: where the key was produced, since import, fork and clone copy keys into newer quests.
  // createdAt, not _id, orders them: a notebook import may keep the exported message ids.
  async findOriginSessionIdsByMediaKeys(keys: string[]): Promise<Map<string, string>> {
    const wanted = new Set(keys.filter(Boolean));
    const origin = new Map<string, string>();
    if (wanted.size === 0) return origin;
    const list = [...wanted];
    const docs = await this.model
      .find({ $or: [{ images: { $in: list } }, { videos: { $in: list } }] }, { sessionId: 1, images: 1, videos: 1 })
      .sort({ createdAt: 1, _id: 1 })
      .setOptions({ includeDeleted: true })
      .lean();
    for (const doc of docs) {
      for (const key of [...(doc.images ?? []), ...(doc.videos ?? [])]) {
        if (wanted.has(key) && !origin.has(key)) origin.set(key, String(doc.sessionId));
      }
    }
    return origin;
  }

  // findSessionIdsByMediaKeys over live quests only: when one message is deleted its notebook is
  // still live, so only another live quest's reference may retain a key.
  async findLiveSessionIdsByMediaKeys(keys: string[]): Promise<Map<string, string[]>> {
    const wanted = new Set(keys.filter(Boolean));
    const byKey = new Map<string, Set<string>>();
    if (wanted.size === 0) return new Map();
    const list = [...wanted];
    const filter: Record<string, unknown> = {
      $or: [{ images: { $in: list } }, { videos: { $in: list } }],
      deletedAt: null,
    };
    const docs = await this.model.find(filter, { sessionId: 1, images: 1, videos: 1 }).lean();
    for (const doc of docs) {
      for (const key of [...(doc.images ?? []), ...(doc.videos ?? [])]) {
        if (!wanted.has(key)) continue;
        const ids = byKey.get(key) ?? new Set<string>();
        ids.add(String(doc.sessionId));
        byKey.set(key, ids);
      }
    }
    return new Map([...byKey].map(([key, ids]) => [key, [...ids]]));
  }

  // Every organization a user's quests were recorded under, soft-deleted ones included: a DSAR
  // export or deletion has to reach rows the user can no longer see, and telemetry hashes are keyed
  // by that organization. One full scan of the user's quests, which is why it is not on a read path.
  async findOrganizationIdsForUser(userId: string): Promise<string[]> {
    const orgIds: unknown[] = await this.model
      .distinct('promptMeta.session.organizationId', { 'promptMeta.session.userId': userId })
      .setOptions({ includeDeleted: true });
    return orgIds.filter(Boolean).map(String);
  }

  // The subset of `keys` that some quest in this session references as generated media (`images`
  // or `videos`). Session-scoped twin of findSessionIdsByImage: once the caller's access to the
  // session is established, a key is readable iff one of its turns produced it.
  async findGeneratedMediaKeysInSession(sessionId: string, keys: string[]): Promise<string[]> {
    if (!sessionId || keys.length === 0) return [];
    const docs = await this.model
      .find({ sessionId, $or: [{ images: { $in: keys } }, { videos: { $in: keys } }] }, { images: 1, videos: 1 })
      .lean();
    const requested = new Set(keys);
    const referenced = docs.flatMap(doc => [...(doc.images ?? []), ...(doc.videos ?? [])]);
    return [...new Set(referenced.filter(key => requested.has(key)))];
  }

  /**
   * Quests stuck at `status: 'running'` whose `updatedAt` has gone stale, oldest first.
   * Shape is `StaleRunningQuestView`, declared below the class.
   *
   * Used by the questTimeoutSweep cron to give a terminal state to runs no client
   * will ever poll again. `newerThan` is a floor rather than an optimization:
   * unbounded, the first sweeps after deploy would rewrite every quest ever
   * abandoned at `running`, wearing the same metric as steady-state recovery.
   *
   * Sorted so a run that hits `limit` takes the oldest candidates rather than an
   * arbitrary slice, which also makes a deliberate backlog drain deterministic.
   */
  async findStaleRunning(opts: {
    olderThan: Date;
    newerThan?: Date;
    limit?: number;
  }): Promise<StaleRunningQuestView[]> {
    // MUST STAY IN SYNC with `QuestTimeoutView` in
    // packages/server-utils/src/chatCompletion/questTimeoutRecovery.ts: a
    // content field the decision reads but this does not project reads as
    // absent, and a run that produced that content gets stamped as a failure.
    const docs = await this.model
      .find(
        {
          status: 'running',
          updatedAt: { $lt: opts.olderThan, ...(opts.newerThan ? { $gt: opts.newerThan } : {}) },
        },
        {
          _id: 1,
          status: 1,
          updatedAt: 1,
          reply: 1,
          replies: 1,
          images: 1,
          videos: 1,
          videoJobIds: 1,
          generationJobs: 1,
          structuredReplies: 1,
          toolResults: 1,
        }
      )
      .sort({ updatedAt: 1 })
      .limit(opts.limit ?? 500)
      .lean<Array<Omit<StaleRunningQuestView, 'id'> & { _id: mongoose.Types.ObjectId }>>();
    return docs.map(({ _id, ...quest }) => ({ ...quest, id: _id.toString() }));
  }

  /**
   * Arm a completion callback; re-arming (a retried quest) resets it to `pending` under a fresh
   * event id, so the receiver does not dedupe the retry's outcome against the first attempt's.
   */
  async armCallback(id: string, callback: Pick<IQuestCallback, 'url' | 'apiKeyId'>): Promise<void> {
    const armed: IQuestCallback = {
      url: callback.url,
      apiKeyId: callback.apiKeyId,
      eventId: `quest_${id}_${randomBytes(8).toString('hex')}`,
      state: 'pending',
    };
    await this.model.updateOne({ _id: id }, { $set: { callback: armed } });
  }

  /**
   * The single `pending -> dispatched` transition, and the only thing that makes delivery
   * exactly-once: every settle site may call it, and only the first caller on a settled quest
   * gets the claimed event id (null for everyone else). Conditional on a terminal status so
   * arming before the job settles is safe.
   */
  async claimCallbackDispatch(id: string): Promise<string | null> {
    const doc = await this.model
      .findOneAndUpdate(
        { _id: id, 'callback.state': 'pending', status: { $in: TERMINAL_QUEST_STATUSES } },
        { $set: { 'callback.state': 'dispatched', 'callback.dispatchedAt': new Date() } },
        { projection: { 'callback.eventId': 1 } }
      )
      .lean<{ callback?: Pick<IQuestCallback, 'eventId'> }>()
      .exec();
    return doc?.callback?.eventId ?? null;
  }

  /**
   * Undo a claim whose enqueue failed, so the sweep backstop retries it. Scoped to the claimed
   * `eventId`: a slow failure must not rewind a newer claim made after a re-arm.
   */
  async releaseCallbackDispatch(id: string, eventId: string): Promise<void> {
    await this.model.updateOne(
      { _id: id, 'callback.state': 'dispatched', 'callback.eventId': eventId },
      { $set: { 'callback.state': 'pending' }, $unset: { 'callback.dispatchedAt': 1 } }
    );
  }

  /**
   * The `dispatched -> dispatched` re-claim of a callback whose queue message is gone: its claim
   * is older than every delivery the queue could still be retrying but not past the re-send
   * horizon, and it has reclaims left. The
   * same atomic shape as claimCallbackDispatch, so concurrent sweeps re-enqueue it once: moving
   * `dispatchedAt` forward takes the callback out of the stale window. Returns the claimed event
   * id, kept so the receiver dedupes a redelivery, or null when nothing matched.
   */
  async reclaimStaleCallbackDispatch(id: string, criteria: StaleCallbackDispatchCriteria): Promise<string | null> {
    const doc = await this.model
      .findOneAndUpdate(
        { _id: id, ...staleCallbackDispatchFilter(criteria) },
        { $set: { 'callback.dispatchedAt': new Date() }, $inc: { 'callback.redispatchCount': 1 } },
        { projection: { 'callback.eventId': 1 } }
      )
      .lean<{ callback?: Pick<IQuestCallback, 'eventId'> }>()
      .exec();
    return doc?.callback?.eventId ?? null;
  }

  async findCallbackById(id: string): Promise<IQuestCallback | null> {
    const doc = await this.model.findById(id).select('+callback').lean<{ callback?: IQuestCallback }>().exec();
    return doc?.callback ?? null;
  }

  /**
   * Record one delivery attempt. `delivered` is final. `failed` ends the retry cycle but is still
   * matched, so a DLQ replay of an exhausted callback can record its outcome over it. A retryable
   * failure keeps `dispatched` and only updates the diagnostics. Scoped to the claimed `eventId`, mirroring
   * releaseCallbackDispatch, so a stale message cannot record against a re-armed callback.
   */
  async recordCallbackAttempt(
    id: string,
    eventId: string,
    attempt: {
      state: Extract<QuestCallbackState, 'dispatched' | 'delivered' | 'failed'>;
      statusCode?: number;
      error?: string;
    }
  ): Promise<void> {
    const isFinal = attempt.state !== 'dispatched';
    await this.model.updateOne(
      { _id: id, 'callback.eventId': eventId, 'callback.state': { $in: ['dispatched', 'failed'] } },
      {
        $set: {
          'callback.state': attempt.state,
          ...(isFinal && { 'callback.completedAt': new Date() }),
          ...(attempt.statusCode !== undefined && { 'callback.lastStatusCode': attempt.statusCode }),
          // Never alongside the `delivered` $unset below: Mongo rejects a $set and $unset on one path.
          ...(attempt.error !== undefined &&
            attempt.state !== 'delivered' && { 'callback.lastError': attempt.error.slice(0, 500) }),
        },
        // A success after failed attempts must not keep reporting the last failure.
        ...(attempt.state === 'delivered' && { $unset: { 'callback.lastError': 1 } }),
      }
    );
  }

  /**
   * Settled quests whose callback was never handed to the queue: the settle-site claim was
   * missed (a Lambda that died between the terminal write and the claim) or its enqueue failed.
   * Only quests settled before `settledBefore` so this backstop does not race the settle sites.
   */
  async findUndispatchedCallbacks(opts: { settledBefore: Date; limit: number }): Promise<string[]> {
    const docs = await this.model
      .find(
        {
          'callback.state': 'pending',
          status: { $in: TERMINAL_QUEST_STATUSES },
          updatedAt: { $lt: opts.settledBefore },
        },
        { _id: 1 }
      )
      .sort({ updatedAt: 1 })
      .limit(opts.limit)
      .lean<Array<{ _id: mongoose.Types.ObjectId }>>();
    return docs.map(doc => doc._id.toString());
  }

  /**
   * Quests whose callback is stuck at `dispatched` with no queue message behind it: the process
   * died between the claim and the send, or the send and its compensating release both failed.
   * Candidates for reclaimStaleCallbackDispatch, oldest claim first.
   */
  async findStaleDispatchedCallbacks(criteria: StaleCallbackDispatchCriteria & { limit: number }): Promise<string[]> {
    const docs = await this.model
      .find(staleCallbackDispatchFilter(criteria), { _id: 1 })
      .sort({ 'callback.dispatchedAt': 1 })
      .limit(criteria.limit)
      .lean<Array<{ _id: mongoose.Types.ObjectId }>>();
    return docs.map(doc => doc._id.toString());
  }

  /**
   * Atomically move exhausted dispatched callbacks to `failed`. Two disjoint cases:
   * - Redispatch limit reached: stale but still within the horizon, retries used up.
   * - Horizon passed: last claim older than the maximum re-send window regardless of retry count.
   *   A reclaim resets `dispatchedAt`, so in steady state this only catches pre-horizon backlog or
   *   callbacks stranded while the sweep was down; exhausted retries land in the first case.
   * Concurrent sweeps are safe: each updateMany is gated on `state: 'dispatched'`, so
   * only one writer flips any given callback and the second finds nothing to modify.
   * Returns counts by failure reason for separate metrics.
   */
  async failExhaustedCallbacks(opts: {
    staleBefore: Date;
    horizonBefore: Date;
    maxRedispatches: number;
  }): Promise<{ redispatchLimitReached: number; horizonPassed: number }> {
    const now = new Date();
    const [limitResult, horizonResult] = await Promise.all([
      this.model.updateMany(
        {
          'callback.state': 'dispatched',
          'callback.dispatchedAt': { $lt: opts.staleBefore, $gte: opts.horizonBefore },
          'callback.redispatchCount': { $gte: opts.maxRedispatches },
        },
        {
          $set: {
            'callback.state': 'failed',
            'callback.completedAt': now,
            'callback.lastError': 'redispatch limit reached',
          },
        }
      ),
      this.model.updateMany(
        {
          'callback.state': 'dispatched',
          'callback.dispatchedAt': { $lt: opts.horizonBefore },
        },
        {
          $set: {
            'callback.state': 'failed',
            'callback.completedAt': now,
            'callback.lastError': 'redispatch horizon passed',
          },
        }
      ),
    ]);
    return {
      redispatchLimitReached: limitResult.modifiedCount,
      horizonPassed: horizonResult.modifiedCount,
    };
  }

  // Returns the most recent quest in the session that has no reply yet, or
  // null if every quest already has one (or none exist).
  async findLatestUnrepliedMessage(sessionId: string) {
    const result = await this.model
      .findOne({
        sessionId,
        $and: [
          { $or: [{ replies: { $exists: false } }, { replies: { $size: 0 } }] },
          { $or: [{ reply: { $exists: false } }, { reply: '' }] },
        ],
      })
      .sort({ timestamp: -1 });
    if (!result) return null;
    return { ...result.toJSON() } as IChatHistoryItemDocument;
  }
}

// Initialize the model and apply plugins
function initializeQuestModel() {
  try {
    ChatHistoryItemSchema.plugin(softDeletePlugin);

    // Optimized indexes for common query patterns

    // Primary index for getMostRecentChatHistory query: { sessionId }.sort({ timestamp: -1 })
    ChatHistoryItemSchema.index({ sessionId: 1, timestamp: -1 }, { name: 'sessionId_timestamp_desc' });

    // Backup index for soft delete compatibility
    ChatHistoryItemSchema.index(
      { deletedAt: 1, sessionId: 1, timestamp: -1 },
      { name: 'deletedAt_sessionId_timestamp_desc' }
    );

    // Index for findBySessionIdAndId operations
    ChatHistoryItemSchema.index({ sessionId: 1, _id: 1 }, { name: 'sessionId_id' });
    // Keyset order of findPageAfterBySessionId (GET /api/v1/sessions/{id}/quests). Built in
    // production by migration 20260921237700_ensure-quest-session-keyset-index; keep in sync.
    ChatHistoryItemSchema.index({ sessionId: 1, timestamp: 1, _id: 1 }, { name: 'sessionId_timestamp_id' });
    // Retired, untyped field kept unselected while stored quests may still carry it (self-host never clears it).
    ChatHistoryItemSchema.path('signupActivity', { type: Schema.Types.Mixed, select: false });

    // Index for status-based queries (used in cancellation watcher)
    ChatHistoryItemSchema.index({ _id: 1, status: 1 }, { name: 'id_status' });

    // Multikey index backing findSessionIdsByImage: the generated-image authz lookup runs on every
    // serve/copy of a generated image, so this key -> session resolution must not be a collection
    // scan. Sparse: most quests carry no images.
    ChatHistoryItemSchema.index({ images: 1 }, { name: 'images', sparse: true });
    // Pairs with `images` so the `$or` in findSessionIdsByMedia(Keys) is index-backed on both branches.
    ChatHistoryItemSchema.index({ videos: 1 }, { name: 'videos', sparse: true });

    // Index for deletedAt and timestamp queries
    ChatHistoryItemSchema.index({ deletedAt: 1, timestamp: -1 }, { name: 'deletedAt_timestamp_desc' });

    // Model Logs pages need an _id tie-break when timestamps match. Keep the full sort in the
    // index so even the first page does not fetch and sort every log in the selected date range.
    ChatHistoryItemSchema.index({ deletedAt: 1, timestamp: -1, _id: -1 }, { name: 'deletedAt_timestamp_id_desc' });

    // Index for finding messages without embeddings (for Zen Garden grooming)
    ChatHistoryItemSchema.index(
      { sessionId: 1, 'embedding.generatedAt': 1 },
      { name: 'sessionId_embedding_generatedAt', sparse: true }
    );

    // Index for context telemetry baselines aggregation (model+provider+timestamp)
    ChatHistoryItemSchema.index(
      {
        'promptMeta.contextTelemetry.model.modelId': 1,
        'promptMeta.contextTelemetry.model.provider': 1,
        timestamp: -1,
      },
      { name: 'telemetry_model_provider_timestamp', sparse: true }
    );

    // Index for /api/models/stats aggregation: $match { 'promptMeta.model.name': { $exists: true } }
    // followed by $group on the same field
    ChatHistoryItemSchema.index({ 'promptMeta.model.name': 1 }, { name: 'promptMeta_model_name', sparse: true });

    // Index for /api/admin/retrieval-rate: $match { 'promptMeta.retrieval': { $exists: true } }
    // sorted by timestamp desc. Partial rather than sparse so the filter itself is the index
    // predicate - only turns that could have retrieved are indexed, and the endpoint's sort and
    // limit are served from the index instead of examining (and blocking-sorting) every Quest.
    // Pre-built by 20260902000000_ensure-quest-retrieval-index rather than left to autoIndex, for
    // the same DocumentDB foreground-lock reason as status_updatedAt below.
    ChatHistoryItemSchema.index(
      { timestamp: -1 },
      {
        name: 'retrieval_timestamp_desc',
        partialFilterExpression: { 'promptMeta.retrieval': { $exists: true } },
      }
    );

    // Index for `persistRunAsQuest` lookup by agentExecutionId on every agent
    // completion. Sparse because most Quests are chat_completion and
    // lack the field - a dense index would waste space on nulls.
    ChatHistoryItemSchema.index({ agentExecutionId: 1 }, { name: 'agentExecutionId', sparse: true });

    // Serves the correction-chain walk (findCorrectionLinksBySessionId): the corrected turns of one
    // session, matched on { sessionId, correctsQuestId: { $ne: null } }. Dense on purpose - sparse
    // keys off the leading field, which every quest has, so it would index the collection anyway.
    ChatHistoryItemSchema.index({ sessionId: 1, correctsQuestId: 1 }, { name: 'sessionId_correctsQuestId' });

    // Serves the logged_in_users email audience's completed-answer check (userIdsWithCompletedAnswer in
    // packages/server-utils/src/email/emailRecipients.ts): which of a batch of sessions hold a quest
    // with status 'done' and a type other than 'error', answered from the index instead of fetching
    // every quest in those sessions. Pre-built by 20261218094604_ensure-quest-session-status-type-index.
    ChatHistoryItemSchema.index({ sessionId: 1, status: 1, type: 1 }, { name: 'sessionId_status_type' });

    // Serves findStaleRunning (questTimeoutSweep cron). No existing index has a
    // usable `status` prefix - `id_status` is `{_id: 1, status: 1}` - so without
    // this the sweep collection-scans the largest collection every 5 minutes.
    // Dense on purpose: both fields exist on every quest. Pre-built by
    // 20260826000000_ensure-quest-status-updatedat-index rather than left to
    // autoIndex, whose build is fire-and-forget (a failure is silent) and would
    // otherwise start on whichever request path cold-boots onto quests first.
    ChatHistoryItemSchema.index({ status: 1, updatedAt: 1 }, { name: 'status_updatedAt' });

    // Serves findUndispatchedCallbacks (questTimeoutSweep backstop). Partial, so it holds only
    // the handful of quests whose callback is armed but not yet claimed. Pre-built by
    // 20260921235900_ensure-quest-callback-pending-index for the same reason as above.
    ChatHistoryItemSchema.index(
      { 'callback.state': 1, updatedAt: 1 },
      { name: 'callbackState_updatedAt', partialFilterExpression: { 'callback.state': 'pending' } }
    );

    // Serves findStaleDispatchedCallbacks and failExhaustedCallbacks (questTimeoutSweep backstop).
    // Partial, so it holds only the in-flight callbacks. Pre-built by 20260921235990_ensure-quest-callback-dispatched-index.
    ChatHistoryItemSchema.index(
      { 'callback.state': 1, 'callback.dispatchedAt': 1 },
      { name: 'callbackState_dispatchedAt', partialFilterExpression: { 'callback.state': 'dispatched' } }
    );

    // Serves the telemetry opt-out delete (telemetryDeletion.ts) and the user/admin telemetry
    // exports, which match a user's regenerated per-day hashes with $in. Sparse, so only quests
    // that carry context telemetry are indexed. Pre-built by 20260921235969_ensure-advisor-indexes.
    ChatHistoryItemSchema.index(
      { 'promptMeta.contextTelemetry.anonymousSessionId.hash': 1 },
      { name: 'contextTelemetry_anonymousSessionHash', sparse: true }
    );

    // Serves per-app quest outcome counts. Partial, so it holds only exchange-key quests.
    // Pre-built by 20261115120000_ensure-side-app-attribution-indexes.
    ChatHistoryItemSchema.index(
      { oauthClientId: 1, timestamp: -1 },
      { name: 'oauthClient_timestamp', partialFilterExpression: { oauthClientId: { $exists: true } } }
    );

    // Serves countPendingActionsBySessionIds and findPendingActionsBySessionIds. Partial, so it holds only
    // quests parked on an approval. Pre-built by 20261120072518_ensure-quest-session-pending-action-index.
    ChatHistoryItemSchema.index(
      { sessionId: 1, 'pendingAction.ts': -1 },
      { name: 'sessionId_pendingActionTs', partialFilterExpression: { 'pendingAction.ts': { $exists: true } } }
    );

    // One row per realtime voice call exchange (upsertRealtimeVoiceTurn). Partial, so it holds only
    // those rows. Pre-built by 20261214093223_ensure-quest-realtime-voice-turn-index.
    ChatHistoryItemSchema.index(
      { sessionId: 1, conversationItemId: 1, 'promptMeta.session.userId': 1 },
      {
        name: 'sessionId_realtimeVoiceTurn',
        unique: true,
        partialFilterExpression: { 'promptMeta.session.inputMode': 'voice' },
      }
    );
  } catch (error) {
    // Plugin already applied, ignore error
  }

  return (
    (mongoose.models.Quest as IChatHistoryItemModel) ||
    mongoose.model<IChatHistoryItemDocument, IChatHistoryItemModel>('Quest', ChatHistoryItemSchema)
  );
}

// Outside initializeQuestModel's try, whose catch would swallow a failure here.
// Stored tool calls never keep turn-scoped tool output.
applyQuestToolRetention(ChatHistoryItemSchema);
export const Quest = initializeQuestModel();

export const questRepository = new QuestRepository(Quest);

/**
 * Content fields the stranded-quest settle reads, plus the id it writes back to.
 *
 * Picked from `IChatHistoryItem` rather than restated so this and
 * `QuestContentView` (packages/server-utils/src/chatCompletion/questTimeoutRecovery.ts) cannot
 * drift on field types. The projection in the query above still has to list the same fields by
 * hand.
 */
export type UnfinishedQuestView = { id: string } & Pick<
  IChatHistoryItem,
  | 'agentExecutionId'
  | 'reply'
  | 'replies'
  | 'images'
  | 'videos'
  | 'videoJobIds'
  | 'generationJobs'
  | 'structuredReplies'
  | 'toolResults'
>;

/**
 * Everything the liveness recovery decision reads, plus the id it writes back to.
 *
 * Picked from `IChatHistoryItem` rather than restated so this and
 * `QuestTimeoutView` (packages/server-utils/src/chatCompletion/questTimeoutRecovery.ts) cannot
 * drift on field types. `updatedAt` is declared here because it lives on the mongo document, not on
 * `IChatHistoryItem`. The projection in the query above still lists the same
 * fields by hand.
 */
export type StaleRunningQuestView = { id: string; updatedAt: Date } & Pick<
  IChatHistoryItem,
  | 'status'
  | 'reply'
  | 'replies'
  | 'images'
  | 'videos'
  | 'videoJobIds'
  | 'generationJobs'
  | 'structuredReplies'
  | 'toolResults'
>;
