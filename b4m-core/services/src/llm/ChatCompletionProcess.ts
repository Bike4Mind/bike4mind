import {
  type EmbeddingCredential,
  type EmbeddingRuntime,
  buildEmbeddingRegistry,
  resolveEmbeddingWithKeylessFallback,
} from '@bike4mind/utils/embeddingProviders';
import {
  AiAccessRefusedError,
  EmptyConversationError,
  hasReadableConversationMessage,
  isEmptyConversationError,
  type AttachmentLakeAccess,
  IChatHistoryItemDocument,
  IFabFileDocument,
  IMessage,
  IUserDocument,
  LLMEvents,
  ISessionDocument,
  IOrganizationDocument,
  Permission,
  SettingKey,
  defaultEmbeddingModelForEnv,
  isSupportedEmbeddingModel,
  type SupportedEmbeddingModel,
  QueryComplexityType,
  getTextModelCost,
  getTurnsCost,
  turnPricingInstants,
  CREDITS_PER_USD_COST,
  type TurnUsage,
  PAID_PLAN_ENTITLEMENT_KEY,
  buildUsagePriceStamp,
  DEFAULT_PROMPT_CACHE_TTL,
  type PromptCacheTtl,
  resolvePromptCacheTtl,
  withRequestTtlWrites,
  oneHourWritesOf,
  sumOneHourCacheWrites,
  ModelInfo,
  ModelBackend,
  AWAITING_MODEL_STATUS,
  b4mLLMTools,
  getCurrentPathFromContext,
  getViewSummaryForLLM,
  isNavigableFeaturePath,
  applyReplyChoices,
  applyNarratedToolCallStrip,
  NARRATED_TOOL_CALL_NOTICE,
  stripNarratedToolCallsFromReplies,
  REPLY_CHOICES_GUIDANCE,
  stripChoicesFromReplies,
  ReasoningEffort,
  ICacheStrategy,
  generateAnonymousSessionId,
  CreditHolderType,
  ICreditHolder,
  isExperimentalFeatureEnabled,
  isImageAttachment,
  isImageServeable,
  isMediaModelType,
  isUnlimitedHistory,
  normalizeRequestedHistoryCount,
  resolveHistoryFetchLimit,
  QuestErrorCode,
  getQuestErrorCode,
  isProviderRefusalStopReason,
  DEGENERATE_FINISH_REASON,
  estimateStreamedOutputTokens,
  MAX_TOOL_CALLS_CEILING,
  TRUNCATED_FINISH_REASON,
  isEarlyStop,
  type ModerationHitSource,
  visibleReplyText,
  tokenEstimateMultiplier,
  pairDataLakeTools,
  questGenerationJobs,
  resolveWorkspaceDeniedTools,
  filterRunnableModels,
  type LLMModelConfig,
  applyWorkspaceSessionSettings,
  withoutNonOwnerSessionAuthoring,
  respondFromWorkspace,
  respondFromCoreTutorial,
  createReasoningWithholder,
  reasoningChannelOf,
  withholdsReasoning,
  type ThinkingVisibility,
  readOrgModelPolicy,
  createMutex,
  ModerationThrottleError,
  hasChunkContent,
  SLACK_ASSISTANT_READ_TOOL_NAMES,
  ARTIFACT_READ_TOOL_NAMES,
  type AuthOrigin,
  type SlackAssistantBackend,
  type ITurnDiagnostics,
  type ITurnStop,
  type IUsageEventRequestMeta,
  type TurnStopCause,
  turnStopNow,
} from '@bike4mind/common';
import { fallbackThinkingVisibility } from '../thinkingVisibility';
import { resolveUsageProject } from './usageProject';
import {
  BadRequestError,
  buildAndSortMessages,
  calculateTotalTokenLength,
  ClientMessageSender,
  fetchAndConvertFabFiles,
  fetchAndProcessPreviousMessages,
  getLlmWithFallback,
  getSettingByName,
  getSettingsMap,
  getSettingsValue,
  HTTPError,
  NotFoundError,
  ForbiddenError,
  OpenaiModerationsService,
  BedrockGuardrailsService,
  FlaggedContentError,
  processFabFilesServer,
  processUrlsFromPrompt,
  isOverloadedError,
  isProviderSpendLimitError,
  shouldTriggerFallback,
  isSafetyRefusalError,
  isExpectedCompletionError,
  stripAllToolBlocks,
  usdToCredits,
  usdToCreditsStochastic,
  reservationOutputTokens,
  LOW_CREDIT_ALERT_THRESHOLD,
  ITokenizer,
  getSettingsByNames,
  attachedContentExtractionBudget,
  computeVerbatimTokenBudget,
  DEFAULT_OUTPUT_MAX_TOKENS,
  effectiveContextWindow,
  safeInputWindow,
  withTokenEstimateMultiplier,
} from '@bike4mind/utils';
import {
  isRequestTimeoutError,
  isSlowModelTimeoutError,
  isStreamIdleTimeoutError,
  isToolPairingError,
  isTruncatedStreamError,
} from './llmErrorPredicates';
import { TurnTimingRecorder } from './turnTiming';
import { TurnProgress } from './turnProgress';
import { describeTurnFailure, logTurnSummary, type TurnFailure } from './turnSummary';
import type { FabFileNotice } from '@bike4mind/utils';
import { canonicalId } from '../utils/objectIds';
import { buildAttachmentNoticePrompt, toAttachmentNoticeStrings } from './attachmentNotices';
import { buildPromptMetaModel } from './buildPromptMetaModel';
import { chatReasoningOptionsFor } from './chatReasoningOptions';
import { withOllamaThinkingDefault } from './ollamaThinkingDefault';
import {
  buildRecentGeneratedImagesNote,
  resolveRecentImageJobFiles,
  type ImageJobFilesResolver,
  type RecentImageJobFile,
} from './recentGeneratedImagesNote';
// Injected into processFabFilesServer so @bike4mind/utils's barrel carries no jimp
// dependency (keeps it out of the CLI bundle). See issue #660.
import { ensureImageWithinDimensionLimit } from '@bike4mind/utils/imageResize';
import {
  isRetrievalExcluded,
  toRetrievalFilter,
  type RetrievalExclusionOptions,
} from '@bike4mind/utils/retrievalExclusion';
import { sentBelowReasoningFloor, sentMaxTokensFor } from '@bike4mind/llm-adapters/model-sizing';
import {
  resolveOutputMaxTokens,
  reasonsWithinOutputBudget,
  getAvailableModels,
  getLlmByModel,
  parseProviderCredentialMode,
  withProviderCredentialPlan,
  type ICompletionOptions,
  PipelineTimer,
  resolveDeprecatedModelId,
  isTurnEndingTool,
  ResponsesStreamTruncatedError,
  LlmTimeoutError,
  isLlmTimeoutError,
  isKeepaliveStreamTimeout,
  isOutputBudgetExhaustedError,
  isHiddenReasoningOnlyEmptyError,
  isStreamEndedWithoutFinishError,
  type OutputBudgetExhaustedError,
  type ICompletionOptionTools,
  convertOpenAIToolHistoryToCanonical,
  openAIEffortIncompatibleWithTools,
  ThinkingMeter,
} from '@bike4mind/llm-adapters';
import { Logger } from '@bike4mind/observability';
import { AttemptCosts, type FailedAttempt } from './attemptCosts';
import { refusedUsageOf, timedOutAttemptUsageFields, timedOutUsageOf } from './timedOutAttemptUsage';
import { ToolCacheManager } from './tools/ToolCacheManager';
import { ToolValidator } from './tools/ToolValidator';
import { ToolBuilder } from './tools/ToolBuilder';
import { UrlProvenance } from './tools/base/urlProvenance';
import { mergeRetrievalSummary } from './tools/retrievalSummaryMerge';
import { resolveAggregateToolModel, settleToolCallCredits } from './settleToolCredits';
import { resolvePersonalCorpusOnly } from './resolvePersonalCorpusOnly';
import { toolsUsedToFunctionCalls, type ToolsUsedEntry } from './toolsUsedToFunctionCalls';
import { buildToolEchoSources } from './toolEchoSources';
import { appendStreamedChunk, shouldStampFirstVisibleToken } from './streamedReplyAccumulator';
import { buildSystemPromptSourceFiles } from './buildSystemPromptSourceFiles';
import { resolveCorrectionContext } from './buildCorrectionContext';
import { resolveDataSourceStatus } from './dataSourceStatus';
import { scrubMissingKnowledgeIds } from '../sessionService/scrubMissingKnowledgeIds';
import { scrubStaleSystemFiles } from '../sessionService/scrubStaleFileReferences';
import { b4mTools, LATTICE_TOOL_NAMES } from './tools';
import { withAudioToolJobs } from './tools/implementation/audioGeneration';
import { createWebSearchBudget, MAX_WEB_SEARCHES_PER_TURN } from './tools/implementation/websearch';
import { createToolFailureGuard } from './tools/toolFailureGuard';
import { createToolRunTracker } from './tools/toolRunTracker';
import {
  getDynamicDataLakeAccess,
  lakeMembershipsFrom,
  measureIdentityNamedExclusion,
  warnIfManyLakeMemberships,
  type MeasurableDataLakeAccessContext,
  type EntitlementResolution,
  type GetDynamicDataLakeAccessOptions,
} from '../dataLakeService/getDynamicDataLakeTags';
// Re-exported so the resolver below and the type it returns stay reachable from one import, while
// the declaration stays beside the context contract it has to satisfy.
export type { EntitlementResolution };
import {
  createModelAdmission,
  loadFreeTierAllowedModels,
  loadModelConfigurations,
  type ModelAdmission,
} from './modelAdmission';
import { applyOrgToolPolicy } from './orgToolPolicy';
import {
  TurnCreditLimiter,
  accumulatedRoundsUsd,
  adoptAccumulatedUsage,
  cappedSettlementDelta,
  completionOverdraftAllowance,
  conservativeRoundInputUsd,
  estimateAddedInputTokens,
  outOfCreditsNotice,
} from './chatCreditCap';
import { buildChatRequestMeta } from './chatRequestMeta';
import { capRoundOutput, estimateInputTokens, estimateToolTokens, gateEveryRound } from '../completionCreditBudget';
import {
  executedModelFields,
  recordShadowTokenUsage,
  reserveShadowTokenBudget,
  resolveShadowModelInfo,
  resolveShadowRouting,
  shadowCandidates,
} from './shadowTier';
import { datalakeTagsFrom } from '../dataLakeService/getDataLakePrompts';
import { countNotServingNamedLakes } from '../dataLakeService/countNotServingNamedLakes';
import {
  buildElisionStamp,
  truncateElisionText,
  ELISION_TITLE_MAX,
  ELISION_MATCH_MAX,
  ELISION_NAME_MAX,
} from './elisionStamp';
import {
  buildEarlyStopStamp,
  buildIncompleteAnswerNotice,
  chargedEmptyTurnNotice,
  chargedErroredTurnNotice,
  usageEventStatusForFinish,
} from './earlyStopStamp';
import { logLlmUsageSettled } from './llmUsageSettledLog';
import { resolveLlmSpendCapLifted } from './llmUsageSettledAccount';
import type { SubagentTelemetryData } from './tools/implementation/delegateToAgent';
import { createHmac } from 'crypto';
import { MongoAbility } from '@casl/ability';
import { z } from 'zod';
import { admitsPrivateFileInputs } from './questStartBody';
import { getEffectiveLLMApiKeys, sharedAdminKeyProviders, userKeyProviders } from '../apiKeyService';
import { findKeyModerationExceptionCategories, moderationExceptionCovers } from './moderationException';
import { resolveModerationOpenaiKey } from './moderationOpenaiKey';
import { resolveToolAvailability } from './toolAvailability';
import { resolveTurnSlackTools } from './slackAssistantTurn';
import { createPaidJobGate } from './paidJobGate';
import { resolveToolConfigSafely } from './resolveToolConfigSafely';
import type { VideoToolConfig } from './tools/implementation/videoGeneration';
import type { MusicToolConfig } from './tools/implementation/musicGeneration';
import type { ImageToolConfig } from './tools/implementation/imageGeneration';
import {
  applyModerationHit,
  isModerationBlock,
  isModerationStrike,
  MODERATION_POLICY,
  moderationEscalationAlert,
  moderationStrikeWarning,
  moderationThrottleKey,
  type ModerationEscalationAlert,
} from '../userService/moderationPolicy';
import { ToolDefinition } from './tools/base/types';
import { ServerAgentStore } from './agents/ServerAgentStore';
import { createStreamingStatusSender } from './streamingStatusSender';
import { LiveToolSteps } from './liveToolSteps';
import { LiveTurnProgressReporter } from './liveTurnProgress';
import {
  AutoNameSessionFeature,
  ChatCompletionFeature,
  ContextSummarizationFeature,
  MementoFeature,
  LakeMemoryFeature,
  OrganizationPromptFeature,
  SessionPromptFeature,
  KnowledgeRetrievalFeature,
  ProjectFeature,
  SlackFeature,
  SummarizeNotebookFeature,
  IChatCompletionServiceOptions,
  type LimitEventRecord,
  QuestStartBodySchema,
  featureNames,
} from './ChatCompletionFeatures';
import { AgentDetectionFeature } from './features/AgentDetectionFeature';
import { SkillsFeature, type QuestWithSkillCatalog } from './features/SkillsFeature';
import { StatusManager, type ClientFrameSender } from './StatusManager';
import { DEFAULT_VERBATIM_WINDOW_FRACTION, SYSTEM_PROMPT_RESERVE_TOKENS } from './historyBudgetConstants';
import { buildContextOverflowMessage, ContextOverflowError, isContextOverflowError } from './contextOverflowMessage';
import { asUserApiKeyRejection, UserApiKeyRejectedError, userApiKeyRejectedReply } from './userApiKeyRejection';
import {
  ALWAYS_ON_FLOOR_SOURCES,
  buildTaggedContextMessages,
  filterByPromptMode,
  filterFeaturesByPromptMode,
  isPerTurnContext,
  markHistoryCacheAnchor,
  markShareablePrefixBoundary,
  PROMPT_MODE_SOURCES,
  PROMPT_SOURCE_METADATA,
  resolveForcedRetrieval,
  SYSTEM_PROMPT_PRIORITY,
  relocatePerTurnContext,
  resolveIdentityReminder,
  resolveSkipAutoOffers,
  lakeContentTokens,
  toPromptDetails,
  type PromptSourceId,
} from './systemPromptSources';
import { buildSystemPromptText, type SystemPromptTextDisclosure } from './systemPromptDisclosure';
import { buildViewRegistryAdminMessages } from './viewRegistryPrompt';
import { formatDateContext } from './alwaysOnPromptFloor';
import { vetPreauthorizedLakeIds } from '../dataLakeService/vetPreauthorizedLakeIds';
import { vetReaderConsentDatalakeTags } from './vetReaderConsentDatalakeTags';
import {
  unionPreauthorizedLakeAccess,
  type ResolvedLakeAccessSetWithAdmissions,
} from '../dataLakeService/unionPreauthorizedLakeAccess';
import {
  scopeLakeAccessToSession,
  sessionGroundsOnNoLake,
  sessionNamesALake,
} from '../dataLakeService/narrowLakeAccessToSession';
import { resolveFollowedLakeIds } from '../dataLakeService/resolveFollowedLakeIds';
import { renderCallerPromptMessages } from './renderCallerPromptBlock';
import { buildInsufficientCreditsMessage } from './insufficientCreditsMessage';
import { claimEmptyTurnWaiver, unchargedTurnAllowances, type UnchargedTurnAllowances } from './emptyTurnWaiver';
import { openAdminAssistantBudget, resolveChatPayer, type ChatHoldRelease, type ChatPayer } from './chatPayer';
import { ResearchModeService, researchConfigMaxTokens, type ResearchModeResult } from './ResearchModeService';
import { assertInterventionSpendAllowed } from '../creditService';
import { assertNewAccountSpendWithinCap } from '../creditService/newAccountSpendCap';
import { assertSpendNotFrozen } from '../spendFreezeService/assertSpendNotFrozen';
import { spendFreezeSubjectForHold } from '../spendFreezeService/spendFreezeSubjectForHold';
import { assertKeyMonthlySpendWithinCap } from '../billing/keyMonthlySpendCap';
import {
  TelemetryBuilder,
  mapBackendToProvider,
  AnomalyAlertService,
  aggregateWebFetchContentTelemetry,
  performanceFromPromptMeta,
  buildToolInvocationTelemetry,
} from '../telemetry';
import type {
  SystemPromptDetail,
  DataLakeGroundingMode,
  IAttachmentDelivery,
  PublicLakeScope,
} from '@bike4mind/common';
import {
  buildAlwaysOnFloorDetails,
  buildInjectedBlockDetails,
  sortDetailsByDeliveryOrder,
} from './systemPromptFloorTelemetry';
import {
  buildArtifactEmissionMessages,
  resolveArtifactsEnabled,
  resolveCallableFunctionsSafely,
  withArtifactDataOrigins,
} from './artifactGating';
import {
  resolveStickyAutoAddedTools,
  shouldOfferBlogTools,
  shouldOfferArtifactTools,
  shouldOfferDataLakeTools,
  shouldOfferDelegation,
  shouldOfferSkillTool,
} from './autoAddedToolGating';
import { hasArtifactToolDb } from './tools/implementation/artifacts/adapters';
import { mementoRequestForSession, resolveMementoGates } from './mementoGating';
import { resolveAdminAssistantTools } from './adminAssistantGate';
import { withAdminAssistantPrompt } from './adminAssistantPrompt';
import { diffFields, type FieldSnapshot } from './fieldSnapshot';
import {
  ContextTelemetryAlertsSchema,
  sanitizeTelemetryError,
  mapMimeTypeToArtifactType,
  ARTIFACT_EMISSION_PROMPT,
  withCallableFunctions,
  HELP_CENTER_PROMPT,
  ABSTENTION_PROMPT,
  ELISION_WARNING,
  CONTEXT_WINDOW_SAFETY_BUFFER_TOKENS,
  DATA_LAKE_TOOL_NAMES,
  libraryFlagForScope,
  chatSupportsDeferredToolAddition,
  DEFERRED_ANCHOR_TOOL_NAME,
} from '@bike4mind/common';
import type { CompletionInfo, TurnTelemetrySink } from '@bike4mind/llm-adapters';
import { CURRENT_MODEL_DETAILS_TOOL_NAME } from './tools/implementation/currentModelDetails';
import {
  applyToolTimeline,
  declareDeferredTools,
  estimateToolDefinitionTokens,
  hasCoreTool,
  lookbackAnchor,
  planToolTimeline,
  startToolNames,
  type ToolTimeline,
  undoDeferredTools,
} from './deferredToolLoading';

const THROTTLE_INTERVAL = 100;
const DISABLE_SERVER_THROTTLING = process.env.DISABLE_SERVER_THROTTLING === 'true';
const STREAMING_HEARTBEAT_INTERVAL_MS = 10_000;
const STREAMING_HEARTBEAT_ERROR_ESCALATION_THRESHOLD = 3;
const CHEAP_LANE_PROMPT_LIMIT_NOTICE =
  'This answer stopped at the low-cost model prompt limit. Shorten the conversation or choose another model to continue.';

/** Final reply when the model stayed too slow through its retry and any fallback. Not "busy": the provider never said so. */
export const SLOW_MODEL_ERROR_REPLY = 'The AI model took too long to respond. Please try again in a moment.';
// Shown when the provider account behind the model is out of budget and no other route could answer.
// The fault is ours, not the user's credits, so it must not read like their balance ran out.
export const PROVIDER_SPEND_LIMIT_REPLY =
  'This model is temporarily unavailable on our side. Please choose a different model or try again later.';
/** Final reply when the turn has no user or assistant message a model can read (e.g. a blank prompt). */
export const EMPTY_CONVERSATION_REPLY =
  'This message has no content the model can read. Type a message or attach a file, then send it again.';

/** Final reply when every allowlisted model failed a substituted turn; the provider's own wording would name the substitute. */
export const MODEL_UNAVAILABLE_ERROR_REPLY =
  'The AI service is temporarily unavailable. Please try again in a few minutes.';

/**
 * Final reply when a reasoning model spent its whole output budget and the caller set `max_tokens`
 * (API callers, and the web UI, which always sends one). Worded so it is actionable on both.
 */
export const OUTPUT_BUDGET_EXHAUSTED_REPLY =
  'The model used its whole output budget reasoning before it could answer. Raise the max tokens setting (max_tokens in the API), or use the model default.';

/** Final reply when the model ended its turn after hidden reasoning only, through its retry and any fallback. */
export const HIDDEN_REASONING_ONLY_EMPTY_REPLY =
  'The model finished thinking but returned no answer. Please try sending your message again.';

/** Same failure when the server chose the budget (voice, or an API call that sent no `max_tokens`): nothing for the user to raise. */
export const OUTPUT_BUDGET_EXHAUSTED_SERVER_REPLY =
  'The model ran out of room while reasoning and could not answer. Please try again or simplify the request.';

// Context management constants: message-history limits per query type

/**
 * Fallback value when model context window is unknown.
 * Conservative default for safety.
 */
const DEFAULT_HISTORY_COUNT = 30;

/**
 * Minimum history count regardless of model size.
 */
const MIN_HISTORY_COUNT = 10;

/**
 * Maximum history count. Even with large context windows, very long
 * histories hit diminishing returns and add latency.
 */
const MAX_HISTORY_COUNT = 150;

/**
 * Estimated average tokens per message (user + assistant pair), used for
 * dynamic history calculation. Conservative estimate.
 */
const ESTIMATED_TOKENS_PER_MESSAGE = 750;

/**
 * Reserved tokens for system prompt and instructions.
 */
const SYSTEM_PROMPT_RESERVE = 4000;

/**
 * Reserved tokens for model response.
 */
const RESPONSE_RESERVE = 8000;

// The elision rollup, its caps, and the truncation helper live in ./elisionStamp so they can be
// tested without standing up a harness for this module.

/**
 * Compile-time exhaustiveness check for the elision signal formatter. Reached only if a new
 * `ElisionSignal` kind is added without a case, which TypeScript then rejects here rather than letting
 * the signal be described with the wrong sentence at runtime.
 */
function assertNeverElisionSignal(signal: never): never {
  throw new Error(`Unhandled elision signal kind: ${JSON.stringify(signal)}`);
}

/**
 * Share of the context budget this file assumes history will take when sizing a history count. It
 * does NOT mirror how buildAndSortMessages splits the budget: that depends on historyCount, giving
 * files 70% when history is unlimited and guaranteeing them a 35% floor otherwise - a floor measured
 * against the budget BEFORE system instructions are charged to it, so it does not shrink as the system
 * stack grows.
 */
const HISTORY_BUDGET_PERCENTAGE = 0.3;
// Three stages decide how much attached content survives, and they are easily confused.
// HISTORY_BUDGET_PERCENTAGE above sizes the history MESSAGE COUNT before anything is fetched. The other
// two now live together in @bike4mind/utils contextBudget, because the relationship between them is
// what matters: EXTRACTION reads content off disk, ASSEMBLY trims what was read, and when extraction
// is the smaller of the two the assembly floor is what a file actually gets. On a small window that
// held only after the reserve was bounded; above ~80k it does not hold at all, and contextBudget spells
// out why that is tolerable there.

/**
 * Below this per-doc even-split inline depth (tokens), inlining a RETRIEVABLE data-lake corpus
 * goes breadth-shallow: buildDataSources splits attachedFileTokenBudget evenly across every file
 * (processFabFilesServer in utils.ts), so many docs each get a thin, poorly-ranked slice - which
 * an internal eval scored WORSE than deferring the corpus to the offered search_knowledge_base
 * tool. When the estimated depth falls below this floor AND the corpus is retrievable, defer it.
 *
 * 0 = OFF (preserve today's force-inline) and is the default until tuned; override per-deploy via
 * the `CorpusRetrievalMinInlineTokensPerDoc` admin setting. Expressed in tokens-per-doc, not a raw
 * doc count, so the threshold auto-scales with the model's window through attachedFileTokenBudget.
 */
const CORPUS_RETRIEVAL_MIN_INLINE_TOKENS_PER_DOC = 0;

/**
 * The tool deferral hands the corpus to. A literal because the name is declared inline in the
 * tool's definition (llm/tools/implementation/knowledgeBaseSearch) with no exported constant.
 * Deferring while this tool is denied strands the corpus with no reader, and a rename would
 * un-guard that path silently - so exported, and pinned against the real name by a test rather
 * than by this comment.
 */
export const KNOWLEDGE_SEARCH_TOOL_NAME = 'search_knowledge_base';

const PER_TOOL_SCHEMA_RESERVE_TOKENS = 120; // rough serialized {name,description,input_schema} per enabled tool

/** Coerce an admin-setting value to a fraction in (0, 1], falling back when invalid. */
// Same check as `isValidTimeZone` in apps/client/pages/api/users/counterLogs.ts.
export function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

export function clampFraction(raw: unknown, fallback: number): number {
  const parsed = typeof raw === 'number' ? raw : parseFloat(String(raw));
  return Number.isFinite(parsed) && parsed > 0 && parsed <= 1 ? parsed : fallback;
}

/**
 * Drop the oldest conversation turn from a verbatim history built by
 * fetchAndProcessPreviousMessages. A human turn starts at a user message with
 * STRING content; tool results are user messages with ARRAY content, so slicing
 * at the second string-content user message removes the oldest turn WHOLE
 * (prompt + assistant reply + any tool_use/tool_result pairs) and leaves the
 * remainder starting on a clean turn boundary - never a dangling tool_result that
 * would break provider pairing. Returns null when fewer than two turns remain
 * (nothing safe left to shed). Used only by the overflow-guard safety net.
 */
export function dropOldestHistoryTurn(history: IMessage[]): IMessage[] | null {
  const turnStarts: number[] = [];
  for (let i = 0; i < history.length; i++) {
    const m = history[i];
    if (m.role === 'user' && typeof m.content === 'string') turnStarts.push(i);
  }
  if (turnStarts.length < 2) return null;
  return history.slice(turnStarts[1]);
}

/**
 * Conservative cap on a requested history count, applied before model info is available. The same for
 * every query: a count that varied with per-turn complexity moved the history window's start each
 * turn, which re-writes the provider's prompt cache (see HISTORY_WINDOW_STEP).
 */
const HISTORY_COUNT_FALLBACK_MAX = 60;

/**
 * Calculate optimal history count based on model context window.
 *
 * Formula:
 *   availableForHistory = contextWindow * 0.3 (30% for history)
 *   historyTokenBudget = availableForHistory - systemReserve - responseReserve
 *   optimalCount = historyTokenBudget / avgTokensPerMessage
 *
 * @param contextWindow - Model's context window size in tokens
 * @returns Optimal number of history messages to include
 */
function calculateOptimalHistoryCount(contextWindow: number): number {
  if (!contextWindow || contextWindow <= 0) {
    return DEFAULT_HISTORY_COUNT;
  }

  const availableForHistory = contextWindow * HISTORY_BUDGET_PERCENTAGE;
  const historyTokenBudget = availableForHistory - SYSTEM_PROMPT_RESERVE - RESPONSE_RESERVE;

  if (historyTokenBudget <= 0) {
    return MIN_HISTORY_COUNT;
  }

  const optimalCount = Math.floor(historyTokenBudget / ESTIMATED_TOKENS_PER_MESSAGE);

  // Clamp to reasonable bounds
  return Math.max(MIN_HISTORY_COUNT, Math.min(MAX_HISTORY_COUNT, optimalCount));
}

/**
 * Narrow a requested history count to what the model's context window supports.
 *
 * Unlimited is an intent rather than a count, so it returns before any arithmetic. The marker is
 * negative and this clamp only lowers, so the early return is belt-and-braces today - but
 * calculateOptimalHistoryCount already floors at MIN_HISTORY_COUNT, and the same floor applied
 * here would quietly turn unlimited back into a plain count, which is the bug this replaced.
 *
 * Exported for tests: the only caller sits deep inside process().
 */
export function resolveModelAwareHistoryCount({
  historyCount,
  contextWindow,
}: {
  historyCount: number;
  contextWindow: number;
}): number {
  if (isUnlimitedHistory(historyCount)) return historyCount;

  // Per model, never per query: it has to hold still across a session's turns (see
  // HISTORY_COUNT_FALLBACK_MAX).
  return Math.min(historyCount, calculateOptimalHistoryCount(contextWindow));
}

/**
 * Session length threshold for recommending a new session. Sessions past
 * ~100 message pairs cost more per query, lose context relevance (older
 * messages less useful), and add latency; suggest a new session or summary.
 */
const SESSION_LENGTH_WARNING_THRESHOLD = 100;

const questSaveMutex = createMutex();
// Identity and server-owned keys; `deletedAt` belongs to soft delete, never to a turn's save.
// `lakeSaveCount` moves only by claimLakeSaveSlot's atomic $inc; writing the in-memory copy back
// would reset the count to what it was when the turn loaded the quest.
const QUEST_FIELDS_NEVER_SAVED: ReadonlySet<string> = new Set([
  'id',
  '_id',
  '__v',
  'createdAt',
  'updatedAt',
  'deletedAt',
  'lakeSaveCount',
]);

interface ProcessInitContext {
  parsedBody: z.infer<typeof QuestStartBodySchema>;
  quest: IChatHistoryItemDocument;
  historyCount: number;
  enableMementos?: boolean;
  enableAgents?: boolean;
  message: string;
  messageFileIds: string[];
  sessionFabFileIds: string[];
  params: z.infer<typeof QuestStartBodySchema>['params'];
  enabledTools: (z.infer<typeof b4mLLMTools> | string)[];
  projectId?: string;
  organizationId?: string | null;
  toolPromptId?: string;
  researchMode?: z.infer<typeof QuestStartBodySchema>['researchMode'];
  embeddingModel?: string;
  queryComplexity: string;
  imageConfig?: z.infer<typeof QuestStartBodySchema>['imageConfig'];
  audioConfig?: z.infer<typeof QuestStartBodySchema>['audioConfig'];
  deepResearchConfig?: z.infer<typeof QuestStartBodySchema>['deepResearchConfig'];
  userTimezone?: string;
}

/** Tools a capped cheap-lane turn does not offer: their charge is unknown until they finish. */
const CHEAP_LANE_WITHHELD_TOOLS: ReadonlySet<string> = new Set(['delegate_to_agent']);

export class InsufficientCreditsError extends Error {
  /**
   * Optional machine-readable classifier propagated onto the error quest
   * (`quest.errorCode`) so the client can render a targeted error state. Set only
   * for genuine out-of-credits throws - the dispute-pending fraud gates reuse this
   * error class but must NOT surface an "Add Credits" CTA, so they leave it unset.
   */
  readonly code?: QuestErrorCode;
  constructor(message: string, code?: QuestErrorCode) {
    super(message);
    this.name = 'InsufficientCreditsError';
    this.code = code;
  }
}

/**
 * Resolve the machine-readable classifier off any thrown error. The two carriers
 * differ: InsufficientCreditsError stores its code on `.code`, while tagged 422s
 * (insufficientCreditsError / spendCapExceededError helpers) store it on
 * `additionalInfo.errorCode`, read by getQuestErrorCode. Single home for that
 * invariant - every SSE/quest error path resolves through here.
 */
export function resolveQuestErrorCode(error: unknown): QuestErrorCode | undefined {
  return error instanceof InsufficientCreditsError ? error.code : getQuestErrorCode(error);
}

/**
 * Prompt marker that, on preview/E2E deploys only (never production), forces the primary
 * model to simulate a sustained outage so the provider/model fallback path can be exercised
 * end-to-end by QA. See the gated check in the completion loop and the Guide for Testers.
 */
export const FORCE_FALLBACK_TEST_MARKER = '[[force-provider-fallback]]';

/**
 * Sibling of FORCE_FALLBACK_TEST_MARKER, under the same preview/E2E-only gate: makes every
 * Anthropic-family hop fail with our own stream idle timeout, so QA can watch the slow-model
 * retry, the fallback hop after it, and the turn-timing record without waiting out a real stall.
 */
export const FORCE_STREAM_STALL_TEST_MARKER = '[[force-stream-stall]]';

/**
 * Whether `current_model_details` must not be offered to `model`. A model that cannot call tools
 * keeps its identity line (unset counts as unsupported, matching canServeChat in the fallback
 * selector). Alone, the tool would make a plain turn carry tools: the 5.4 family then loses
 * reasoning_effort on chat completions, and the rest of the set moves onto the Responses
 * transport, as does a dispatch profile with toolTransport 'responses' (the adapter honours it first:
 * openaiBackend usesResponsesToolTransport). Shared by the primary-turn trim and the per-hop fallback
 * override so they cannot drift.
 */
export function withholdIdentityTool(
  model: {
    id: string;
    supportsTools?: boolean;
    effortIncompatibleWithTools?: boolean;
    openaiReasoningEffort?: true;
    dispatchProfile?: { toolTransport?: string };
  },
  toolNames: string[]
): boolean {
  return (
    !model.supportsTools ||
    ((openAIEffortIncompatibleWithTools(model, model.id) || model.dispatchProfile?.toolTransport === 'responses') &&
      toolNames.length === 1 &&
      toolNames[0] === CURRENT_MODEL_DETAILS_TOOL_NAME)
  );
}

export { isRequestTimeoutError, isStreamIdleTimeoutError };

/**
 * True when an error is a request abort/cancellation (user stop, client
 * disconnect, or request/idle timeout) rather than a real failure. Aborts are
 * benign and recoverable, so they must NOT be logged at error severity: the
 * CloudWatch ERROR to LiveOps/Slack alert path pages on routine cancellations.
 * Mirrors the inline check used in the quest-level error handler below and the
 * `isAbortError` helper in ReActAgent. Case-insensitive `aborted` catches the
 * bare `new Error('Aborted')` from retry helpers as well as SDK phrasings like
 * 'Request aborted' / 'operation was aborted'.
 */
export function isAbortError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === 'AbortError') return true;
  return error.message.toLowerCase().includes('aborted');
}

/**
 * True when a completion failure is a service fault worth counting on the operator
 * `ProcessingFailed` metric. Approximates the terminal branches of the quest-level error handler
 * (billing, abort, request/stream timeout, truncated Responses stream, tool pairing, overloaded,
 * context overflow), which resolve the quest without rethrowing and so never reached /process's
 * failure path. It is not an exact mirror: the handler rethrows 4xx HTTPErrors (so /process counts
 * them), whereas CLI and embed treat 4xx as caller input and skip them. The CLI and embed routes call this; /process does not.
 */
export function isOperatorFault(error: unknown): boolean {
  if (resolveQuestErrorCode(error)) return false;
  if (isOutputBudgetExhaustedError(error)) return false;
  if (error instanceof UserApiKeyRejectedError) return false;
  if (error instanceof HTTPError && error.statusCode >= 400 && error.statusCode < 500) return false;
  if (!(error instanceof Error)) return true;
  return !(
    isAbortError(error) ||
    isRequestTimeoutError(error) ||
    isTruncatedStreamError(error) ||
    isSlowModelTimeoutError(error) ||
    error instanceof ResponsesStreamTruncatedError ||
    isToolPairingError(error) ||
    isOverloadedError(error) ||
    isContextOverflowError(error)
  );
}

/**
 * Decide whether to auto-attach the `navigate_view` tool based on the user's
 * current path (extracted from the `[Current View Context]` system message).
 *
 * On the main chat page (`/`) or when no view context is available, the tool
 * is pure overhead - it adds a tool-call round trip and a misleading
 * "Navigate View" status to general Q&A turns that have nothing to navigate
 * to. Delegated to the registry-derived helpers so the allow-list never
 * drifts from the registered views.
 */
export function shouldAutoEnableNavigateView(
  extraContextMessages: z.infer<typeof QuestStartBodySchema>['extraContextMessages']
): boolean {
  return isNavigableFeaturePath(getCurrentPathFromContext(extraContextMessages));
}

/**
 * If `trigger` is enabled and `paired` is not, append `paired`. Returns a new array; does not
 * mutate the input. Used for tool dependencies where one tool is useless without its companion
 * (e.g. `search_knowledge_base` returns metadata only - the LLM needs `retrieve_knowledge_content`
 * to actually read the file text).
 */
export function addPairedTool<T extends string>(tools: readonly T[], trigger: T, paired: T): T[] {
  if (tools.includes(trigger) && !tools.includes(paired)) {
    return [...tools, paired];
  }
  return [...tools];
}

export interface ResolveEnabledToolsInput {
  /** Tools already assembled for this request: client selection + server auto-adds. */
  requestTools: string[];
  /** `session.enabledTools` - tools a surface forces on regardless of the client toggle. */
  sessionEnabledTools?: string[];
  /** `session.disabledTools` - tools a curated surface forbids. Wins over everything else. */
  sessionDisabledTools?: string[];
  /**
   * True when the session has a document attached (`session.knowledgeIds`) whose chunk text is
   * actually readable by the knowledge tools right now - not merely present. The caller computes
   * this (see `process()` and `attachmentHasIndexedContent`) so a file still chunking, whose
   * content is already inlined elsewhere in the prompt, does not trigger an offer that can only
   * return a zero-content reply.
   */
  hasAttachedKnowledge: boolean;
  /**
   * True when the caller can retrieve from at least one data lake - their own, their org's, or a
   * shared/entitlement-gated lake they hold the gate for - independent of what's attached to this
   * session. See `userHasAccessibleKnowledgeLake`. Low-stakes offering signal only; the knowledge
   * tool re-resolves the authoritative retrieval scope fresh at execution.
   */
  hasAccessibleDataLake?: boolean;
  /**
   * Skip OUR server-side auto-offers (step 2, the knowledge offer). Resolved by
   * resolveSkipAutoOffers from either trigger - any `promptMode`, or the `skipAutoOffers` request
   * field - and every auto-add site reads that same helper: auto-adds are our additions, not the
   * caller's, and attaching a tool also pulls the provider's tool-use preamble into the request, so
   * a mode-driven eval, above all `raw` (the bare-model control arm), must not get surprise tools.
   * The request field is that same suppression without a mode, for an arm that must not be OFFERED
   * knowledge while keeping the authored prompts a mode would strip - it withholds the tool, not
   * knowledge (same caveat as ChatCompletionInvokeParamsSchema.skipAutoOffers). Caller-selected
   * (native) and session-forced tools are unaffected. The same field also gates
   * `buildSharedTools`' MCP merge (`offerOnlyNamedTools`, fed from here below): MCP tools merged
   * past the `enabledTools` filter are withheld too, since an MCP tool the caller didn't name by
   * its `server__tool` id was never subject to `enabledTools` in the first place.
   */
  skipAutoOffers?: boolean;
}

/**
 * Single owner for the final tool-offer list handed to `buildTools`. The step order is
 * deliberate:
 *   1. session-forced union     - a surface can guarantee a tool is offered.
 *   2. knowledge offer         - offer the knowledge-base tool when the caller has retrievable
 *      knowledge: documents attached to THIS session (hasAttachedKnowledge) OR a data lake they
 *      can reach (hasAccessibleDataLake). Attaching files / having a lake is a far stronger
 *      retrieval signal than any phrase match, and offering a tool is cheap (the model may
 *      decline) whereas withholding it is unrecoverable. Skipped when `skipAutoOffers` is set -
 *      by a promptMode or by the caller's own request field, see resolveSkipAutoOffers - since the
 *      offer is our addition, not the caller's.
 *   3. companion pairing        - a tool useless without its partner rides along
 *      (search_knowledge_base -> retrieve_knowledge_content, image_generation ->
 *      edit_image). Runs AFTER the union/offer so session-forced and auto-offered tools
 *      get paired too; pairing used to run at request-parse time, before the union, so
 *      anything added later was silently left unpaired.
 *   4. session denylist wraps pairing - a curated surface ("approved sources only") wins.
 *      We strip denied tools BEFORE pairing so a denied trigger can't drag its companion
 *      in (deny search_knowledge_base => retrieve_knowledge_content must not ride along),
 *      and AFTER pairing so a denied companion can't ride in on a surviving trigger (keep
 *      image_generation but deny edit_image). The final filter is the authoritative last word.
 *
 * Containment note for curated surfaces: this is a UNION plus a denylist, never an allowlist.
 * `sessionDisabledTools` is the only thing that subtracts, so a surface that wants the knowledge
 * tool kept out must deny it explicitly - carrying no attached documents is no longer sufficient,
 * since `hasAccessibleDataLake` offers it to any caller who can reach a lake.
 */
export function resolveEnabledTools(input: ResolveEnabledToolsInput): string[] {
  const denied = new Set(input.sessionDisabledTools ?? []);
  const tools = [...input.requestTools];

  for (const tool of input.sessionEnabledTools ?? []) {
    if (!tools.includes(tool)) tools.push(tool);
  }

  if (
    !input.skipAutoOffers &&
    (input.hasAttachedKnowledge || input.hasAccessibleDataLake) &&
    !tools.includes('search_knowledge_base')
  ) {
    tools.push('search_knowledge_base');
  }

  const survivors = tools.filter(tool => !denied.has(tool));
  let paired = addPairedTool(survivors, 'image_generation', 'edit_image');
  paired = addPairedTool(paired, 'search_knowledge_base', 'retrieve_knowledge_content');
  // Cardinality rides along with search: a corpus you can search but not count is what made the
  // model treat a count question as proof it had no access at all.
  paired = addPairedTool(paired, 'search_knowledge_base', 'count_knowledge_base');
  // Corpus shape rides along too (#1292): topics, folders and pipeline health, same reasoning.
  paired = addPairedTool(paired, 'search_knowledge_base', 'describe_knowledge_base');
  // The Smart Tools toggle exposes only the save tool.
  paired = pairDataLakeTools(paired);
  return paired.filter(tool => !denied.has(tool));
}

/**
 * The turn's denylist: the session's curated `disabledTools` plus the request's server-set
 * `deniedTools` (e.g. write tools an API key lacks the scope for - see dataLakeScopes.ts). A union,
 * so neither source can re-enable what the other denies. Undefined when both are empty, matching
 * how `sessionDisabledTools` was passed before. `surfaceDeniedTools` is what the session's current surface
 * denies (see `resolveWorkspaceDeniedTools`).
 */
export function resolveDeniedTools(
  sessionDisabledTools: unknown,
  requestDeniedTools?: string[],
  surfaceDeniedTools?: readonly string[],
  adminAssistantDeniedTools?: readonly string[]
): string[] | undefined {
  const merged = new Set([
    ...(Array.isArray(sessionDisabledTools) ? sessionDisabledTools : []),
    ...(requestDeniedTools ?? []),
    ...(surfaceDeniedTools ?? []),
    ...(adminAssistantDeniedTools ?? []),
  ]);
  return merged.size > 0 ? [...merged] : undefined;
}

/**
 * Whether to stop force-inlining a retrievable data-lake corpus and let the offered
 * search_knowledge_base tool fetch it on demand. Pure so it is unit-testable in isolation from the
 * DB reads that produce `retrievableCount`.
 *
 * `groundingMode` is the per-lake choice resolved at session-create (session.corpusGroundingMode),
 * and it OVERRIDES the size heuristic:
 * - `inline`: never defer (keep the corpus inlined).
 * - `retrieve`: always defer the retrievable subset - so an owner and an entitlement-only reader of
 *   the same lake ground identically, instead of the behavior falling out of a per-file CASL read.
 * - `auto-by-size` OR absent (a session NOT created for a lake, which keeps the pre-existing
 *   behavior): the per-doc even-split depth rule below.
 *
 * `retrievableCount <= 0` short-circuits to "never defer" AHEAD of the mode, in every mode
 * including `retrieve`: deferring content the tool cannot fetch would strand it silently, so the
 * anti-content-loss invariant wins over an explicit retrieve.
 *
 * The size rule: attachedFileTokenBudget is divided evenly across the inlined files
 * (processFabFilesServer), so a large corpus gives each doc a shallow slice. `retrievableCount`
 * (not the full attached count) is the divisor on purpose - it is the set eligible to defer. The
 * real per-file split divides the same budget across MORE files (the always-inlined
 * message/session/system sources share it too), so with retrievableCount <= totalAttached this
 * estimate is an UPPER bound on the real depth (budget / retrievableCount >= budget /
 * totalAttached). That biases conservatively in the safe direction: an estimate below the floor
 * guarantees the real split is below it too, so we never over-defer - at worst we under-defer a
 * corpus whose real split is shallow but whose estimate is not. Small corpora keep a high per-doc
 * share and stay inlined (strictly better).
 */
export function shouldDeferCorpusToRetrieval(input: {
  retrievableCount: number;
  attachedFileTokenBudget: number;
  minInlineTokensPerDoc: number;
  groundingMode?: DataLakeGroundingMode;
}): boolean {
  const { retrievableCount, attachedFileTokenBudget, minInlineTokensPerDoc, groundingMode } = input;
  // Nothing retrievable -> never defer, whatever the mode: deferring would lose content the tool
  // cannot reach. Precedes the mode branches so an explicit `retrieve` can never strand a corpus.
  if (retrievableCount <= 0) return false;
  if (groundingMode === 'inline') return false; // explicit inline: keep the corpus inlined
  if (groundingMode === 'retrieve') return true; // explicit retrieve: defer the retrievable subset
  // 'auto-by-size' or absent: the size heuristic. minInlineTokensPerDoc <= 0 is the feature
  // off-switch -> today's force-inline behavior.
  if (minInlineTokensPerDoc <= 0) return false;
  return Math.floor(attachedFileTokenBudget / retrievableCount) < minInlineTokensPerDoc;
}

/**
 * Whether an attached file's chunk TEXT is actually readable by the knowledge tools right now.
 * Chunk content is enough: `retrieve_knowledge_content`'s zero-result path is a chunk-TEXT read
 * (findTextsByFabFileId) with no embedding dependency. So this is deliberately looser than
 * `resolveCorpusInlinePlan`'s fully-vectorized-and-same-embedding-space bar, which gates semantic
 * RANKING quality, not whether the tool has any text to hand back at all. Do not tighten this to
 * `vectorizedChunkCount >= chunkCount` - that would withhold the tool from files it can serve fine.
 * The `!deletedAt && !archivedAt` liveness check mirrors `isLiveVisibleFile` in
 * knowledgeBaseRetrieve (also re-derived at `resolveCorpusInlinePlan`'s `liveAndReachable`) rather
 * than importing it - each site pairs the check with a different retrievability bar.
 */
export function attachmentHasIndexedContent(
  file: Pick<IFabFileDocument, 'vectorized' | 'chunkCount' | 'deletedAt' | 'archivedAt'>
): boolean {
  return !file.deletedAt && !file.archivedAt && hasChunkContent(file);
}

/**
 * Tools this process auto-adds server-side regardless of user selection. Three auto-add sites
 * feed this: the request-parse method (navigate_view and current_model_details), the conditional
 * blog/skill/data-lake gate in `process()` (blog_publish/blog_edit/blog_draft, skill, and the
 * DATA_LAKE_TOOL_NAMES trio - each on its own intent/catalog signal, see `shouldOfferBlogTools`/
 * `shouldOfferSkillTool`/`shouldOfferDataLakeTools`), and `resolveEnabledTools` (the
 * attached-knowledge offer). Small local (Ollama) models get confused by tools they didn't ask
 * for, so the names in this list are trimmed for that backend unless the user explicitly enabled
 * them. Keep this list in sync with those auto-add sites.
 *
 * Deliberately NOT listed: search_knowledge_base / retrieve_knowledge_content. Attaching a
 * document is itself an explicit user signal that the docs should be used, unlike the genuinely
 * unrequested capabilities above - so the attached-knowledge offer must survive the Ollama trim,
 * which is the whole point of the feature for local models. Listing them here would silently
 * defeat it.
 */
export const AUTO_ADDED_TOOL_NAMES = [
  'blog_draft',
  'blog_publish',
  'blog_edit',
  'navigate_view',
  CURRENT_MODEL_DETAILS_TOOL_NAME,
  'skill',
  ...DATA_LAKE_TOOL_NAMES,
  ...SLACK_ASSISTANT_READ_TOOL_NAMES,
  ...ARTIFACT_READ_TOOL_NAMES,
];

/**
 * USD hold for one turn on the primary model. A 1-hour session writes its cacheable prefix (the whole
 * prompt: the system head through the history anchor) at the 1-hour rate on a cold cache, so its input
 * is held at that rate; any other TTL holds input at 1x. Prices the write segment the same way as
 * estimateReservationUsd in cliCompletions.ts.
 */
export function primaryTurnReservationUsd(
  model: ModelInfo,
  inputTokens: number,
  outputTokens: number,
  cacheTtl: PromptCacheTtl
): number {
  const oneHourWrites = oneHourWritesOf(inputTokens, undefined, cacheTtl);
  return getTextModelCost(
    model,
    inputTokens - oneHourWrites,
    outputTokens,
    0,
    oneHourWrites,
    inputTokens,
    oneHourWrites
  );
}

/**
 * Reconciliation delta with the zero-balance floor. Pre-reservation (the only
 * insufficient-funds check) runs on the local estimate, so a provider-basis
 * settlement (cache writes in particular) can exceed the reservation. When the
 * shortfall debit exceeds the holder's balance, the debit clamps to what the
 * holder has and the rest is reported as writtenOffCredits: uncollected revenue
 * the usage event must surface so margin reporting doesn't count a phantom
 * collection. Best effort: the balance snapshot predates concurrent spend.
 * Applied to organizations only; see computeHolderSettlement.
 */
export function computeSettlementDelta(
  reservedCredits: number,
  totalCreditsUsed: number,
  availableCredits: number
): { delta: number; writtenOffCredits: number } {
  const delta = reservedCredits - totalCreditsUsed;
  if (delta >= 0) return { delta, writtenOffCredits: 0 };
  const available = Math.max(0, availableCredits);
  if (-delta <= available) return { delta, writtenOffCredits: 0 };
  // `available > 0 ? ...` avoids returning -0 when the balance is empty.
  return { delta: available > 0 ? -available : 0, writtenOffCredits: -delta - available };
}

/**
 * The settlement a holder gets, on `totalCreditsUsed` (text and tool credits together). Only a
 * personal account is charged into debt; any other holder keeps computeSettlementDelta's zero floor
 * on the whole total, tools included (an organization's balance is a hard stop by design, #1238).
 * A personal account is charged the shortfall in full,
 * with one atomic $inc that may take the balance below zero: nothing is written off, turns settling
 * concurrently each debit the live balance so the debt is exact however many were in flight, and
 * the pre-flight hold ($inc, then reject below zero) refuses every later turn until a top-up clears
 * it. Same contract as cliCompletions.ts, which never clamped.
 */
export function computeHolderSettlement(
  ownerType: CreditHolderType,
  reservedCredits: number,
  totalCreditsUsed: number,
  availableCredits: number
): { delta: number; writtenOffCredits: number } {
  if (ownerType !== CreditHolderType.User) {
    return computeSettlementDelta(reservedCredits, totalCreditsUsed, availableCredits);
  }
  return { delta: reservedCredits - totalCreditsUsed, writtenOffCredits: 0 };
}

/**
 * Warns when a shortfall settlement left the holder owing credits (see computeHolderSettlement). A
 * refund that lands on a balance a sibling turn already took negative adds no debt and stays quiet.
 * The message is the completion-credit-overdraft alarm's filter (SETTLEMENT_DEBT_MESSAGE in
 * infra/llmSpend.ts); keep the two in sync.
 */
export function warnOnSettlementDebt(
  logger: Logger,
  holder: Pick<ICreditHolder, 'currentCredits'> | null,
  context: { questId: string; ownerId: string; ownerType: CreditHolderType; reserved: number; used: number }
): { shortfall: number; balanceAfter: number } | null {
  if (!holder || holder.currentCredits >= 0 || context.used <= context.reserved) return null;
  const debt = { shortfall: context.used - context.reserved, balanceAfter: holder.currentCredits };
  logger.warn('[BILLING_SHORTFALL_DEBT] Settlement exceeded the balance; holder owes credits until topped up', {
    ...context,
    ...debt,
  });
  return debt;
}

/** One model's share of a turn's usage, priced against the turn's credit reservation. */
export interface ReservationUsage {
  /** The model that ran, which prices the usage's cost. */
  modelInfo: ModelInfo;
  /** The requested model its ledger row names and its credits are priced on, when known per usage (Research mode); else ledgerModel() maps it. */
  ledgerModelInfo?: ModelInfo;
  /** Uncached input; cache reads and writes are counted separately, as the provider reports them. */
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  /** The share of cacheCreationInputTokens written at the 1-hour TTL, which is priced higher. */
  cacheWrite1hInputTokens?: number;
  /** When the usage ran, for a model with off-peak pricing; absent, it bills the list rate. */
  pricedAt?: readonly Date[];
  /** Its cost already has a usage event, so this one records the charge alone. */
  costRecorded?: boolean;
  /** The part of outputTokens that is estimated thinking of a cut-off call (ThinkingMeter). */
  estimatedThinkingTokens?: number;
}

type ReservationBasis = {
  modelInfo: ModelInfo;
  inputTokens: number;
  cheapLaneModels?: readonly string[];
  // The running attempt's provider-reported counts, when the adapter reported any before the abort.
  reported?: ReportedUsage;
  cacheTtl?: PromptCacheTtl;
};

type ReportedUsage = Partial<
  Pick<
    CompletionInfo,
    'inputTokens' | 'outputTokens' | 'cacheReadInputTokens' | 'cacheCreationInputTokens' | 'cacheWrite1hInputTokens'
  >
> & { turnUsage?: readonly TurnUsage[] };

/** An attempt that never settled: the reported input when it exceeds the estimate the hold was priced on, else that estimate. */
function usageAgainstHold(
  basis: ReservationBasis,
  reported: ReportedUsage,
  measuredOutputTokens: number,
  estimatedThinkingTokens: number
): ReservationUsage {
  const outputTokens = measuredOutputTokens + estimatedThinkingTokens;
  const estimate = estimatedThinkingTokens > 0 ? { estimatedThinkingTokens } : {};
  const cacheReadInputTokens = reported.cacheReadInputTokens ?? 0;
  const cacheCreationInputTokens = reported.cacheCreationInputTokens ?? 0;
  const reportedInput = (reported.inputTokens ?? 0) + cacheReadInputTokens + cacheCreationInputTokens;
  // Each reported turn ran at its own instants and output streamed past them ran until now; one
  // untimed turn leaves the whole usage at the list rate.
  const turnInstants = reported.turnUsage?.map(turn => turnPricingInstants(turn)) ?? [];
  const pricedAt =
    turnInstants.length > 0 && turnInstants.every(instants => instants.length > 0)
      ? [...turnInstants.flat(), ...(outputTokens > (reported.outputTokens ?? 0) ? [new Date()] : [])]
      : undefined;
  return reportedInput > basis.inputTokens
    ? {
        modelInfo: basis.modelInfo,
        inputTokens: reported.inputTokens ?? 0,
        outputTokens,
        cacheReadInputTokens,
        cacheCreationInputTokens,
        cacheWrite1hInputTokens: reported.turnUsage?.length
          ? sumOneHourCacheWrites(reported.turnUsage)
          : oneHourWritesOf(
              cacheCreationInputTokens,
              reported.cacheWrite1hInputTokens,
              basis.cacheTtl ?? DEFAULT_PROMPT_CACHE_TTL
            ),
        ...(pricedAt ? { pricedAt } : {}),
        ...estimate,
      }
    : {
        modelInfo: basis.modelInfo,
        inputTokens: basis.inputTokens,
        outputTokens,
        ...(pricedAt ? { pricedAt } : {}),
        ...estimate,
      };
}

function usageCostUsd(usage: ReservationUsage, pricedModel: ModelInfo): number {
  return getTextModelCost(
    pricedModel,
    usage.inputTokens,
    usage.outputTokens,
    usage.cacheReadInputTokens ?? 0,
    usage.cacheCreationInputTokens ?? 0,
    undefined,
    usage.cacheWrite1hInputTokens ?? 0,
    usage.pricedAt
  );
}

/**
 * The billable usage of a Research-mode turn: each configuration's reported counts, else the turn's
 * input estimate plus its streamed characters for one that was cut short. A configuration that
 * streamed nothing and reported nothing never reached a billable state and costs nothing.
 */
export function researchModeUsages(
  results: ResearchModeResult[],
  models: ModelInfo[],
  inputTokens: number
): ReservationUsage[] {
  return results.flatMap(result => {
    const ledgerModelInfo = models.find(m => m.id === result.model);
    const modelInfo = result.runModel ? models.find(m => m.id === result.runModel) : ledgerModelInfo;
    const reported = result.completionInfo;
    if (!modelInfo || !ledgerModelInfo || (!reported && !result.streamedChars)) return [];
    const streamedEstimate = estimateStreamedOutputTokens(result.streamedChars, modelInfo.id);
    return [
      {
        modelInfo,
        ledgerModelInfo,
        inputTokens: reported?.inputTokens || inputTokens,
        // A failed run's last report can predate output it streamed afterwards (e.g. a timed-out stream
        // that never stopped), so it is only a floor.
        outputTokens: result.success
          ? reported?.outputTokens || streamedEstimate
          : Math.max(reported?.outputTokens ?? 0, streamedEstimate),
      },
    ];
  });
}

/** Its own reply slot, like the other notices, so it is saved with the turn. */
function appendChargedEmptyTurnNotice(quest: IChatHistoryItemDocument): void {
  if (!quest.creditsUsed) return;
  const notice = chargedEmptyTurnNotice(quest.creditsUsed, quest.status === 'stopped');
  quest.replies = [...(quest.replies ?? []), `\n\n${notice}`];
  quest.reply = quest.replies.map(slot => visibleReplyText(slot)).join('');
}

export { sentMaxTokensFor } from '@bike4mind/llm-adapters/model-sizing';

/** Someone ended the turn, as opposed to our time budget, a provider or a refusal. */
const REQUESTED_STOPS: ReadonlySet<TurnStopCause> = new Set(['user_stop', 'api_stop', 'voice_cancel']);

function stopCauseForError(error: unknown): TurnStopCause {
  if (
    resolveQuestErrorCode(error) ||
    error instanceof InsufficientCreditsError ||
    error instanceof AiAccessRefusedError ||
    error instanceof FlaggedContentError ||
    error instanceof UserApiKeyRejectedError ||
    isEmptyConversationError(error) ||
    isContextOverflowError(error)
  ) {
    return 'refused';
  }
  if (!(error instanceof Error)) return 'failed';
  if (isAbortError(error) || error instanceof ResponsesStreamTruncatedError || isTruncatedStreamError(error)) {
    return 'interrupted';
  }
  return isSlowModelTimeoutError(error) ? 'timeout' : 'failed';
}

/** Absent phase = the model finished on its own; otherwise what it was doing when cut off. */
const usageProgress = ({ phase, charsShown }: ITurnDiagnostics) => ({
  endedInPhase: phase === 'finishing' ? undefined : phase,
  charsShown,
});

export class ChatCompletionProcess {
  public db: IChatCompletionServiceOptions['db'];
  public invokeCreateMemento: IChatCompletionServiceOptions['invokeCreateMemento'];
  public recallMementosV2: IChatCompletionServiceOptions['recallMementosV2'];
  private adminAssistantBudget: IChatCompletionServiceOptions['adminAssistantBudget'];
  private cheapLane: IChatCompletionServiceOptions['cheapLane'];
  private grantedModelId: string | undefined;
  public spaceReach: IChatCompletionServiceOptions['spaceReach'];
  public recallLakeMemory: IChatCompletionServiceOptions['recallLakeMemory'];
  public loadSystemPromptById: IChatCompletionServiceOptions['loadSystemPromptById'];
  public logger: Logger;
  public user: IUserDocument;
  public logEvent: IChatCompletionServiceOptions['logEvent'];
  public queue: IChatCompletionServiceOptions['queue'];
  public autoNameSession: IChatCompletionServiceOptions['autoNameSession'];
  public notifyModerationEscalation: IChatCompletionServiceOptions['notifyModerationEscalation'];
  public summarizeSession: IChatCompletionServiceOptions['summarizeSession'];
  public contextSummarizeSession: IChatCompletionServiceOptions['contextSummarizeSession'];
  public slackWebhookUrl: string;
  public features: Map<featureNames, ChatCompletionFeature>;
  public userAbility: MongoAbility | null = null;
  public sessionId: string;
  /**
   * Caller's resolved entitlement keys, populated lazily/once by resolveEntitlementKeys()
   * from the injected getEntitlements. Read by retrieval to gate entitlement-scoped lakes.
   * NEVER set from cached static options - it is a per-request, per-user value.
   */
  public entitlementKeys: string[] = [];
  /**
   * True when everything attached to this session is a PERSONAL file - nothing that belongs to a
   * data lake the caller can reach. The signal for "this notebook is about its own uploads, not the
   * curated library", read by KnowledgeRetrievalFeature to skip forced retrieval.
   *
   * Keyed on lake MEMBERSHIP rather than on `retrievalTags` being empty, which is the weaker test it
   * replaced: attaching a lake file to an EXISTING session goes through sessionService.update, which
   * derives no tags (only create does), so an empty tag list cannot distinguish a personal upload
   * from a lake file-click and the weaker test would cut lake browsing off from its own lake.
   * Monotone by construction - it can only ever withhold retrieval from a session where nothing
   * attached belongs to any reachable lake.
   *
   * Defaults false so an unresolvable lake lookup keeps today's behavior instead of silently
   * suppressing retrieval (fail toward grounding, mirroring the tool-offer gate below).
   */
  public personalCorpusOnly = false;

  /**
   * The vector space this turn's CORPUS is in, and the credential (if any) that was missing when
   * that was resolved. Set once per turn at the credential-table seam in `process()`; read by
   * KnowledgeRetrievalFeature, which must NOT re-derive either value from the EmbeddingRuntime (see
   * the note at the seam for the three states an empty factory config conflates).
   *
   * Deliberately NOT "the model this turn embeds with": a caller may name an `embeddingModel` on
   * the request, and that parameter moves the QUERY embedder without moving the corpus or the
   * knowledge tool, which resolves from `defaultEmbeddingModel` alone. Readers here are comparing
   * against stored chunk labels, so the corpus is the basis they want - see the seam.
   *
   * `missing: null` is the only state that means "ready to embed": a non-null value means this turn
   * holds no usable credential for `model` AND the resolver declined to substitute a keyless one,
   * so the loud missing-credential error is still the right answer.
   *
   * Undefined before the seam runs, which readers must treat as "not resolved yet" rather than as
   * any particular model - defaulting it to the stage-neutral advertised model is what would let a
   * keyless stage compare its Bedrock-stamped corpus against ada-002 and call every file foreign.
   *
   * `requested` is what the seam was ASKED for, kept so a reader can tell a substitution from a
   * deliberate choice. `model === requested` means no substitution happened, however keyless the
   * provider looks: a caller (or an admin) may name a Bedrock model outright on a fully keyed
   * stage, and reading that as "this deployment is keyless" would override the configured model
   * with itself at best, and with the wrong vector space at worst.
   *
   * `configured` is false when `defaultEmbeddingModel` was unset or named an unregistered model and
   * the seam fell back to the env default. The seam needs SOME model to build a factory with, but a
   * reader whose job is to agree with `search_knowledge_base` must decline in that state, because
   * the tool does not share this fallback: an unusable setting makes it abandon the semantic arm
   * outright and answer from keyword search (knowledgeBaseSearch/index.ts), so a doc deferred on an
   * env-derived match is deferred to a search that cannot vector-match it.
   */
  public embeddingBinding?: {
    requested: SupportedEmbeddingModel;
    model: SupportedEmbeddingModel;
    missing: EmbeddingCredential | null;
    configured: boolean;
  };

  /** This turn's verbatim history window as the user typed it, oldest first; forced retrieval reads follow-ups with it. */
  public priorUserPrompts?: string[];

  private getEntitlements: IChatCompletionServiceOptions['getEntitlements'];

  /** Best-effort: a failed record is logged and never fails the turn. */
  private async recordLimitEvent(
    logger: Logger,
    kind: LimitEventRecord['kind'],
    model: string | undefined,
    details: LimitEventRecord['details']
  ): Promise<void> {
    try {
      await this.db.recordLimitEvent({ userId: this.user.id, kind, model, details });
    } catch (error) {
      logger.warn('[USER_LIMIT_EVENT] failed to record', { kind, error });
    }
  }

  /**
   * A settlement shortfall, on the user's own timeline only: an org or agent pool's balance is not
   * the member's. Not awaited, so a slow timeline write never sits between the balance move and the
   * ledger rows that record it.
   */
  private recordSettlementEvent(
    logger: Logger,
    ownerType: CreditHolderType,
    kind: 'balance_debt' | 'debt_written_off',
    model: string | undefined,
    details: LimitEventRecord['details']
  ): void {
    if (ownerType !== CreditHolderType.User) return;
    void this.recordLimitEvent(logger, kind, model, details);
  }
  private getThinkingVisibility: IChatCompletionServiceOptions['getThinkingVisibility'];
  private thinkingVisibilityPromise?: Promise<ThinkingVisibility>;
  /** Reasoning characters kept out of the current attempt's replies, still billed on an abort. */
  private withheldReasoningChars = 0;
  /** Set once the turn's model resolves; gates the deprecated remap and every fallback hop. */
  private modelAdmission?: ModelAdmission;
  private entitlementsResolved = false;
  /**
   * Set only in `resolveEntitlementKeys()`'s catch branch and reported back through that method's
   * own return value, so no caller can take the keys without also being handed this - see
   * `DataLakeAccessContext.entitlementKeysResolved` for the "THREW vs. legitimately empty"
   * distinction it carries (#3155).
   *
   * NOT the same axis as `entitlementsResolved` above (review: the two names read as near-synonyms
   * but answer different questions) - that one means "an attempt has been made this process, so the
   * memo is populated" and is `true` in BOTH the success and the failure branch of
   * `resolveEntitlementKeys()`. This one means "that attempt actually succeeded." Never read
   * `entitlementsResolved: true` as proof the keys are trustworthy - check this field instead.
   */
  private entitlementResolutionFailed = false;
  /**
   * Single-flight guard for `resolveEntitlementKeys()` (review, #3155): the resolution check
   * (`entitlementsResolved`) only flips to `true` AFTER the `await`, so two callers racing before
   * it settles previously both re-entered the try/catch and both wrote the shared
   * `entitlementKeys`/`entitlementResolutionFailed` fields - whichever settled LAST won, so a
   * failure racing behind a success could overwrite healthy keys with the fail-safe `[]` and
   * suppress a healthy turn's telemetry. Caching the in-flight PROMISE (set synchronously, before
   * any `await`) closes the window: every racing caller awaits the same one settlement.
   */
  private entitlementKeysPromise?: Promise<EntitlementResolution>;
  /**
   * Per-turn memo for the caller's resolved data-lake access. Shared by the tool-offer check
   * (userHasAccessibleKnowledgeLake), the corpus inline-defer plan (resolveCorpusInlinePlan) and
   * the retrieval seed's `lakeScope`, so none of them can disagree - it is the SAME access the
   * knowledge tool resolves with.
   */
  private accessibleDataLakeAccessMemo: ResolvedLakeAccessSetWithAdmissions | undefined;
  /**
   * Per-turn memo for the ATTACHMENT scope - the same resolution as
   * `accessibleDataLakeAccessMemo` above but with DRAFT lakes included, as browse includes them.
   * Kept separate rather than widening that one: it feeds the tool-offer gate, the inline-defer
   * plan and the retrieval seed's `lakeScope`, and an unpublished lake must not become ground truth
   * for a question the user never pointed at. Resolved lazily off the SAME `DataLakeAccessContext`
   * object, so the second pass re-runs one lake query and re-uses that turn's
   * membership/grant/supersession snapshot rather than taking a second, possibly divergent one.
   */
  private attachmentDataLakeAccessMemo: ResolvedLakeAccessSetWithAdmissions | undefined;
  /**
   * The SAME `DataLakeAccessContext` object for the whole turn (#3055), so every call into
   * `getDynamicDataLakeTags.ts`'s per-turn memos (membershipOrgIdsForTurn, grantedLakeReachForTurn,
   * supersededOwnLakeIdsForTurn - see scopedAsyncMemo's WeakMap-on-identity doc) shares one
   * membership/grant/supersession snapshot. A second call site building its own object literal with
   * the same field VALUES still misses every one of those memos on object IDENTITY, forcing a second
   * read that can observe a different snapshot (e.g. a grant revoked between the two reads) and
   * disagree with the first about what this caller can reach.
   */
  private dataLakeAccessContextMemo: MeasurableDataLakeAccessContext | undefined;
  /** Single-flight memo for `resolveFollowedLakeIds()`, so every surface in the turn sees one follow set. */
  private followedLakeIdsPromise?: Promise<string[] | undefined>;
  /**
   * This turn's VETTED `session.preauthorizedLakeIds` (see vetPreauthorizedLakeIds), captured on a
   * field because `getAccessibleDataLakeAccess` is a session-less private method and its consumers
   * - the attachment classifier, the tool-offer gate, the inline-defer plan - all read its memo.
   * Undefined means no admission this turn, which makes the widening a no-op.
   */
  private turnPreauthorizedLakeIds: string[] | undefined;
  /**
   * Per-turn memo for the session's attached-knowledge file docs (`session.knowledgeIds`), shared
   * by the tool-offer gate (`hasAttachedKnowledge`, see `process()`) and `resolveCorpusInlinePlan`
   * so the turn pays for this DB read at most once. `null` means the lookup failed this turn (see
   * `getAttachedKnowledgeFiles`), distinct from `[]` (looked up, none accessible).
   */
  private attachedKnowledgeFilesMemo: IFabFileDocument[] | null | undefined;
  private storage: IChatCompletionServiceOptions['storage'];
  private imageGenerateStorage: IChatCompletionServiceOptions['imageGenerateStorage'];
  private audioToolJobs: IChatCompletionServiceOptions['audioToolJobs'];
  private imageProcessorLambdaName?: string;
  private wsHttpsUrl: string;
  private abilityGetter: IChatCompletionServiceOptions['abilityGetter'];
  private workspaceDeniedTools: IChatCompletionServiceOptions['workspaceDeniedTools'];
  private workspaceSessionSettings: IChatCompletionServiceOptions['workspaceSessionSettings'];
  private coreTutorialTurns: IChatCompletionServiceOptions['coreTutorialTurns'];
  private getScopeFilter: IChatCompletionServiceOptions['getScopeFilter'];
  private getMcpClient: IChatCompletionServiceOptions['getMcpClient'];
  private customMcp: IChatCompletionServiceOptions['customMcp'];
  private customMcpDeadline: IChatCompletionServiceOptions['customMcpDeadline'];
  private statusManager: StatusManager | null = null;
  private systemFilesCache: Map<string, [string[], string[]]> | null = null;
  private abortControllers: Map<string, AbortController> | null = null;
  private tokenizer: ITokenizer;
  private cacheRepository?: IChatCompletionServiceOptions['cacheRepository'];
  // Set for a restricted-tier turn that runs a substitute; ledger rows the user can read name the requested model.
  // substituteIds: every id that served this turn as a substitute, so ledger rows stay mapped after a hop.
  private shadowSubstitution: { requested: ModelInfo; actual: ModelInfo; substituteIds: Set<string> } | null = null;
  private publishTelemetryAlert?: IChatCompletionServiceOptions['publishTelemetryAlert'];
  private telemetryHmacSecret?: string;
  private imageUrlSigningSecret?: string;
  private gpcSignalDetected: boolean = false;
  private _bedrockSvc: Map<string, BedrockGuardrailsService> = new Map();
  private onReplyStream?: IChatCompletionServiceOptions['onReplyStream'];
  private onToolPreamble?: IChatCompletionServiceOptions['onToolPreamble'];
  private onStatusUpdate?: IChatCompletionServiceOptions['onStatusUpdate'];
  private injectedClientMessageSender?: IChatCompletionServiceOptions['clientMessageSender'];
  private decide?: IChatCompletionServiceOptions['decide'];
  public onFeatureUsed?: IChatCompletionServiceOptions['onFeatureUsed'];
  private resolveSlackAssistant?: IChatCompletionServiceOptions['resolveSlackAssistant'];
  private verbose: boolean = false;
  // Per-name queue of each tool call's reserved credits, in call order (see
  // ToolBuilder.reserveToolCredits). Settled per-call below so a tool invoked more
  // than once in a turn bills the sum of every call.
  private toolCreditsMap: Map<string, number[]> = new Map();
  // Distinct models that charged tool credits this turn (see ToolBuilder.reserveToolCredits).
  // The quest writes ONE aggregate tool_usage ledger row, so it can only name a model
  // honestly when this holds exactly one - see the settlement block below.
  private toolCreditModels: Set<string> = new Set();
  private subagentTelemetryData: SubagentTelemetryData[] = [];
  // Credit reservation tracking (pre-reserve/reconcile pattern)
  private reservedCredits: number = 0;
  // Who the reservation was held against; settlement, refund and ledger rows bill the same payer.
  private reservedPayer: ChatPayer | null = null;
  private providerCallStarted = false;
  // Read with the hold, so a turn is judged by the settings it started under.
  private unchargedAllowances: UnchargedTurnAllowances = {
    paid: 0,
    free: 0,
    newAccount: 0,
    sharedEstablished: 0,
    sharedNewAccounts: 0,
  };
  private reservedCreditHolder: ICreditHolder | null = null;
  // Caps what the turn may spend at its hold plus the balance plus the overdraft allowance; null
  // while credits are not enforced and on Research mode turns (see chatCreditCap.ts).
  private turnCreditLimiter: TurnCreditLimiter | null = null;
  // The UserApiKey that authenticated the current turn (parsedBody.apiKeyId), stamped on its ledger rows.
  private turnApiKeyId: string | undefined;
  /** The turn's QuestStartBodySchema.publicLakeScope, read by resolveFollowedLakeIds. */
  private turnPublicLakeScope: PublicLakeScope | undefined;
  private turnProjectId: string | undefined;
  // What the reservation was priced on: a turn that ends on a thrown abort settles the tokens it
  // streamed against it (settleAbortedReservation) instead of refunding the whole hold.
  private reservationBasis: ReservationBasis | null = null;
  // The turn's meter for thinking no reported usage covers. Not fed by Research mode, whose
  // configurations run side by side.
  private thinkingMeter: ThinkingMeter | null = null;

  // Phase 2: Tool state management
  private toolCacheManager: ToolCacheManager;
  private toolValidator: ToolValidator;

  constructor(options: IChatCompletionServiceOptions) {
    this.db = options.db;
    this.invokeCreateMemento = options.invokeCreateMemento;
    this.recallMementosV2 = options.recallMementosV2;
    this.adminAssistantBudget = options.adminAssistantBudget;
    this.cheapLane = options.cheapLane;
    this.grantedModelId = options.grantedModelId;
    this.spaceReach = options.spaceReach;
    this.recallLakeMemory = options.recallLakeMemory;
    this.loadSystemPromptById = options.loadSystemPromptById;
    this.storage = options.storage;
    this.imageGenerateStorage = options.imageGenerateStorage;
    this.audioToolJobs = options.audioToolJobs;
    this.imageProcessorLambdaName = options.imageProcessorLambdaName;
    this.logger = options.logger;
    this.user = options.user;
    this.logEvent = options.logEvent;
    this.queue = options.queue;
    this.autoNameSession = options.autoNameSession;
    this.notifyModerationEscalation = options.notifyModerationEscalation;
    this.summarizeSession = options.summarizeSession;
    this.contextSummarizeSession = options.contextSummarizeSession;
    this.wsHttpsUrl = options.wsHttpsUrl;
    this.abilityGetter = options.abilityGetter;
    this.workspaceDeniedTools = options.workspaceDeniedTools;
    this.workspaceSessionSettings = options.workspaceSessionSettings;
    this.coreTutorialTurns = options.coreTutorialTurns;
    this.getScopeFilter = options.getScopeFilter;
    this.getEntitlements = options.getEntitlements;
    this.getThinkingVisibility = options.getThinkingVisibility;
    this.getMcpClient = options.getMcpClient;
    this.customMcp = options.customMcp;
    this.customMcpDeadline = options.customMcpDeadline;
    this.features = options.features || new Map<featureNames, ChatCompletionFeature>();
    this.tokenizer = options.tokenizer;
    this.slackWebhookUrl = options.slackWebhookUrl;
    this.sessionId = options.sessionId;
    this.cacheRepository = options.cacheRepository;
    this.publishTelemetryAlert = options.publishTelemetryAlert;
    this.telemetryHmacSecret = options.telemetryHmacSecret;
    this.imageUrlSigningSecret = options.imageUrlSigningSecret;
    this.gpcSignalDetected = options.gpcSignalDetected ?? false;
    this.onReplyStream = options.onReplyStream;
    this.onToolPreamble = options.onToolPreamble;
    this.onStatusUpdate = options.onStatusUpdate;
    this.injectedClientMessageSender = options.clientMessageSender;
    this.decide = options.decide;
    this.onFeatureUsed = options.onFeatureUsed;
    this.resolveSlackAssistant = options.resolveSlackAssistant;
    this.statusManager = null;
    this.userAbility = null;
    this.systemFilesCache = null;
    this.abortControllers = null;
    this.toolCacheManager = new ToolCacheManager(this.logger);
    this.toolValidator = new ToolValidator(this.logger, this.toolCacheManager);
  }

  /**
   * Resolve the caller's entitlement keys once per process via the injected getEntitlements,
   * memoizing the result (an empty list is a valid, memoizable result). Both the forced
   * retrieval feature and the tool path read these keys to gate entitlement-scoped lakes.
   * No injection => empty keys => tag-only matching (the neutral default).
   *
   * SINGLE-FLIGHT (review, #3155): `entitlementKeysPromise` is cached synchronously, before the
   * first `await`, so two callers racing before resolution settles converge on the SAME promise
   * instead of each running the try/catch independently - see that field's own doc for the race
   * this closes.
   *
   * Returns the keys AND whether they are the caller's real ones, as one value: this method is the
   * only place the fail-safe `[]` is produced, so handing the two back separately is what let a
   * lake-access context carry degraded keys without the signal that says so.
   */
  public async resolveEntitlementKeys(): Promise<EntitlementResolution> {
    if (this.entitlementsResolved) return this.entitlementResolution();
    if (!this.entitlementKeysPromise) {
      this.entitlementKeysPromise = (async () => {
        try {
          this.entitlementKeys = (await this.getEntitlements?.(this.user)) ?? [];
        } catch (err) {
          // Fail-safe: an entitlement-resolution failure (e.g. a subscription DB read error)
          // must NEVER break the chat turn. Degrade to tag-only matching - exactly the pre-Q3b
          // behavior. Entitlement-gated lakes (libonc) fail closed; tag-gated lakes (Opti)
          // and the entire main-app chat path are unaffected. This is what keeps wiring
          // getEntitlements into the shared chat defaults a non-regression for every surface.
          this.logger.warn(
            `Entitlement resolution failed; falling back to tag-only lake access: ${(err as Error)?.message}`
          );
          this.entitlementKeys = [];
          this.entitlementResolutionFailed = true;
        }
        this.entitlementsResolved = true;
        return this.entitlementResolution();
      })();
    }
    return this.entitlementKeysPromise;
  }

  /** The caller's thinking visibility, resolved once per process. */
  public resolveThinkingVisibility(): Promise<ThinkingVisibility> {
    this.thinkingVisibilityPromise ??= (async (): Promise<ThinkingVisibility> => {
      if (!this.getThinkingVisibility) return 'raw';
      try {
        return await this.getThinkingVisibility(this.user);
      } catch (err) {
        this.logger.warn(`Thinking visibility resolution failed; using the free level: ${(err as Error)?.message}`);
        return fallbackThinkingVisibility({ adminSettings: this.db.adminSettings });
      }
    })();
    return this.thinkingVisibilityPromise;
  }

  /**
   * The caller's followed lake ids for this turn, or undefined while EnableLakeFollow is off (see
   * resolveFollowedLakeIds). Read by every ambient lake surface: the knowledge tools, forced
   * retrieval, the lake-memory card and the promptMeta lake-scope seed. Undefined too when the turn's
   * `publicLakeScope` is `all` (an API-key caller that did not ask for `public_lakes: 'followed'`).
   */
  public resolveFollowedLakeIds(): Promise<string[] | undefined> {
    if (this.turnPublicLakeScope === 'all') return Promise.resolve(undefined);
    this.followedLakeIdsPromise ??= resolveFollowedLakeIds(this.db, this.user?.id, this.logger);
    return this.followedLakeIdsPromise;
  }

  private entitlementResolution(): EntitlementResolution {
    return { keys: this.entitlementKeys, resolved: !this.entitlementResolutionFailed };
  }

  /**
   * Coarse offering signal: can the caller retrieve from at least one data lake - their own,
   * their org's, OR a shared/entitlement-gated lake they hold the gate for? Uses `dataLakeTags`
   * from the shared access resolver, which is ALREADY access-filtered (tag / entitlement /
   * ownership), so a shared lake only counts for a user who can actually reach it - offering the
   * search tool to entitled users is the intent. Memoized per turn (the DB lookup runs at most once).
   *
   * Offering-only and low-stakes: the knowledge tool re-resolves the authoritative retrieval
   * scope fresh at execution (never cached), so a FALSE POSITIVE here can only offer a tool that
   * returns nothing. A true positive does change what the model can pull into context, but only
   * from lakes the caller was already authorized to read - this signal never widens that set.
   */
  public async userHasAccessibleKnowledgeLake(): Promise<boolean> {
    return (await this.getAccessibleDataLakeAccess()).dataLakeTags.length > 0;
  }

  /**
   * This turn's Slack backend, or null. Never rejects: a failed lookup costs the Slack tools for
   * this turn, not the turn itself.
   */
  private async resolveTurnSlackAssistant(
    authOrigin: AuthOrigin,
    logger: Logger
  ): Promise<SlackAssistantBackend | null> {
    if (!this.resolveSlackAssistant || authOrigin !== 'session') return null;
    try {
      return await this.resolveSlackAssistant({
        userId: this.user.id,
        authOrigin,
        slackUserId: this.user.slackSettings?.slackUserId,
      });
    } catch (error) {
      logger.warn('[SlackAssistant] Could not resolve the Slack link; Slack tools are off for this turn', {
        error: error instanceof Error ? error.name : 'unknown',
      });
      return null;
    }
  }

  /**
   * The one `DataLakeAccessContext` object for the turn (#3055) - built once, reused by every
   * caller that needs to share `getDynamicDataLakeTags.ts`'s per-turn memos with
   * `getAccessibleDataLakeAccess`'s own resolution. See `dataLakeAccessContextMemo`'s doc for why
   * identity, not field equality, is what those memos key on.
   */
  private async getDataLakeAccessContext(): Promise<MeasurableDataLakeAccessContext> {
    if (this.dataLakeAccessContextMemo === undefined) {
      const { keys: entitlementKeys, resolved } = await this.resolveEntitlementKeys();
      this.dataLakeAccessContextMemo = {
        db: this.db,
        user: this.user,
        entitlementKeys,
        // #3155: lets the exclusion-telemetry count tell a legitimately empty entitlement list
        // apart from a failed lookup - see `entitlementResolutionFailed`'s own doc.
        entitlementKeysResolved: resolved,
        // The one caller that reads the account-wide count (the retrieval summary's excludedLakes).
        measureExcludedByAccessCount: true,
        // Without this, a countGateExcludedLakes failure warns into a void: the resolver
        // swallows it internally (never throws), so this call's own try/catch never sees it.
        logger: this.logger,
      };
    }
    return this.dataLakeAccessContextMemo;
  }

  /**
   * The caller's resolved data-lake access (owned + org + shared/entitlement-gated lakes they can
   * reach), memoized per turn. This is the SAME resolver the knowledge tool executes with, so the
   * tool-offer and the inline-defer decisions can never disagree. Fail-safe: any error degrades to
   * empty access (treated as "no lake"), never breaks the turn.
   */
  private async getAccessibleDataLakeAccess(): Promise<ResolvedLakeAccessSetWithAdmissions> {
    this.accessibleDataLakeAccessMemo ??= await this.resolveDataLakeAccess({});
    return this.accessibleDataLakeAccessMemo;
  }

  /**
   * The same resolution with DRAFT lakes included - the ATTACHMENT scope. Separate memo,
   * separate query, deliberately: see `attachmentDataLakeAccessMemo`. Lazy, so a turn with no
   * attachments never pays for it.
   */
  private async getAttachmentDataLakeAccess(): Promise<ResolvedLakeAccessSetWithAdmissions> {
    this.attachmentDataLakeAccessMemo ??= await this.resolveDataLakeAccess({ includeDraftLakes: true });
    return this.attachmentDataLakeAccessMemo;
  }

  /**
   * The body both memos above share, so retrieval and attachment can differ ONLY by the status set
   * they admit - never by the union, the fail direction, or the context they resolve against.
   */
  private async resolveDataLakeAccess(
    opts: GetDynamicDataLakeAccessOptions
  ): Promise<ResolvedLakeAccessSetWithAdmissions> {
    try {
      const resolved = await getDynamicDataLakeAccess(await this.getDataLakeAccessContext(), opts);
      // Same union the retrieval and tool doors run, so all three agree on what this session can
      // reach; it re-derives the manage gate per call, so a revoked maintainer's memo comes back
      // un-widened exactly as it would have before the admission.
      return await unionPreauthorizedLakeAccess(resolved, this.turnPreauthorizedLakeIds, this.user.id, this.db);
    } catch (err) {
      this.logger.warn(
        `[dataLakes] accessible-lake resolution failed; treating as no lake: ${(err as Error)?.message}`
      );
      return {
        dataLakeTags: [],
        dataLakeTagPrefixes: [],
        scopedTagPrefixes: [],
        lakes: [],
        // excludedByAccessCount omitted, not 0: resolution failed outright, so whether access
        // shaped anything is unknown, not "nothing was excluded" (#3055).
        admittedPreauthorizedTags: new Set(),
      };
    }
  }

  /**
   * How many of `ids` are reachable AS LAKE CONTENT by this caller.
   *
   * Deliberately a second read rather than reusing `getAttachedKnowledgeFiles`: that method now also
   * carries a lake arm (see `attachmentLakeAccess`), but it answers a different question - ownership-
   * OR-lake reachability - while this one asks whether the file is lake content AT ALL. A file that
   * resolves through `getAttachedKnowledgeFiles` might have matched purely on ownership, so its
   * success can't tell "personal" from "lake"; running LAKE-ONLY here is what can.
   *
   * Runs LAKE-ONLY: `restrictToDataLake` makes buildOwnershipConditions start from no ownership
   * arms at all (fabFileSearchQuery: `restrictToDataLake ? [] : [...baseAccess]`), so only the lake
   * tag/prefix arms select. That is narrower than an ownership-OR-lake read and is what we want -
   * the question is "is this file lake content", not "can the caller read it by any route".
   * `restrictToFileIds` bounds it to the requested ids. Returns `null` when it cannot
   * tell, which callers must treat as "cannot judge".
   *
   * Deliberately RETRIEVAL-scoped (active lakes only), not the draft-inclusive
   * `getAttachmentDataLakeAccess`: a draft-lake attachment is inlined, but retrieval cannot reach
   * its lake, so it must not count as lake content here - that keeps the corpus personal.
   */
  private async countLakeReachableAttachments(ids: string[]): Promise<number | null> {
    if (ids.length === 0) return 0;
    try {
      const access = await this.getAccessibleDataLakeAccess();
      if (access.dataLakeTags.length === 0) return null;
      const lakeMemberships = lakeMembershipsFrom(access.lakes);
      warnIfManyLakeMemberships(lakeMemberships, this.logger, 'countLakeReachableAttachments');
      const res = await this.db.fabfiles!.search(
        this.user.id,
        '',
        { tags: [], shared: false, restrictToFileIds: ids },
        { page: 1, limit: ids.length },
        { by: 'fileName', direction: 'asc' },
        {
          textSearch: false,
          includeShared: true,
          userGroups: this.user.groups || [],
          dataLakeTags: access.dataLakeTags,
          dataLakeTagPrefixes: access.dataLakeTagPrefixes,
          // Anchored to each lake's CREATOR rather than the caller (#2243): a creator-owned
          // prefix-only member now counts as lake-reachable for every member, not only its
          // creator. The one call site in the repo where this swap changes what matches at all,
          // because restrictToDataLake drops the broad owner/shared arms. BOTH directions fire
          // here, for different callers:
          //   NARROWS for everyone - the caller's own file carrying a merely colliding prefix no
          //   longer counts, since the arm now requires the lake creator's userId.
          //   WIDENS only where the attachment is readable by a route buildOwnershipConditions'
          //   baseAccess lacks: `isGlobalRead` is in the CASL FabFile read scope (ability.ts) but
          //   NOT in baseAccess. `getAttachedKnowledgeFiles` now also carries a lake arm (see
          //   `attachmentLakeAccess`), so a lake reader attaching lake files they do not own now
          //   resolves fully there too - resolvePersonalCorpusOnly's full-resolution guard
          //   (`resolvePersonalCorpusOnly.ts:62`) passes, and this count IS reached for exactly that
          //   caller. It is what correctly classifies the corpus as non-personal: the residual
          //   affected set is a lake reader attaching lake files in a session that is neither
          //   lake-scoped nor in `retrieve` mode.
          lakeMemberships,
          restrictToDataLake: true,
          excludeContent: true,
        }
      );
      return res.data.length;
    } catch (err) {
      this.logger.warn(
        `[knowledge] lake-reachability check failed; treating the corpus as unclassifiable: ${(err as Error)?.message}`
      );
      return null;
    }
  }

  /**
   * The lake arms the attachment door adds to its CASL scope.
   *
   * Owner-wide and deliberately NOT narrowed to `session.retrievalTags`: unlike every retrieval
   * surface (which narrows via `narrowLakeAccessToSession`), the caller here named the file ids
   * explicitly, and narrowing would turn an explicit request into a silent refusal.
   *
   * `lakeMembershipsFrom` must stay the source for `lakeMemberships` - it allow-lists
   * `kind === 'owned'`, and an unanchored registry prefix arm sitting beside other lakes' arms in
   * one `$or` is the cross-tenant promotion the SCOPED/OPEN split forbids. Registry lakes are
   * covered by `dataLakeTagPrefixes` instead. Never construct `lakeMemberships` any other way here.
   *
   * Fail direction is inherited from `resolveDataLakeAccess`, which catches its own failures
   * and returns an empty access set - so a lake-resolution outage degrades to today's
   * ownership-only behaviour. Never widen on error.
   *
   * Resolved through `getAttachmentDataLakeAccess`, NOT the retrieval memo: browse admits a
   * DRAFT lake's file to the workbench, so re-authorizing that same named file against an
   * active-only lake set would be narrower than the door that admitted it. The retrieval memo stays
   * active-only - the two are separate on purpose, and the three attachment doors
   * (`resolveAttachmentLakeAccess`, `createAttachmentLakeAccess`, this one) must stay in step.
   */
  private async attachmentLakeAccess(): Promise<AttachmentLakeAccess> {
    return this.toAttachmentLakeAccess(await this.getAttachmentDataLakeAccess(), 'attachment-resolution');
  }

  private toAttachmentLakeAccess(access: ResolvedLakeAccessSetWithAdmissions, site: string): AttachmentLakeAccess {
    const lakeMemberships = lakeMembershipsFrom(access.lakes);
    warnIfManyLakeMemberships(lakeMemberships, this.logger, site);
    return {
      lakeMemberships,
      dataLakeTags: access.dataLakeTags,
      dataLakeTagPrefixes: access.dataLakeTagPrefixes,
    };
  }

  /**
   * The subset of `attachedFiles` the knowledge tools can actually READ, for the tool-offer gate.
   *
   * `attachedFiles` came through the draft-inclusive attachment scope, but the tools search through
   * the active-only retrieval scope, so a file reachable only through a DRAFT lake is inlined yet
   * unreturnable by the tool. Counting it would offer a tool that can only reply empty - the
   * "I cannot access this file" pattern `hasAttachedKnowledge` exists to prevent.
   *
   * Re-reads only when the attachment scope reaches a lake the retrieval scope does not; otherwise
   * the two reads are identical and `attachedFiles` is returned as-is. `null` in or on a failed
   * re-read means "cannot tell", which the gate treats as offer (fail open), as it already does.
   */
  private async getToolReadableAttachedFiles(
    attachedFiles: IFabFileDocument[] | null
  ): Promise<IFabFileDocument[] | null> {
    if (attachedFiles === null || attachedFiles.length === 0) return attachedFiles;
    const retrieval = await this.getAccessibleDataLakeAccess();
    const attachment = await this.getAttachmentDataLakeAccess();
    const retrievalLakeIds = new Set(retrieval.lakes.map(l => l.id));
    if (attachment.lakes.every(l => retrievalLakeIds.has(l.id))) return attachedFiles;
    try {
      const scope = this.getScopeFilter(this.user, Permission.read, 'FabFile');
      return await this.db.fabfiles.getAccessibleFiles(
        attachedFiles.map(f => f.id),
        scope,
        this.toAttachmentLakeAccess(retrieval, 'attachment-offer-gate')
      );
    } catch (err) {
      this.logger.warn(
        `[knowledge] tool-readable attachment check failed; treating attached knowledge as indexed (fail open): ${(err as Error)?.message}`
      );
      return null;
    }
  }

  /**
   * The session's attached-knowledge file docs (`session.knowledgeIds`), memoized per turn.
   * Returns `null` on a lookup failure rather than throwing - callers decide their own fail
   * direction (the tool-offer gate fails toward offering; `resolveCorpusInlinePlan` fails toward
   * keeping content inline), so this method must not force one on them.
   * The memo is NOT keyed on `ids` - every caller within a turn must pass `session.knowledgeIds`
   * (both call sites do); a future caller passing a different subset would silently get the
   * first call's cached result instead of its own.
   */
  private async getAttachedKnowledgeFiles(ids: string[]): Promise<IFabFileDocument[] | null> {
    if (this.attachedKnowledgeFilesMemo === undefined) {
      try {
        const scope = this.getScopeFilter(this.user, Permission.read, 'FabFile');
        const lakeAccess = await this.attachmentLakeAccess();
        this.attachedKnowledgeFilesMemo = await this.db.fabfiles.getAccessibleFiles(ids, scope, lakeAccess);
      } catch (err) {
        this.logger.warn(
          `[knowledge] attached-file lookup failed; treating attached knowledge as indexed (fail open): ${(err as Error)?.message}`
        );
        this.attachedKnowledgeFilesMemo = null;
      }
    }
    return this.attachedKnowledgeFilesMemo;
  }

  /**
   * Decide which attached-knowledge documents to STOP inlining and leave to the offered
   * search_knowledge_base tool. Returns the deferred id subset plus telemetry. See
   * `shouldDeferCorpusToRetrieval` for the size rule and `CORPUS_RETRIEVAL_MIN_INLINE_TOKENS_PER_DOC`
   * for why this is off by default.
   *
   * Anti-regression is the whole design: a file is deferrable ONLY when the tool can actually reach
   * it, which for the unscoped semantic arm means an EXACT match against the caller's accessible
   * `dataLakeTags` (the ownership-independent membership branch). Prefix-only / non-lake attachments
   * are never deferred - they stay inlined, because deferring content the tool cannot fetch would
   * silently lose it. Only `sessionKnowledgeIds` are ever considered; message- and session-attached
   * fab files and system files are always inlined by the caller.
   */
  private async resolveCorpusInlinePlan(input: {
    sessionKnowledgeIds: string[];
    attachedFileTokenBudget: number;
    skipAutoOffers: boolean;
    /** `session.disabledTools` includes the knowledge-search tool - see the guard below. */
    knowledgeSearchDisabled: boolean;
    defaultAdminSettings: Record<string, string>;
    /** The SAME filter the knowledge tools are built with - see the retrievability comment below. */
    retrievalFilter: RetrievalExclusionOptions;
    /**
     * The vector space this turn's corpus is in, after the credential seam resolved it
     * (`this.embeddingBinding`). NOT the raw `defaultEmbeddingModel` setting, which is deliberately
     * stage-neutral and browser-safe: on a keyless stage the corpus is stamped with the keyless
     * model the vectorizer settled on, so comparing file labels to the raw setting marks every
     * correctly-embedded file as living in a foreign vector space. It is also NOT a caller's
     * `embeddingModel` request parameter, which never reaches `search_knowledge_base` - see the
     * seam. Undefined means the credential seam has not run, which - like a missing credential -
     * means nothing is deferrable.
     */
    embeddingBinding?: {
      requested: SupportedEmbeddingModel;
      model: SupportedEmbeddingModel;
      missing: EmbeddingCredential | null;
      configured: boolean;
    };
    /**
     * The session's resolved per-lake grounding mode (`session.corpusGroundingMode`), set at
     * create time for a lake session. Overrides the size heuristic: `inline` never defers,
     * `retrieve` always defers the retrievable subset. Absent on a non-lake session -> the
     * pre-existing size-only behavior (byte-identical to before this field existed). The
     * `EnableDataLakeGroundingMode` admin kill switch (default on) neutralizes this to the
     * size-only path globally when turned off - see the resolution below.
     */
    groundingMode?: DataLakeGroundingMode;
  }): Promise<{
    deferredKnowledgeIds: string[];
    attachedCount: number;
    retrievableCount: number;
    deferredToRetrieval: boolean;
    minInlineTokensPerDoc: number;
  }> {
    const {
      sessionKnowledgeIds,
      attachedFileTokenBudget,
      skipAutoOffers,
      knowledgeSearchDisabled,
      defaultAdminSettings,
      retrievalFilter,
      groundingMode,
    } = input;
    const attachedCount = sessionKnowledgeIds.length;

    // getSettingsValue coerces via the setting's Zod schema, so this is a number (0 by default).
    const rawThreshold = getSettingsValue('CorpusRetrievalMinInlineTokensPerDoc', defaultAdminSettings);
    const minInlineTokensPerDoc =
      typeof rawThreshold === 'number' && Number.isFinite(rawThreshold) && rawThreshold >= 0
        ? rawThreshold
        : CORPUS_RETRIEVAL_MIN_INLINE_TOKENS_PER_DOC;

    // Global rollback lever (default ON). Turning it OFF makes this path IGNORE the per-lake
    // grounding mode and fall back to pure size-only behavior (as if no mode were set), for every
    // lake at once - so an operator can revert the retrieve-by-default rollout without editing lakes
    // one settings modal at a time. This is the escape hatch the per-lake mode otherwise lacks:
    // CorpusRetrievalMinInlineTokensPerDoc at 0 ("always inline") stops being an off-switch once
    // every lake session carries `retrieve`, so 0 alone can no longer revert the behavior.
    const groundingModeEnabled = getSettingsValue('EnableDataLakeGroundingMode', defaultAdminSettings) === true;
    const mode = groundingModeEnabled ? groundingMode : undefined;

    const noDefer = {
      deferredKnowledgeIds: [] as string[],
      attachedCount,
      retrievableCount: 0,
      deferredToRetrieval: false,
      minInlineTokensPerDoc,
    };

    // Nothing attached -> nothing to defer OR strand, in any mode. Gated FIRST so the anti-strand
    // warning below never fires for a lake session that simply has no corpus - the common case, since
    // the "start chat with this lake" entry point creates the session with empty knowledgeIds.
    if (attachedCount === 0) return noDefer;

    // These two gates are MODE-INDEPENDENT: they hold even for an explicit `retrieve`, because
    // deferring to a tool that isn't there strands the corpus with no reader. When a lake WITH a
    // corpus asked for `retrieve` but the tool path is unavailable, log the anti-strand inline
    // fallback: a lake configured to retrieve silently inlining is otherwise invisible in a smoke test.
    if ((skipAutoOffers || knowledgeSearchDisabled) && mode === 'retrieve') {
      this.logger.warn(
        `[dataLakes] grounding mode 'retrieve' requested but the knowledge tool is ${
          skipAutoOffers ? 'not offered (auto-offers suppressed)' : 'disabled for this session'
        }; inlining the corpus (${attachedCount} doc(s)) to avoid stranding it.`
      );
    }
    // Whatever suppressed the offer (a promptMode, or the request field), the tool is NOT there -
    // deferring to it would strand the corpus with no reader. Symmetric with the tool-offer gate.
    if (skipAutoOffers) return noDefer;
    // Same reasoning one step further: `session.disabledTools` wins over every other tool gate
    // (including the post-build denylist pass, which runs AFTER this plan), so deferring to a
    // denied tool loses the corpus outright. Read from the session rather than the resolved tool
    // list because the list is filtered again downstream of this call.
    if (knowledgeSearchDisabled) return noDefer;
    // `inline` never defers, so skip the DB reads entirely (gate the work, not just its use).
    if (mode === 'inline') return noDefer;
    // The size feature-flag off-switch short-circuits before the reads for auto-by-size and for a
    // non-lake session (absent mode). `retrieve` deliberately does NOT short-circuit here - it
    // defers by policy, not by size, so it proceeds even when the size threshold is 0.
    if (mode !== 'retrieve' && minInlineTokensPerDoc <= 0) return noDefer;

    try {
      const access = await this.getAccessibleDataLakeAccess();
      if (access.dataLakeTags.length === 0) return noDefer; // no accessible lake -> nothing retrievable

      const accessibleTags = new Set(access.dataLakeTags);
      const files = await this.getAttachedKnowledgeFiles(sessionKnowledgeIds);
      if (files === null) return noDefer; // lookup failed -> never lose content over an optimization

      // Retrievability = tag membership AND real vector-search reachability. A lake-tagged doc is
      // deferrable only if search_knowledge_base's semantic arm can actually surface it: it must be
      // FULLY VECTORIZED (vectorizedChunkCount >= chunkCount, chunkCount > 0) AND embedded under the
      // SAME model as the query (embeddingModel agreement). A doc that is unvectorized, still
      // vectorizing, or embedded in another model's space passes the tag check but the semantic arm
      // skips it - deferring it would strand its content silently. When the query embedding model is
      // unresolvable the semantic arm cannot run at all (the tool falls back to metadata-only keyword
      // search), so nothing is deferrable. Closes the tag-only gap; #1411 hardened the retrieval-side
      // reads this now relies on. `vectorizedChunkCount >= chunkCount` is the usable-data condition.
      // MUST STAY IN SYNC with `isFabFileCitable` (packages/server-utils/src/memory/lakeSourceReachability.ts),
      // the #1440 lake-memory copy of this same "can the knowledge tool actually reach this doc"
      // predicate (fully vectorized + same embedding model + live/not-excluded). The two live in
      // different packages with no shared symbol; change one, change the other.
      // The space `search_knowledge_base` will ACTUALLY query, after the credential seam - not the
      // advertised setting, and not a caller's request parameter (the tool resolves from
      // `defaultEmbeddingModel` and nothing else, so the parameter cannot move what it reads).
      //
      // Undefined unless BOTH halves of that agreement hold, and the `sameVectorSpace` test below
      // reads undefined as "the semantic arm cannot run", so nothing is deferrable. `missing` non-
      // null means no query vector can be produced at all. `configured` false means the setting was
      // unset or unregistered and the seam fell back to the env default to have something to embed
      // with - a fallback the tool does not share, so matching a file label against it would defer
      // a doc to a search that has already abandoned its semantic arm.
      const binding = input.embeddingBinding;
      const toolVectorSpace = binding?.missing === null && binding.configured ? binding.model : undefined;
      const retrievableIds = files
        .filter(file => {
          const lakeTagged = (file.tags ?? []).some(tag => accessibleTags.has(tag.name));
          const chunks = file.chunkCount ?? 0;
          const fullyVectorized = chunks > 0 && (file.vectorizedChunkCount ?? 0) >= chunks;
          // Exact-match on purpose, and deliberately STRICTER than embeddingMismatch's
          // isForeignEmbeddingModel, which counts an absent/blank label as comparable. Here an
          // unlabeled-but-vectorized doc stays inlined rather than risk a strand. Do NOT consolidate
          // this onto isForeignEmbeddingModel - that loosens the gate to defer unlabeled docs the
          // semantic arm may not actually reach, which is the content-losing direction.
          const sameVectorSpace = Boolean(toolVectorSpace) && file.embeddingModel === toolVectorSpace;
          // The tool is built with `retrievalFilter: toRetrievalFilter(session)` and enforces it on
          // BOTH arms, so a doc the filter excludes is unreachable however well vectorized it is.
          // Checking the same predicate here is what stops the two lists diverging - the gap this
          // closes was a lake-tagged, fully-vectorized doc matching a session exclusion marker being
          // deferred and then dropped by the tool, losing it silently. Mirrors `isLiveVisibleFile` in
          // knowledgeBaseRetrieve, which is the canonical "can the tool reach this file" predicate.
          const liveAndReachable = !file.deletedAt && !file.archivedAt && !isRetrievalExcluded(file, retrievalFilter);
          return lakeTagged && fullyVectorized && sameVectorSpace && liveAndReachable;
        })
        .map(file => file.id);

      // The most reachable retrieve->inline fallback: `retrieve` was asked for, but nothing in the
      // corpus is retrievable yet (not fully vectorized, or embedded under a different model than the
      // query), so shouldDeferCorpusToRetrieval declines to defer and the corpus is inlined rather
      // than stranded. Log it with the attached count so an operator can tell "nothing vectorized
      // yet" from "nothing attached" - this is the anti-strand case the tool-availability gates above
      // do NOT cover, and the one most likely to be hit in practice.
      if (mode === 'retrieve' && retrievableIds.length === 0) {
        this.logger.warn(
          `[dataLakes] grounding mode 'retrieve' requested but 0 of ${attachedCount} attached doc(s) are ` +
            `retrievable (not fully vectorized, or embedded under a different model than the query); ` +
            `inlining the corpus to avoid stranding it.`
        );
      }

      const deferredToRetrieval = shouldDeferCorpusToRetrieval({
        retrievableCount: retrievableIds.length,
        attachedFileTokenBudget,
        minInlineTokensPerDoc,
        groundingMode: mode,
      });

      return {
        deferredKnowledgeIds: deferredToRetrieval ? retrievableIds : [],
        attachedCount,
        retrievableCount: retrievableIds.length,
        deferredToRetrieval,
        minInlineTokensPerDoc,
      };
    } catch (err) {
      // Never lose content over an optimization: any failure degrades to today's full inline.
      this.logger.warn(
        `[dataLakes] corpus inline-defer plan failed; inlining all attached knowledge: ${(err as Error)?.message}`
      );
      return noDefer;
    }
  }

  private async initializeProcessContext(
    body: z.infer<typeof QuestStartBodySchema>,
    logger: Logger,
    processStartTime: number,
    prefetchedQuest?: IChatHistoryItemDocument
  ): Promise<ProcessInitContext> {
    const parsedBody = QuestStartBodySchema.parse(body);
    const { questId, sessionId } = parsedBody;

    // Use pre-fetched quest when available (wait=true path), otherwise fetch from DB
    const quest = prefetchedQuest ?? (await this.db.quests.findById(questId));
    if (!quest) {
      throw new NotFoundError('Quest not found');
    }
    logger.info(
      `⏱️ [${Date.now() - processStartTime}ms] Process started from quest creation ${Date.now() - quest.createdAt.getTime()}ms`
    );

    const clientInitStartTime = Date.now();
    if (!this.statusManager) {
      this.statusManager = new StatusManager(this.clientFrameSender(logger), logger, this.wsHttpsUrl, this.user.id);
      logger.info('StatusManager initialized');
    }
    logger.info(
      `⏱️ [${Date.now() - processStartTime}ms] StatusManager initialized in ${Date.now() - clientInitStartTime}ms`
    );

    this.sendStatusUpdate(quest, 'Processing your request...', {
      statusAt: new Date(),
      skipPayloadOptimization: true,
    });

    const {
      message,
      messageFileIds = [],
      fabFileIds: sessionFabFileIds,
      params,
      tools: enabledTools = [],
      projectId,
      organizationId,
      toolPromptId,
      researchMode,
      embeddingModel,
      queryComplexity,
      imageConfig,
      audioConfig,
      deepResearchConfig,
      timezone: requestedTimezone,
    } = parsedBody;
    // Callers send this unchecked (the browser can report `Etc/Unknown`), and `Intl` throws on a
    // zone it rejects, so fall back to server time instead of failing the turn.
    const userTimezone = requestedTimezone && isValidTimeZone(requestedTimezone) ? requestedTimezone : undefined;
    if (requestedTimezone && !userTimezone) {
      this.logger.warn(`Ignoring unrecognised timezone "${requestedTimezone}"; using server time`);
    }

    // Companion pairing now runs once in `resolveEnabledTools` (see process()), after the
    // per-session union and attached-knowledge offer, so session-forced and auto-offered
    // tools get paired too. Here we only copy the request selection so the auto-adds below
    // don't mutate `parsedBody.tools`.
    const finalEnabledTools: string[] = [...enabledTools];

    // Auto-added capabilities are OUR additions, not the caller's, so a prompt mode skips this
    // whole block - and not only for prompt hygiene: attaching any tool also pulls the provider's
    // server-side tool-use preamble into the request (observed live: a completion whose only tools
    // were auto-added knew the current date on a fresh raw-mode session). Tools the caller sent
    // explicitly are caller intent and stay, mode or not.
    //
    // blog_publish/blog_edit/blog_draft and `skill` are NOT auto-added here even though they are
    // OUR additions too: both need signals not yet available at this point in the request (an
    // intent-or-continuation check needs the fetched history; `skill` needs the invocable-skill
    // catalog SkillsFeature populates later) - see the conditional auto-add in process(), after
    // previous messages are fetched and the feature loop has run.
    if (!resolveSkipAutoOffers(parsedBody)) {
      if (!enabledTools.includes('navigate_view') && shouldAutoEnableNavigateView(parsedBody.extraContextMessages)) {
        finalEnabledTools.push('navigate_view');
      }
      if (!finalEnabledTools.includes(CURRENT_MODEL_DETAILS_TOOL_NAME))
        finalEnabledTools.push(CURRENT_MODEL_DETAILS_TOOL_NAME);
    }

    // Auto-add Lattice tools when Lattice feature is enabled
    if (parsedBody.enableLattice) {
      for (const tool of LATTICE_TOOL_NAMES) {
        if (!finalEnabledTools.includes(tool)) {
          finalEnabledTools.push(tool);
        }
      }
    }

    const { historyCount: requestedHistoryCount = DEFAULT_HISTORY_COUNT, enableMementos, enableAgents } = parsedBody;

    // The one place the client's slider sentinel becomes the internal marker. Everything
    // downstream works in that vocabulary, so no later step has to know the wire value.
    const historyCount = normalizeRequestedHistoryCount(requestedHistoryCount);

    logger.info(`⏱️ [0ms] Parsed request body - questId: ${questId}, sessionId: ${sessionId}`);

    return {
      parsedBody,
      quest,
      historyCount,
      enableMementos,
      enableAgents,
      message,
      messageFileIds,
      sessionFabFileIds,
      params,
      enabledTools: finalEnabledTools,
      projectId,
      organizationId,
      toolPromptId,
      researchMode,
      embeddingModel,
      queryComplexity,
      imageConfig,
      audioConfig,
      deepResearchConfig,
      userTimezone,
    };
  }

  /** Set when the turn failed because a reasoning model spent its whole output budget; the quest is already settled. */
  public terminalError: OutputBudgetExhaustedError | undefined;
  /** Set when a turn that ended in an error was charged: the line its reply carries, for a route that writes its own error text. */
  public errorChargeNotice: string | undefined;
  /** Pipeline phase durations from the most recent process() call. Available after process() resolves. */
  public pipelinePhases: Record<string, number> | null = null;

  /**
   * The disclosed system prompt text, when the request asked for it. Deliberately exposed here
   * rather than on the quest: unlike the promptDetails breakdown, this is the prompt itself, and
   * persisting it would hand it to every reader of the session.
   */
  public systemPromptText: SystemPromptTextDisclosure | undefined;

  /**
   * computeHolderSettlement, except that on a credit-capped turn the text charge may not leave a
   * personal balance below -allowance (TurnCreditLimiter.settlementFloorCredits); what would go
   * further is written off. Tool credits are charged in full, as computeHolderSettlement does, so a
   * write-off is only ever text. An organization keeps its zero floor on the whole total.
   * `flooredCredits` is the part the floor applied to. The floor and the turn's limit come from the
   * hold-time balance snapshot, not the live one, so concurrent turns of one payer can each spend to
   * it and together end below -allowance.
   */
  private holderSettlement(
    ownerType: CreditHolderType,
    reservedCredits: number,
    textCredits: number,
    toolCredits: number,
    balanceAfterHold: number
  ): { delta: number; writtenOffCredits: number; flooredCredits: number } {
    const limiter = this.turnCreditLimiter;
    const totalCredits = textCredits + toolCredits;
    if (!limiter) {
      return {
        ...computeHolderSettlement(ownerType, reservedCredits, totalCredits, balanceAfterHold),
        flooredCredits: totalCredits,
      };
    }
    const floor = limiter.settlementFloorCredits();
    if (ownerType !== CreditHolderType.User) {
      return {
        ...cappedSettlementDelta(reservedCredits, totalCredits, balanceAfterHold, floor),
        flooredCredits: totalCredits,
      };
    }
    return {
      ...cappedSettlementDelta(reservedCredits, textCredits, balanceAfterHold, floor, toolCredits),
      flooredCredits: textCredits,
    };
  }

  /** Credits this attempt's tool calls have charged so far (the charges settlement bills). */
  private chargedToolCredits(): number {
    let total = 0;
    for (const charges of this.toolCreditsMap.values()) {
      for (const credits of charges) total += credits;
    }
    return total;
  }

  /** The holder the turn's reservation bills, for usage events and logs; the requester before any hold. */
  private billedOwner(): { ownerId: string; ownerType: CreditHolderType } {
    return this.reservedPayer
      ? { ownerId: this.reservedPayer.ownerId, ownerType: this.reservedPayer.ownerType }
      : { ownerId: this.user.id, ownerType: CreditHolderType.User };
  }

  /** 'unspent' only while no provider call has been dispatched, so nothing can have been spent. */
  public holdReleaseReason(): ChatHoldRelease {
    return this.providerCallStarted ? 'abandoned' : 'unspent';
  }

  /**
   * Refunds the credit reservation this run still holds, if any. The amount is claimed
   * synchronously before the await, so a caller giving up on a stuck run and the run's own
   * error rollback cannot both refund it. A run that later reconciles bills the full actual.
   * `release` says whether a provider call may have run, which decides what the platform payer keeps.
   */
  public async releaseReservedCredits(questId: string, logger: Logger, release: ChatHoldRelease): Promise<void> {
    const payer = this.reservedPayer;
    if (!payer) return;
    if (this.reservedCredits > 0) await this.refundReservedCredits(questId, logger, payer);
    // Whatever the amount: a settlement that zeroed it and then threw leaves the platform's budget hold
    // open. A no-op once a settlement claimed the hold.
    await payer.releaseHold(release).catch((releaseError: unknown) => {
      logger.error(`Failed to release the payer hold for quest ${questId}`, releaseError);
    });
  }

  private async refundReservedCredits(questId: string, logger: Logger, payer: ChatPayer): Promise<void> {
    const amount = this.reservedCredits;
    this.reservedCredits = 0;
    // Bump the holder in the same synchronous step as the claim, before the refund awaits: a run
    // that later reaches settlement reads this snapshot, and on an org holder a stale one (still
    // holding the reservation-reduced balance) would floor the whole debit at zero. Kept, not nulled, so the
    // settlement can charge against the restored balance.
    if (this.reservedCreditHolder) this.reservedCreditHolder.currentCredits += amount;
    try {
      await payer.returnHeldCredits();
      logger.info(`Rolled back ${amount} reserved credits for quest ${questId}`);
    } catch (rollbackError) {
      // The refund is unconfirmed, so a later settlement must not charge against it.
      if (this.reservedCreditHolder) this.reservedCreditHolder.currentCredits -= amount;
      logger.error(
        `CRITICAL: Failed to rollback ${amount} reserved credits for quest ${questId} (ownerType=${payer.ownerType}). Left for the expired-hold sweep.`,
        rollbackError
      );
    }
  }

  /** The recent-images note's job outputs; a lookup failure only drops them from the note. */
  private async resolveRecentImageJobFiles({
    recentImageJobs,
    resolver,
    wanted,
    logger,
  }: {
    recentImageJobs: { jobId: string; prompt: string }[] | undefined;
    resolver: ImageJobFilesResolver | undefined;
    wanted: boolean;
    logger: Logger;
  }): Promise<RecentImageJobFile[]> {
    if (!wanted) return [];
    return resolveRecentImageJobFiles({ recentImageJobs, resolver, userId: this.user.id, logger });
  }

  public async process({
    body,
    logger,
    prefetchedQuest,
    prefetchedSession,
    prefetchedOrganization,
    externalTools,
    desktopTools,
    contributedToolNames,
    videoToolConfigResolver,
    musicToolConfigResolver,
    imageJobsResolver,
    imageJobFilesResolver,
    callableFunctionsResolver,
    abortSignal,
  }: {
    body: z.infer<typeof QuestStartBodySchema>;
    logger: Logger;
    /** Pre-fetched quest from invoke; avoids redundant DB read for wait=true path */
    prefetchedQuest?: IChatHistoryItemDocument;
    /** Pre-fetched session from invoke; avoids redundant DB read for wait=true path */
    prefetchedSession?: ISessionDocument | null;
    /** Pre-fetched organization from invoke; avoids redundant DB read for wait=true path */
    prefetchedOrganization?: IOrganizationDocument | null;
    /** External tool definitions (e.g., Slack tools) that can't be serialized through EventBridge */
    externalTools?: Record<string, ToolDefinition>;
    desktopTools?: readonly ((getTurnSignal: () => AbortSignal | undefined) => ICompletionOptionTools)[];
    /** Premium tool map keys: the only externalTools names the org tool policy governs (externalTools also carries admin/slack/lattice tools). */
    contributedToolNames: ReadonlySet<string>;
    /** Resolves the video tool's capability; only invoked when video_generation is enabled. */
    videoToolConfigResolver?: () => Promise<VideoToolConfig | null>;
    /** Resolves the music tool's capability; only invoked when music_generation is enabled. */
    musicToolConfigResolver?: () => Promise<MusicToolConfig | null>;
    /**
     * Resolves the image job engine's create step; only invoked when image_generation or edit_image is enabled.
     * Null (or no resolver) keeps those tools rendering in-process.
     */
    imageJobsResolver?: () => Promise<ImageToolConfig['createJobs'] | null>;
    /**
     * The output file of each listed image job that the caller requested and that succeeded (any other id is left
     * out), so the recent-images note can name those files. Without it the note lists generated keys only.
     */
    imageJobFilesResolver?: (input: {
      jobIds: string[];
      userId: string;
    }) => Promise<{ jobId: string; fileId: string }[]>;
    /**
     * Whether callable functions are on for the requester; when true, the artifact prompt tells the model how to
     * write one. Only invoked while artifacts are on; no resolver leaves the note out.
     */
    callableFunctionsResolver?: () => Promise<boolean>;
    /**
     * Caller-side cancellation (e.g. the wait=true request deadline). Aborts the turn the same
     * way the cancel watcher does: process() releases or reconciles its own credit reservation,
     * but writes no further quest state, so the caller must settle the quest (see the wait path
     * in apps/client/server/chatCompletion/turns/chatTurnRoute.ts).
     */
    abortSignal?: AbortSignal;
  }) {
    const processStartTime = Date.now();
    const timer = new PipelineTimer();
    timer.phase('init');
    logger.info('⏱️ === LLM COMPLETION PROCESS START ===');

    // invoke already saved this turn as failed; running it would answer with a model the caller was refused.
    if (prefetchedQuest?.type === 'error') {
      logger.info(`Skipping process: quest ${prefetchedQuest.id} was already saved as an error`);
      return;
    }

    // Started now so its reads overlap context assembly instead of delaying the first token.
    void this.resolveThinkingVisibility();
    const initContext = await this.initializeProcessContext(body, logger, processStartTime, prefetchedQuest);
    this.turnApiKeyId = initContext.parsedBody.apiKeyId;
    this.turnPublicLakeScope = initContext.parsedBody.publicLakeScope;
    this.turnProjectId = undefined;
    const {
      parsedBody,
      quest,
      historyCount: initialHistoryCount,
      enableMementos: initialEnableMementos,
      enableAgents: initialEnableAgents,
      message,
      messageFileIds: requestedMessageFileIds,
      sessionFabFileIds: requestedSessionFabFileIds,
      params,
      enabledTools,
      projectId,
      organizationId,
      toolPromptId,
      researchMode,
      embeddingModel,
      queryComplexity,
      imageConfig,
      audioConfig,
      deepResearchConfig,
      userTimezone,
    } = initContext;
    const fileInputsAllowed = admitsPrivateFileInputs(parsedBody);
    const messageFileIds = fileInputsAllowed ? requestedMessageFileIds : [];
    const sessionFabFileIds = fileInputsAllowed ? requestedSessionFabFileIds : [];
    let historyCount = initialHistoryCount;
    const enableMementos = initialEnableMementos;
    let enableAgents = initialEnableAgents;
    const { questId, sessionId, promptMode } = parsedBody;
    // From the attempt's timestamp, not createdAt: a user retry reuses the quest doc. The snapshot
    // replaces any record a previous attempt left, before the first frame streams it. Backend-
    // reported retries and slot waits land through `onChange`, so live frames and a last save
    // (a Lambda that dies mid-turn) carry them too, not only the sites below that record directly.
    const turnTiming = new TurnTimingRecorder(quest.timestamp, processStartTime, logger, snapshot => {
      quest.turnTiming = snapshot;
    });
    quest.turnTiming = turnTiming.snapshot();

    const progress = new TurnProgress(processStartTime);
    const attemptCosts = new AttemptCosts<ReservationUsage>();
    this.errorChargeNotice = undefined;
    // Set once the turn can send streaming frames.
    let liveProgress: LiveTurnProgressReporter | undefined;
    let autoRetriesDeadStream = false;
    const turnTelemetry: TurnTelemetrySink = {
      ...turnTiming.sink,
      onStreamEvent: kind => {
        progress.recordEvent(kind);
        liveProgress?.onEvent(kind);
      },
    };
    // What the summary line reports; the values live inside the try below, the line is written after it.
    const summary: {
      stop?: ITurnStop;
      failure?: TurnFailure;
      model?: string;
      effort?: string;
      /** No reply text before any server notice was appended, so the notice does not read as an answer. */
      noReplyText?: boolean;
      /** turnDeliveredNothing, read before the finalize strips and notices change the reply. */
      deliveredNothing?: boolean;
      usage?: Pick<
        CompletionInfo,
        'inputTokens' | 'outputTokens' | 'cacheReadInputTokens' | 'cacheCreationInputTokens' | 'stopReason'
      >;
    } = {};
    const diagnosticsNow = (): ITurnDiagnostics => ({
      ...progress.snapshot(),
      delivery: this.statusManager?.deliverySnapshot(processStartTime),
    });
    const recordStop = (stop: ITurnStop | undefined) => {
      if (!stop) return;
      summary.stop = stop;
      quest.turnStop = stop;
    };
    // An aborted backend resolves like a finished one; the phase it was cut off in is the useful fact.
    const markModelDone = () =>
      progress.markModelDone({
        cutOff: !!summary.stop || !!abortSignal?.aborted || !!this.turnCreditLimiter?.stoppedForCredits,
      });
    const finishTurn = () => {
      turnTiming.finish();
      if (!summary.stop && this.turnCreditLimiter?.stoppedForCredits) recordStop(turnStopNow('credit_cap'));
      if (!summary.stop && abortSignal?.aborted && quest.status !== 'done') recordStop(turnStopNow('caller_deadline'));
      quest.turnDiagnostics = diagnosticsNow();
    };

    // Variables to store actual timing durations
    let actualArtifactProcessingDuration = 0;
    let actualOnCompleteDuration = 0;
    const actualFinalSaveDuration = 0;
    const urlProvenance = new UrlProvenance();

    // (P2b) Resolve rapid reply OFF the critical path. These lookups (findByQuestId + the
    // blank-quest fallback scan) previously blocked init for ~2-3s and almost always return
    // nothing. Kick them off here and await just before the streaming phase so they overlap
    // with context assembly instead of adding to time-to-first-token.
    const rapidReplyPromise = (async () => {
      let result = await this.db.rapidReply?.results.findByQuestId(questId);
      if (!result) {
        // No quest-scoped reply - check for a blank (pre-quest) reply in the last 10s on this session
        const blankRapidReply = await this.db.rapidReply?.results.findLatestBlankRapidReplyBySessionId(sessionId);
        if (blankRapidReply) {
          if (blankRapidReply.userId === this.user.id) {
            result = blankRapidReply;
          } else {
            logger.warn(
              `⚠️ [BLANK RAPID REPLY] userId mismatch: rapid reply belongs to ${blankRapidReply.userId}, current user is ${this.user.id}. Skipping.`
            );
          }
        }
      }
      return result;
    })().catch(err => {
      logger.warn('🔍 [RAPID REPLY] lookup failed (non-blocking):', err);
      return undefined;
    });
    let rapidReplyResult: Awaited<typeof rapidReplyPromise> | undefined = undefined;

    let persistedQuestFields: { questId: string; fields: FieldSnapshot } | undefined;
    const saveQuest = async (quest: IChatHistoryItemDocument): Promise<IChatHistoryItemDocument | null> => {
      // Use the mutex to serialize the save operations
      return await questSaveMutex.runExclusive(async () => {
        // Once the caller aborts (the wait=true deadline), the caller owns the quest's terminal
        // state; a late heartbeat or final save here would write `running`/`stopped` over it.
        if (abortSignal?.aborted) return quest;
        // If quest has researchModeResults, ensure they're saved
        if (quest.researchModeResults?.length) {
          logger.info(
            `💾 [saveQuest] Saving quest ${quest.id} with ${quest.researchModeResults.length} Research Mode results`
          );
        }
        // Tools and the pipeline mutate `quest` freely, so the write is the diff against what this
        // turn last persisted, not a fixed field list; a whole-doc write would revert concurrent edits.
        const previous = persistedQuestFields?.questId === quest.id ? persistedQuestFields.fields : undefined;
        const { changed, snapshot } = diffFields(quest, previous, QUEST_FIELDS_NEVER_SAVED);
        const running = quest.status === 'running';
        // A running save is also the heartbeat that keeps `updatedAt` fresh, so it writes regardless.
        if (previous && !running && Object.keys(changed).length === 0) return quest;
        // A mid-turn save must not put 'running' back over a user Stop (stopReply in
        // sessionOperations.ts) before the cancellation watcher reads it.
        const saved = running
          ? await this.db.quests.updateIfUnfinished({ id: quest.id, ...changed })
          : await this.db.quests.update({ id: quest.id, ...changed });
        if (saved) persistedQuestFields = { questId: quest.id, fields: snapshot };
        return saved;
      });
    };

    const isSimpleQuery = queryComplexity === 'simple';
    logger.info(
      `🎯 [${Date.now() - processStartTime}ms] Query classified as: ${queryComplexity} ${
        isSimpleQuery ? '(fast-path enabled)' : ''
      }`
    );

    // Smart feature selection based on query complexity
    const getOptimizedFeatures = (complexity: QueryComplexityType): featureNames[] => {
      const baseFeatures: featureNames[] = [
        'slack',
        'summarizeNotebook',
        'autoNameSession',
        'mementos',
        'contextSummarization',
        // Skills is cheap: regex-parses the user message and is a no-op when
        // no `/` is present. Always-on so /skill invocations work even on
        // 'simple' queries.
        'skills',
      ]; // Always enabled, lightweight

      switch (complexity) {
        case 'simple':
          return baseFeatures; // Skip all expensive features for simple queries
        case 'contextual':
          return [...baseFeatures, 'agentDetection']; // Add agent detection for contextual queries (includes @mentions)
        case 'complex':
          return [...baseFeatures, 'mementos', 'agentDetection']; // Full feature set
        default:
          return [...baseFeatures, 'agentDetection']; // Safe fallback
      }
    };

    let optimizedFeatureList = getOptimizedFeatures(queryComplexity as QueryComplexityType);

    // Invoke already published AutoName at turn start; a second event from here would race it.
    if (parsedBody.autoNameDispatched) {
      optimizedFeatureList = optimizedFeatureList.filter(feature => feature !== 'autoNameSession');
    }

    // Honor explicit user enablement BEFORE any complexity-based optimizations: user intent
    // takes precedence over automatic optimization.
    const userExplicitlyEnabledAgents = enableAgents;

    // Reduce features for simple queries, but NEVER override explicit user settings
    if (isSimpleQuery) {
      // Check if the message contains agent mentions before disabling agents
      // Note: Session agent attachment is already handled in classifyQueryComplexity
      // which receives session.agentIds and considers them when determining complexity
      const hasAgentMentions = message.includes('@');

      // Only disable agents if NOT explicitly enabled AND no @mentions
      // (attached agents are already handled by query complexity classification)
      if (!userExplicitlyEnabledAgents && !hasAgentMentions) {
        enableAgents = false;
      }

      // History is deliberately NOT reduced for simple queries: the count sets where the history
      // window starts, and one that changed with each turn's complexity rewrote the prompt cache.
      logger.info(`[SIMPLE_QUERY] Optimizations: Mementos=OFF, Agents=${enableAgents ? 'ON' : 'OFF'}`);
    }

    // Conservative cap before model info is available; the model-aware adjustment happens after
    // modelInfo is fetched. Same for every query, whatever its complexity.
    if (!isUnlimitedHistory(historyCount) && historyCount > HISTORY_COUNT_FALLBACK_MAX) {
      logger.info(`[HISTORY_CAP] Initial cap at ${HISTORY_COUNT_FALLBACK_MAX} messages (will adjust based on model)`, {
        original: historyCount,
        capped: HISTORY_COUNT_FALLBACK_MAX,
        sessionId,
      });
      historyCount = HISTORY_COUNT_FALLBACK_MAX;
    }

    logger.info(`⏱️ [${Date.now() - processStartTime}ms] === PROGRESSIVE LOADING PHASE START ===`);

    // The final updated quest will be stored
    let finalQuest: IChatHistoryItemDocument | null = null;
    let cancelWatcherInterval: NodeJS.Timeout | null = null;
    let streamingHeartbeatInterval: NodeJS.Timeout | null = null;
    // Assigned once the streaming sender exists. A pending trailing send reads `quest` at fire
    // time, so it must be dropped before any terminal write or it publishes `done`/`stopped`
    // ahead of settlement and the terminal save.
    let cancelPendingStreamingSend: (() => void) | null = null;
    const setTerminalQuestStatus = (target: IChatHistoryItemDocument, status: 'done' | 'stopped') => {
      cancelPendingStreamingSend?.();
      target.status = status;
    };
    // Set once inference starts. True when the user got nothing from this turn: no reply text, file, job
    // card, pending action or charged tool, and no tool call that may have succeeded.
    let turnDeliveredNothing = () => false;
    // Replaced once the turn's deliverable baselines exist; until then nothing can have answered.
    let clearStaleFallbackInfoIfNoAnswer = () => {
      quest.fallbackInfo = null;
    };
    // Set once the turn's tools are built. Every exit that persists streamed text (finalize, a
    // rejecting Stop, the error reply) strips tool calls written as text against this list.
    let turnOfferedToolNames: readonly string[] = [];
    const flagNarratedToolCalls = (toolNames: string[]) => {
      if (toolNames.length === 0) return;
      logger.warn('[NarratedToolCall] Reply wrote a tool call as text; stripped and not run', { questId, toolNames });
      if (quest.promptMeta) quest.promptMeta.narratedToolCall = { toolNames };
    };
    // The running attempt's provider counts, until a settlement adds them to the restricted tier's daily counter.
    let unrecordedShadowUsage:
      | Pick<CompletionInfo, 'inputTokens' | 'outputTokens' | 'cacheReadInputTokens' | 'cacheCreationInputTokens'>
      | undefined;

    try {
      const abilityStartTime = Date.now();
      this.userAbility = this.abilityGetter(this.user);

      // Critical path: get only essential data for immediate LLM start
      timer.phase('essential_data');
      const essentialDataStartTime = Date.now();

      // Parallel fetch of all essential data.
      // Use pre-fetched session/org from invoke when available.
      // Security: API keys are always fetched fresh, never passed through EventBridge/SQS payloads.
      // Per-call timing so we can localize the essential_data long pole instead of guessing
      // (the combined number hides which of keys/session/org/models is slow). Temporary-ish
      // instrumentation: cheap, matches the existing timing log style.
      const timeCall = <T>(label: string, p: Promise<T> | T): Promise<T> => {
        const s = Date.now();
        // Promise.resolve() so a non-thenable value (e.g. a bare vi.fn() mock returning
        // undefined) is tolerated just like it would be inside Promise.all - the timing
        // wrapper must not change resolution semantics.
        return Promise.resolve(p).then(
          r => {
            logger.info(`⏱️ [essential:${label}] ${Date.now() - s}ms`);
            return r;
          },
          e => {
            logger.info(`⏱️ [essential:${label}] FAILED ${Date.now() - s}ms`);
            throw e;
          }
        );
      };

      const { workingOrganizationId } = parsedBody;
      const [loadedSession, organization, otherWorkingOrganization, apiKeyTable, toolAvailability, slackAssistant] =
        await Promise.all([
          timeCall('session', Promise.resolve(prefetchedSession ?? this.db.sessions.findById(sessionId))),
          timeCall(
            'organization',
            prefetchedOrganization !== undefined
              ? Promise.resolve(prefetchedOrganization)
              : organizationId
                ? this.db.organizations.findById(organizationId)
                : Promise.resolve(null)
          ),
          timeCall(
            'workingOrganization',
            workingOrganizationId && workingOrganizationId !== organizationId
              ? this.db.organizations.findById(workingOrganizationId)
              : Promise.resolve(null)
          ),
          timeCall('apiKeys', getEffectiveLLMApiKeys(this.user.id, { db: this.db, getSettingsByNames }, { logger })),
          // Never rejects (see resolveToolAvailability's doc comment), so it's safe alongside the
          // "essential" calls above that re-throw on failure. Fail-closed here (unlike the Tools
          // picker UI's fail-open default): a tool this lookup couldn't confirm works should not
          // reach the model rather than risk offering one that will throw or refuse.
          timeCall(
            'toolAvailability',
            resolveToolAvailability(this.user.id, { db: this.db }, { onLookupError: 'unavailable', logger })
          ),
          // Never rejects either; null unless this is the user's own session with Slack connected.
          timeCall('slackAssistant', this.resolveTurnSlackAssistant(parsedBody.authOrigin, logger)),
        ]);
      // Only the team prompt follows the working organization; the model policy and the bill stay with the payer.
      const promptOrganization =
        workingOrganizationId === undefined || workingOrganizationId === organizationId
          ? organization
          : otherWorkingOrganization;

      if (!loadedSession) {
        // Try to clean up the quest if session doesn't exist
        setTerminalQuestStatus(quest, 'stopped');
        recordStop(turnStopNow('session_missing'));
        quest.replies = ['Session not found. Please create a new session or refresh the page.'];
        finishTurn();
        await saveQuest(quest);
        return;
      }
      const workspaceSession = await applyWorkspaceSessionSettings(
        withoutNonOwnerSessionAuthoring(loadedSession, this.user.id),
        { user: this.user, logger },
        this.workspaceSessionSettings
      );
      // Turn-local view: withholding input must never detach a notebook's stored files.
      const session = fileInputsAllowed ? workspaceSession : { ...workspaceSession, knowledgeIds: [] };
      // The TTL this session's requests carry on a model; the reservation and every round resolve it here.
      const sessionCacheTtlFor = (model: ModelInfo): PromptCacheTtl =>
        resolvePromptCacheTtl({
          model,
          chatTtl: session.promptCacheTtl,
          userDefaultTtl: this.user.preferences?.promptCacheTtl,
        });
      // A stop can land between invoke creating the quest and this point (the client defers a
      // first-turn Stop until the quest exists). The save below would write 'running' back over
      // it and the cancel watcher would never see it, so honour it here. The finally block sends
      // the terminal 'stopped' frame.
      const latestQuestStatus = await this.db.quests.findByIdWithStatus(questId);
      if (latestQuestStatus?.status === 'stopped') {
        logger.info(`Quest ${questId} was stopped before processing started`);
        recordStop(latestQuestStatus.turnStop);
        setTerminalQuestStatus(quest, 'stopped');
        // The finally block's terminal frame carries the record, so end it here rather than
        // leaving a total-less record that would read as "still running" forever.
        finishTurn();
        return;
      }

      const turnQuest = { id: questId, prompt: quest.prompt, fabFileIds: quest.fabFileIds };
      // Ahead of the workspace hook: a core marker sits only on main-surface sessions, so the two never both answer.
      const workspaceReply =
        (await respondFromCoreTutorial(
          { user: this.user, logger, session: { id: sessionId, tutorial: session.tutorial }, quest: turnQuest },
          this.coreTutorialTurns
        )) ??
        (await respondFromWorkspace(
          { user: this.user, logger, session, quest: turnQuest },
          this.workspaceSessionSettings
        ));
      if (workspaceReply) {
        quest.replies = workspaceReply.replies;
        quest.reply = workspaceReply.replies.join('');
        if (workspaceReply.structuredReplies) quest.structuredReplies = workspaceReply.structuredReplies;
        if (workspaceReply.toolResults) quest.toolResults = workspaceReply.toolResults;
        if (workspaceReply.deepResearchState) quest.deepResearchState = workspaceReply.deepResearchState;
        if (workspaceReply.uiSideEffects) quest.uiSideEffects = workspaceReply.uiSideEffects;
        // Invoke stamped the session's model; no model wrote this reply.
        if (quest.promptMeta?.model) {
          const { model: _unused, ...promptMeta } = quest.promptMeta;
          quest.promptMeta = promptMeta;
        }
        setTerminalQuestStatus(quest, 'done');
        finishTurn();
        await saveQuest(quest);
        return;
      }
      quest.status = 'running';

      // Captured HERE, ahead of every consumer, because getAccessibleDataLakeAccess memoizes per
      // turn: whoever touches it first freezes the access set for the rest of the turn. A
      // pre-authorized lake missing from that set does not merely fail to widen retrieval - it
      // reads to the attachment classifier as "this file belongs to no lake I can reach", which
      // marks the corpus personal and SUPPRESSES the lake arms for the one session the admission
      // exists to serve.
      this.turnPreauthorizedLakeIds = vetPreauthorizedLakeIds(session, this.user.id);

      const hasAnyAttachment = (session.knowledgeIds?.length ?? 0) > 0;
      // Withholds OUR auto-offers, via a promptMode or the caller's request field - see
      // resolveSkipAutoOffers. Every gate after this point reads this local rather than re-deriving
      // the rule; the one site that cannot is the navigate_view auto-add, which runs in
      // initializeProcessContext before this exists and so calls the same helper directly.
      const skipAutoOffers = resolveSkipAutoOffers(parsedBody);
      // Decided here, before the model is resolved: the platform pays only for an admin's own admin
      // assistant session (re-checked from the loaded session and user, never the request), and a
      // platform-paid turn runs the configured model whatever the client sent. Research mode would run
      // client-chosen models, so it is off for these turns.
      const adminAssistantBudget = await openAdminAssistantBudget({
        session,
        user: this.user,
        budget: this.adminAssistantBudget,
      });
      if (adminAssistantBudget) params.model = adminAssistantBudget.model;
      const isResearchMode =
        !adminAssistantBudget && !!researchMode?.enabled && researchMode.configurations?.length > 0;
      // Whether REPLY_CHOICES_GUIDANCE ships this turn. Decided here, ahead of the history fetch,
      // because history re-attaches stored choices only when the guidance is offered (see
      // fetchAndProcessPreviousMessages `includeReplyChoices`); voice reads the raw stream aloud.
      // Research Mode is excluded because its early return never reaches applyReplyChoices.
      const replyChoicesOffered = !(skipAutoOffers || isResearchMode || parsedBody.skipReplyChoices);
      // Evaluated fresh every turn from the session surface and the server-loaded user (never from
      // the request or sticky session state). Closed, it denies every admin tool name through the
      // same denylist the post-buildTools pass enforces; see adminAssistantGate.ts.
      const adminAssistantPlan = resolveAdminAssistantTools({
        surface: session.surface,
        sessionOwnerId: session.userId,
        userId: this.user.id,
        isAdmin: this.user.isAdmin,
        availableToolNames: new Set(Object.keys(externalTools ?? {})),
      });
      const adminAssistantGateOpen = adminAssistantPlan.open;
      // Read at every denylist site below instead of `session.disabledTools`: the final pass after
      // buildTools is load-bearing, since intent gates add tools after resolveEnabledTools runs.
      const deniedTools = resolveDeniedTools(
        session.disabledTools,
        parsedBody.deniedTools,
        resolveWorkspaceDeniedTools(session.surface, this.workspaceDeniedTools),
        adminAssistantPlan.deny
      );
      // Kicked off here (not awaited yet) so its DB read overlaps with the models/admin-settings
      // fetch below instead of serializing in front of it - folded into that Promise.all.
      //
      // Two consumers now, and they need this on different turns. The tool-offer gate does not need
      // it under promptMode (the offer is suppressed anyway) - but the personal-corpus
      // CLASSIFICATION does, whenever forced retrieval is actually running. Gating on
      // `!skipAutoOffers` alone left `resolvePersonalCorpusOnly` seeing a null file list on every
      // promptMode turn, so it returned false at its "cannot judge" guard and the suppression was
      // structurally dead on `POST /api/chat`'s grounded mode - which forces retrieval ON.
      //
      // `raw` is the one mode that needs neither: it is the only mode resolveForcedRetrieval turns
      // retrieval OFF for, so there is no classification to make and the read stays skipped. The
      // cost is one memoized read on the promptMode turns that previously skipped it.
      const needFilesForClassification = resolveForcedRetrieval(promptMode, session.forceKnowledgeRetrieval);
      const attachedKnowledgeFilesPromise: Promise<IFabFileDocument[] | null> =
        hasAnyAttachment && (!skipAutoOffers || needFilesForClassification)
          ? this.getAttachedKnowledgeFiles(session.knowledgeIds!)
          : Promise.resolve(null);

      // Generic per-session integration isolation: a curated-surface session (e.g. /opti)
      // can suppress the user's personal integrations so it runs only its server-owned
      // toolset - no user MCP servers, no agent delegation. No product-specific branch in
      // core; mirrors the generic `enabledTools`/`disabledTools` capability above. The request
      // field is the per-turn twin for callers running a prompt the user did not author.
      const userIntegrationsDisabled = Boolean(
        session.disableUserIntegrations ||
        parsedBody.disableUserIntegrations ||
        adminAssistantPlan.disableUserIntegrations
      );
      if (userIntegrationsDisabled) {
        enableAgents = false;
        parsedBody.mcpServers = [];
      }

      // Start model info, admin settings, quest save, and the attached-knowledge lookup in parallel
      const [, models, defaultAdminSettings, attachedKnowledgeFiles] = await Promise.all([
        // Quest save can be async - don't block on it
        timeCall('saveQuest', Promise.resolve(saveQuest(quest))),
        // Get available models in parallel
        timeCall('models', getAvailableModels(apiKeyTable)),
        // Admin settings have NO dependency on models, load in parallel
        timeCall('adminSettings', this.loadAdminSettingsAsync(logger, processStartTime)),
        timeCall('attachedKnowledgeFiles', attachedKnowledgeFilesPromise),
      ]);

      logger.info(
        `⏱️ [${Date.now() - processStartTime}ms] Essential data + API keys + models fetched in parallel in ${
          Date.now() - essentialDataStartTime
        }ms`
      );

      // Finalize the tool-offer list in one place: union the session's forced tools, offer the
      // knowledge-base tool when the caller has retrievable knowledge (documents attached to this
      // session OR one of their own data lakes), pair companion tools, and apply the session
      // denylist last (so a curated "approved sources only" surface still wins). `enabledTools`
      // is the array reference handed to buildTools, so splice the result back in place rather
      // than reassigning the binding.
      //
      // Resolved here because this is where `attachedKnowledgeFiles` is already in hand. The lake
      // lookup is memoized (accessibleDataLakeAccessMemo) and degrades to empty tags, so an empty
      // set is treated as "cannot judge" rather than as "belongs to no lake" - otherwise a transient
      // failure would read as personal-only and suppress retrieval.
      const accessibleLakeTags = hasAnyAttachment
        ? new Set((await this.getAccessibleDataLakeAccess()).dataLakeTags)
        : new Set<string>();
      this.personalCorpusOnly = await resolvePersonalCorpusOnly({
        requestedKnowledgeIds: session.knowledgeIds ?? [],
        resolvedFiles: attachedKnowledgeFiles,
        accessibleLakeTags,
        retrievalTags: session.retrievalTags,
        corpusGroundingMode: session.corpusGroundingMode,
        // A THUNK, not a value: this costs a db.fabfiles.search, and the predicate discards it on
        // four cheap guards before ever reaching that clause. Passing it eagerly made every
        // lake-scoped session - the population this whole fix serves - pay the round-trip on every
        // attachment-bearing turn for a result that was thrown away.
        countLakeReachableAttachments: () => this.countLakeReachableAttachments(session.knowledgeIds ?? []),
      });

      // "Attached knowledge" for the offer means the caller has an attachment the tool can
      // actually read RIGHT NOW - not merely an attachment. A file still chunking has its raw
      // content already inlined by processFabFilesServer, so offering the tool for it can only
      // return a zero-content reply that a tool-eager model reads as "I cannot access this file",
      // discarding the content already in front of it. `attachedKnowledgeFiles` is `null` both
      // when the lookup was skipped above and when it failed - fail toward offering rather than
      // stranding a genuinely indexed corpus with no retrieval path (see getAttachedKnowledgeFiles).
      // Narrowed to what the tool can READ, which excludes a draft-lake-only attachment (see
      // getToolReadableAttachedFiles).
      const toolReadableAttachedFiles = hasAnyAttachment
        ? await this.getToolReadableAttachedFiles(attachedKnowledgeFiles)
        : attachedKnowledgeFiles;
      const hasAttachedKnowledge =
        hasAnyAttachment &&
        (toolReadableAttachedFiles === null || toolReadableAttachedFiles.some(attachmentHasIndexedContent));
      // Only pay the accessible-lake lookup when it could change the offer: not skipped
      // (prompt-mode), and attached knowledge hasn't already triggered the offer anyway.
      const hasAccessibleDataLake =
        skipAutoOffers || hasAttachedKnowledge ? false : await this.userHasAccessibleKnowledgeLake();
      const resolvedTools = resolveEnabledTools({
        requestTools: enabledTools,
        sessionEnabledTools: Array.isArray(session.enabledTools) ? session.enabledTools : undefined,
        sessionDisabledTools: deniedTools,
        hasAttachedKnowledge,
        hasAccessibleDataLake,
        skipAutoOffers,
      });
      enabledTools.splice(0, enabledTools.length, ...resolvedTools);
      // Added per turn, never persisted to session.autoAddedTools; still subject to the denylist.
      for (const tool of adminAssistantPlan.enable) {
        if (!enabledTools.includes(tool) && !deniedTools?.includes(tool)) enabledTools.push(tool);
      }
      const turnSlack = resolveTurnSlackTools({
        backend: slackAssistant,
        skipAutoOffers,
        userIntegrationsDisabled,
        deniedTools,
      });
      for (const tool of turnSlack.offer) {
        if (!enabledTools.includes(tool)) enabledTools.push(tool);
      }

      // The invisible-failure warning ("caller has knowledge but no knowledge tool offered")
      // moved to after buildTools, where the authoritative post-build tool list is known.

      const throttledSend = createStreamingStatusSender(
        () => this.sendStatusUpdate(quest, null),
        THROTTLE_INTERVAL,
        DISABLE_SERVER_THROTTLING
      );
      cancelPendingStreamingSend = () => throttledSend.cancel();

      const liveToolSteps = new LiveToolSteps();
      this.statusManager?.setLiveToolSteps(() => liveToolSteps.toFrame());
      const progressReporter = new LiveTurnProgressReporter(
        progress,
        liveToolSteps,
        () => ({ autoRetry: autoRetriesDeadStream, freeRetry: this.chargedToolCredits() === 0 }),
        throttledSend
      );
      liveProgress = progressReporter;
      this.statusManager?.setTurnProgress(() => progressReporter.toFrame());

      // Streaming heartbeat: persist quest state to MongoDB every 10s during streaming.
      // Without this, quest.replies and quest.updatedAt stay stale until completion, so a mid-stream
      // refresh shows an empty quest and the check-timeout endpoint falsely marks it as stuck.
      let heartbeatFailureStreak = 0;
      streamingHeartbeatInterval = setInterval(() => {
        if (quest.status !== 'running') return; // The terminal save owns the final write
        quest.turnDiagnostics = diagnosticsNow();
        void saveQuest(quest)
          .then(() => {
            heartbeatFailureStreak = 0;
          })
          .catch(err => {
            heartbeatFailureStreak += 1;
            // Escalate to error once consecutive failures cross the threshold so degraded
            // MongoDB availability mid-stream surfaces in alerting, not just warn logs.
            if (heartbeatFailureStreak >= STREAMING_HEARTBEAT_ERROR_ESCALATION_THRESHOLD) {
              logger.error(
                `[heartbeat] Quest ${quest.id} persistence failing for ${heartbeatFailureStreak} consecutive heartbeats:`,
                err
              );
            } else {
              logger.warn(`[heartbeat] Failed to persist streaming quest ${quest.id}:`, err);
            }
          });
      }, STREAMING_HEARTBEAT_INTERVAL_MS);

      // PERFORMANCE OPTIMIZATION: Simple content-aware sending without complex batching
      let lastSendTime = 0;

      const smartSend = () => {
        // Replies with thinking models consist of two items, the first is the thinking reply and the second is the actual reply.
        // We would always pick the last item on the array here
        const currentContent = quest.replies?.[quest.replies.length - 1] || '';
        const now = Date.now();

        // Forward the latest visible reply to any streaming consumer (Voice v2 SSE).
        this.onReplyStream?.(currentContent);

        // Always send completion immediately
        if (quest.status === 'done') {
          lastSendTime = now;
          logger.info(`📤 [STREAMING] Final message sent, content length: ${currentContent.length}`);
          throttledSend();
          return;
        }

        throttledSend();

        const timeSinceLastSend = now - lastSendTime;

        if (timeSinceLastSend > THROTTLE_INTERVAL) {
          lastSendTime = Date.now();
        }
      };

      logger.info(`⏱️ [${Date.now() - processStartTime}ms] Using default admin settings (loaded in parallel)`);

      // Send an initial status update
      const statusUpdateStartTime = Date.now();
      this.sendStatusUpdate(quest, 'Spinning up...', { statusAt: new Date() });
      logger.info(
        `⏱️ [${Date.now() - processStartTime}ms] Initial status update sent in ${Date.now() - statusUpdateStartTime}ms`
      );

      // Quest save already completed in Promise.all above, no redundant save needed

      // Build optimized features based on query complexity
      timer.phase('features_build');
      const featureBuildStartTime = Date.now();
      // A session's authored prompt is either raw server-owned text (`systemPromptText`) or a
      // reference to a curated registry prompt (`systemPromptId`, e.g. the triage router). Resolve
      // the id to its CURRENT content HERE - not in an entry-point route - so it injects on EVERY
      // path (chat, llm, queue, slack) via SessionPromptFeature, and admin edits take effect with no
      // deploy. Raw text wins if both are somehow set. The injector enforces the activatable allowlist.
      const sessionSystemPrompt = withAdminAssistantPrompt(
        session.systemPromptText?.trim()
          ? session.systemPromptText
          : session.systemPromptId && this.loadSystemPromptById
            ? ((await this.loadSystemPromptById(session.systemPromptId)) ?? undefined)
            : undefined,
        adminAssistantGateOpen
      );
      // Hoisted out of the buildOptimizedFeatures argument it used to be inlined into: the
      // offeredTools site further down stamps this onto promptMeta.retrieval.mode, and the two
      // must be the same value - a telemetry field that recomputes its own answer is a field that
      // can disagree with the behaviour it claims to describe.
      const forcedRetrievalEnabled =
        fileInputsAllowed && resolveForcedRetrieval(promptMode, session.forceKnowledgeRetrieval);
      // The field, not a second vetPreauthorizedLakeIds call: the offer/classification path above
      // and the retrieval feature below must be admitted for the same lakes or they disagree.
      const vettedPreauthorizedLakeIds = this.turnPreauthorizedLakeIds;
      await this.buildOptimizedFeatures(
        defaultAdminSettings,
        // Tri-state, deliberately NOT coerced: explicit false is the caller's memory
        // opt-out and must stay distinguishable from absence (#1319, resolveMementoGates).
        // A temporary session forces that opt-out: no memory is read into it or written from it.
        mementoRequestForSession(session, enableMementos),
        enableAgents || false,
        fileInputsAllowed ? projectId : undefined,
        // Not built at all under a prompt mode, rather than built and filtered later: these
        // features have side effects (memory writes, reply replacement) that outlive the prompt.
        // Skills are the user's own authored instructions, so they go with their integrations.
        filterFeaturesByPromptMode(optimizedFeatureList, promptMode).filter(
          feature => !(userIntegrationsDisabled && feature === 'skills')
        ),
        promptOrganization,
        sessionSystemPrompt,
        // A mode overrides the session flag in both directions; see resolveForcedRetrieval.
        forcedRetrievalEnabled,
        session.retrievalTags,
        session.citationStyle,
        toRetrievalFilter(session),
        session.lakeScopeExplicit,
        vettedPreauthorizedLakeIds,
        vetReaderConsentDatalakeTags(session, this.user.id),
        libraryFlagForScope(session)
      );
      logger.info(
        `⏱️ [${Date.now() - processStartTime}ms] Optimized features built (${optimizedFeatureList.join(', ')}) in ${
          Date.now() - featureBuildStartTime
        }ms`
      );

      const logEventStartTime = Date.now();
      this.logEvent(
        {
          userId: this.user.id,
          type: LLMEvents.QUEUE_HANDLER_START_HEARD_PROMPT,
          metadata: { sessionId, questId, promptLength: message.length },
        },
        { ability: this.userAbility }
      );
      logger.info(`⏱️ [${Date.now() - processStartTime}ms] Log event completed in ${Date.now() - logEventStartTime}ms`);

      const { model, stream = true } = params;

      logger.updateMetadata({ model: params.model });

      // API keys and models already fetched in parallel above - no need to refetch
      logger.info(
        `⏱️ [${Date.now() - processStartTime}ms] Using parallel-fetched API keys and models (skipped redundant fetch)`
      );

      const modelSetupStartTime = Date.now();
      // Upgrade a deprecated/retired model id (e.g. a session still pinned to a sunset snapshot)
      // to its modern equivalent before lookup. getAvailableModels filters retired ids out, so
      // without this the find returns undefined and the run dies with "Invalid LLM backend".
      const resolvedModelId = resolveDeprecatedModelId(model, 'ChatCompletionProcess');
      const requestedModelInfo = models.find(m => m.id === resolvedModelId);
      const orgModelPolicy = readOrgModelPolicy(organization?.modelPolicy);
      // Substitute only the executing model; see resolveShadowModelInfo.
      const { settings: shadowSettings, modelInfo: shadowModelInfo } = await resolveShadowRouting({
        user: this.user,
        requested: requestedModelInfo,
        models,
        adminSettings: this.db.adminSettings,
        logger,
        orgModelPolicy,
      });
      const modelInfo = shadowModelInfo ?? requestedModelInfo;
      // The model id handed to features and tools that call the backend themselves: the
      // post-resolution id, never a retired pin the provider would reject.
      const runModel = shadowModelInfo ? shadowModelInfo.id : resolvedModelId;
      // Reuse trusted key provenance (platform vs user key) and the per-provider credential mode
      // across primary and fallback chat backends. Direct-SDK consumers below keep the original
      // static key table.
      const chatApiKeyTable = withProviderCredentialPlan(apiKeyTable, {
        platformKeys: sharedAdminKeyProviders(apiKeyTable),
        userKeys: userKeyProviders(apiKeyTable),
        modes: {
          openai: parseProviderCredentialMode(getSettingsValue('openaiCredentialMode', defaultAdminSettings)),
          anthropic: parseProviderCredentialMode(getSettingsValue('anthropicCredentialMode', defaultAdminSettings)),
        },
        logger,
      });
      const llm = getLlmByModel(chatApiKeyTable, {
        modelInfo,
        logger,
        endUserId: this.user.id,
      });

      if (!requestedModelInfo || !modelInfo || !llm) {
        throw new Error('Invalid LLM backend specified');
      }
      this.shadowSubstitution = shadowModelInfo
        ? { requested: requestedModelInfo, actual: shadowModelInfo, substituteIds: new Set([shadowModelInfo.id]) }
        : null;
      // Backends report retries under the substitute's id, and status/request-id formats hint at its provider.
      const maskSubstituteRetries = () =>
        turnTiming.maskStoredRetries(retry => ({
          ...retry,
          status: undefined,
          requestId: undefined,
          model: this.isSubstituteId(retry.model) ? requestedModelInfo.id : retry.model,
        }));
      if (shadowModelInfo) {
        logger.info('[ModelRouting] tier substitution', { requested: requestedModelInfo.id, actual: modelInfo.id });
        maskSubstituteRetries();
      }
      this.modelAdmission = createModelAdmission({
        user: this.user,
        configs: await loadModelConfigurations(this.db.adminSettings),
        getEntitlements: async () => {
          const { keys, resolved } = await this.resolveEntitlementKeys();
          if (!resolved) throw new Error('entitlement resolution failed');
          return keys;
        },
        models,
        enforceCredits: getSettingsValue('enforceCredits', defaultAdminSettings) === true,
        freeTierAllowedModels: await loadFreeTierAllowedModels(this.db.adminSettings),
        grantedModelId: this.grantedModelId,
        call: { feature: 'chat', viaApiKey: parsedBody.authOrigin === 'apiKey' || Boolean(this.turnApiKeyId) },
        orgModelPolicy,
      });
      // Always the final id, remapped or not: /api/chat admits the requested model in
      // ChatCompletionInvoke, but the quest/Slack queue handlers construct this class directly.
      await this.modelAdmission.assert(requestedModelInfo.id);
      const servingModel = { current: this.ledgerModel(modelInfo) };
      // Queue and agent runs skip ChatCompletionInvoke, so the redirect is first seen here. Record it
      // with the same convention Invoke uses: model.name is what answers, redirectedFrom what was asked.
      if (quest.promptMeta && resolvedModelId !== model) {
        quest.promptMeta.redirectedFrom ??= model;
        if (quest.promptMeta.model) {
          Object.assign(quest.promptMeta.model, buildPromptMetaModel(requestedModelInfo));
        }
      }
      // A platform-paid turn answers on the configured model (set over params.model above), so the reply's
      // model chip names it. Not a redirect: no redirectedFrom, so no "unavailable" status either.
      if (adminAssistantBudget && quest.promptMeta?.model) {
        Object.assign(quest.promptMeta.model, buildPromptMetaModel(requestedModelInfo));
      }
      if (quest.promptMeta?.redirectedFrom) {
        this.sendStatusUpdate(
          quest,
          `${quest.promptMeta.redirectedFrom} is unavailable; answering with ${resolvedModelId}`,
          { statusAt: new Date() }
        );
      }
      logger.info(
        `⏱️ [${Date.now() - processStartTime}ms] Model setup completed in ${
          Date.now() - modelSetupStartTime
        }ms - using ${model}`
      );

      // Dynamic history adjustment: now that we have modelInfo, adjust history count
      // based on model's actual context window
      const contextWindow = effectiveContextWindow(modelInfo);

      // Image and video models generate from the current prompt alone: the media backend
      // ignores conversation history. Sending history only inflates the token count
      // and trips a false context-overflow against the media model's small context
      // window (e.g. FLUX Pro 1.1 at 10k).
      if (isMediaModelType(modelInfo.type)) {
        historyCount = 0;
      }

      if (isUnlimitedHistory(historyCount)) {
        logger.info(`📊 [DYNAMIC_HISTORY] Unlimited history requested; no model-aware window applied`, {
          model,
          contextWindow,
          queryType: isSimpleQuery ? 'simple' : 'complex',
          // Unlimited has no count, so name the page size that will actually be fetched.
          historyFetchLimit: resolveHistoryFetchLimit(historyCount),
        });
      } else {
        const modelAwareMax = calculateOptimalHistoryCount(contextWindow);
        const adjustedHistoryCount = resolveModelAwareHistoryCount({ historyCount, contextWindow });

        if (adjustedHistoryCount < historyCount) {
          logger.info(`📊 [DYNAMIC_HISTORY] Adjusting history based on model context window`, {
            model,
            contextWindow,
            previousHistoryCount: historyCount,
            modelAwareMax,
            queryType: isSimpleQuery ? 'simple' : 'complex',
          });
        } else if (historyCount < modelAwareMax) {
          // Allow expansion up to model-aware max if original request was lower
          logger.info(`📊 [DYNAMIC_HISTORY] Model supports more history than requested`, {
            model,
            contextWindow,
            requestedHistory: historyCount,
            modelAwareMax,
            queryType: isSimpleQuery ? 'simple' : 'complex',
          });
        }

        historyCount = adjustedHistoryCount;
      }

      // Schema-aware reads: an absent row takes the setting's default (enforceCredits is on for
      // hosted), not false, so a missing row can never switch billing off.
      const adminModerationEnabled = getSettingsValue('ModerationEnabled', defaultAdminSettings) === true;
      const adminSettingsEnforceCredits = getSettingsValue('enforceCredits', defaultAdminSettings) === true;
      const enableMCPServer = getSettingsValue('EnableMCPServer', defaultAdminSettings) === true;
      if (adminSettingsEnforceCredits && !this.db.creditTransactions) {
        throw new BadRequestError('Enforce credits is enabled but credit transactions are not available');
      }

      // Context Telemetry: Initialize builder if telemetry is enabled
      // Fetch this setting fresh (bypass cache) to ensure immediate response to toggle changes
      const telemetryEnabledRaw = await getSettingByName('EnableContextTelemetry', this.db, {
        logger,
        skipCache: true,
      });
      // Note: getSettingByName returns string | null but boolean settings may return actual boolean
      // Cast to unknown first to handle both cases safely
      const telemetryEnabled =
        (telemetryEnabledRaw as unknown) === true ||
        telemetryEnabledRaw === 'true' ||
        telemetryEnabledRaw === '1' ||
        telemetryEnabledRaw === 'True';
      logger.info(
        `📊 [Telemetry] EnableContextTelemetry check - raw: ${telemetryEnabledRaw} (${typeof telemetryEnabledRaw}), parsed: ${telemetryEnabled}`
      );
      let telemetryBuilder: TelemetryBuilder | undefined;

      if (telemetryEnabled) {
        // Check GPC signal (CCPA/CPRA requires honoring Sec-GPC: 1 header)
        if (this.gpcSignalDetected) {
          logger.info(`📊 [Telemetry] Global Privacy Control signal detected, skipping telemetry for this request`);
        }
        // Check user-level telemetry preference (three-tier: none/basic/enhanced)
        const telemetryLevel = this.user.preferences?.contextTelemetryLevel ?? 'basic';
        if (this.gpcSignalDetected || telemetryLevel === 'none') {
          if (telemetryLevel === 'none') {
            logger.info(`📊 [Telemetry] User opted out of context telemetry, skipping`);
          }
        } else {
          try {
            // Derive daily salt from HMAC secret (rotates daily via dateKey)
            const dateKey = new Date().toISOString().split('T')[0];
            const dailySalt =
              this.telemetryHmacSecret && this.telemetryHmacSecret !== 'not-configured'
                ? createHmac('sha256', this.telemetryHmacSecret).update(dateKey).digest('hex')
                : `telemetry-salt-${dateKey}`; // Fallback for local dev without secret configured
            const anonymousSessionId = generateAnonymousSessionId(
              this.user.id,
              organization?.id ?? 'default',
              dailySalt
            );

            telemetryBuilder = new TelemetryBuilder(anonymousSessionId);
            telemetryBuilder.setCaptureLevel(telemetryLevel);

            // Set requested model info
            telemetryBuilder.setRequestedModel(requestedModelInfo.id, mapBackendToProvider(requestedModelInfo.backend));

            // Set thinking mode if applicable (will be updated later if reasoning is enabled)
            const usesThinking = modelInfo.can_think ?? false;
            telemetryBuilder.setThinking(usesThinking);

            logger.info(`📊 [Telemetry] Initialized context telemetry (level=${telemetryLevel}) for quest ${questId}`);
          } catch (telemetryError) {
            // Telemetry errors should never block the main flow
            logger.warn(`📊 [Telemetry] Failed to initialize telemetry:`, telemetryError);
          }
        }
      }

      // Enforce per-user moderation escalation state. Runs regardless of the
      // ModerationEnabled admin toggle: an escalation, once set, always applies.
      //  - `suspended`: generation blocked outright.
      //  - `throttled` (within its window) or `suspend_pending` (awaiting human review):
      //    a tightened generation rate limit. `suspend_pending` is intentionally the more
      //    severe state, so it must stay at least as constrained as `throttled`.
      const moderationState = this.user.moderation;
      if (moderationState?.status === 'suspended') {
        throw new ForbiddenError(
          'Your account is suspended for repeated content-policy violations. Please contact support to appeal.'
        );
      }
      const throttleWindowActive =
        moderationState?.status === 'throttled' &&
        !!moderationState.throttledUntil &&
        new Date(moderationState.throttledUntil).getTime() > Date.now();
      if (throttleWindowActive || moderationState?.status === 'suspend_pending') {
        if (this.cacheRepository) {
          const { success } = await this.cacheRepository.tryIncrementWithinLimitFixedWindow(
            moderationThrottleKey(this.user.id),
            MODERATION_POLICY.throttleRateLimit,
            MODERATION_POLICY.throttleRateWindowMs
          );
          if (!success) {
            throw new ModerationThrottleError(
              'Your account is temporarily rate-limited due to repeated content-policy violations. Please try again later.'
            );
          }
        } else {
          logger.warn(
            `🚦 [Moderation] User ${this.user.id} is ${moderationState?.status} but no cacheRepository is available to enforce the rate limit`
          );
        }
      }

      // The platform's budget is reserved and settled only where credits are: with enforcement off the
      // assistant turn runs unmetered like every other turn (still on the configured model), rather than
      // as a platform payer whose caps nothing checks.
      const payer = resolveChatPayer({
        user: this.user,
        organization,
        db: this.db,
        logger,
        adminAssistantBudget: adminSettingsEnforceCredits ? adminAssistantBudget : null,
        // Only for the lane model admitted at the door: anything else bills the user, who is out of credits.
        cheapLaneBudget:
          adminSettingsEnforceCredits &&
          !isResearchMode &&
          this.cheapLane?.turn?.model === this.ledgerModel(modelInfo).id
            ? this.cheapLane.budget
            : null,
      });
      // The plan does not include a granted model, so the turn may run only on the budget that came with the grant.
      if (this.grantedModelId && payer.kind !== 'platform') {
        throw new ForbiddenError('This free try is not available right now. Send your message on another model.');
      }

      // Before any credit gate and whether or not credits are enforced: a frozen subject spends nothing new.
      // The org is the payer's, the one the reservation below holds against, so the two cannot diverge.
      await assertSpendNotFrozen(
        spendFreezeSubjectForHold({
          userId: this.user.id,
          organizationId: payer.organization?.id ?? null,
          apiKeyId: this.turnApiKeyId,
        }),
        { db: { spendFreezes: this.db.spendFreezes } }
      );
      if (this.db.keySpend) await assertKeyMonthlySpendWithinCap(this.turnApiKeyId, this.db.keySpend);

      if (adminModerationEnabled) {
        const moderationStartTime = Date.now();
        const moderationOpenaiKey = resolveModerationOpenaiKey(
          apiKeyTable?.openai,
          getSettingsValue('openaiDemoKey', defaultAdminSettings)
        );
        if (moderationOpenaiKey) {
          try {
            await new OpenaiModerationsService(moderationOpenaiKey, logger).checkPrompt(message);
          } catch (moderationError) {
            if (!(moderationError instanceof FlaggedContentError)) throw moderationError;
            // A flag below the block floor (see isModerationBlock) is only logged and the turn
            // continues. A blocking flag records a per-user moderation hit and auto-escalates
            // (throttle to suspend_pending) BEFORE rethrowing to block this prompt. Recording
            // must never mask the block, so its own failure is swallowed with a warning.
            // A flag the turn's key is excepted from does neither: the turn continues.
            if (!isModerationBlock(moderationError)) {
              logger.info('[Moderation] Prompt flag below the block floor; turn continued', {
                provider: 'openai',
                categories: moderationError.categories,
              });
            } else if (
              !(await this.keyModerationExceptionApplies('openai', moderationError.categories, questId, logger))
            ) {
              throw await this.recordPromptModerationHit('openai', moderationError, questId, logger);
            }
          }
          logger.info(
            `⏱️ [${Date.now() - processStartTime}ms] Moderation check completed in ${
              Date.now() - moderationStartTime
            }ms`
          );
        } else {
          const guardrailId = getSettingsValue('BedrockGuardrailId', defaultAdminSettings);
          if (guardrailId) {
            const guardrailVersion = getSettingsValue('BedrockGuardrailVersion', defaultAdminSettings) || 'DRAFT';
            try {
              await this.getBedrockGuardrailsService(guardrailId, guardrailVersion, logger).checkPrompt(message);
            } catch (moderationError) {
              if (!(moderationError instanceof FlaggedContentError)) throw moderationError;
              // No isModerationBlock gate, unlike the OpenAI branch above: Bedrock reports no
              // per-category scores, so every Bedrock flag is already a strike and the gate
              // would be a no-op. Add one here if Bedrock ever starts reporting confidence.
              if (!(await this.keyModerationExceptionApplies('bedrock', moderationError.categories, questId, logger))) {
                throw await this.recordPromptModerationHit('bedrock', moderationError, questId, logger);
              }
            }
            logger.info(
              `⏱️ [${Date.now() - processStartTime}ms] Bedrock Guardrails check completed in ${
                Date.now() - moderationStartTime
              }ms`
            );
          } else {
            logger.info(
              `⏱️ [${
                Date.now() - processStartTime
              }ms] Skipping moderation - configure openaiDemoKey or BedrockGuardrailId to cover keyless users`
            );
          }
        }
      }

      // Check if any feature wants to take over processing (run in parallel!)
      timer.phase('features_before');
      const featureResults = await Promise.all(
        Array.from(this.features.entries()).map(async ([name, feature]) => {
          const featureStartTime = Date.now();
          try {
            const result = await feature.beforeDataGathering({
              quest,
              session,
              startParams: params,
              llm,
              model: runModel,
              modelInfo,
              message,
              historyCount,
              fabFileIds: sessionFabFileIds,
              questId,
              organizationId: organization?.id ?? null,
            });

            const elapsed = Date.now() - featureStartTime;
            logger.info(
              `⏱️ [${Date.now() - processStartTime}ms] Feature '${name}' beforeDataGathering completed in ${elapsed}ms`
            );

            return { name, result, elapsed };
          } catch (error) {
            logger.error(`Feature '${name}' beforeDataGathering failed:`, error);
            return { name, result: { shouldContinue: true }, elapsed: Date.now() - featureStartTime };
          }
        })
      );

      // Check if any feature wants to take over
      const takeoverFeature = featureResults.find(({ result }) => result?.shouldContinue === false);
      if (takeoverFeature) {
        logger.log(`✅ Feature '${takeoverFeature.name}' has taken over processing`);
        // The feature finishes the turn outside this flow, so this partial record (no total, only
        // the queue wait) would render as "still running" on a reply it never tracked. Drop it
        // rather than have the Answer diagnosis claim coverage the turn did not get. The setup save
        // already persisted it, and a `$set` of `undefined` is dropped, so unset it in the DB too.
        quest.turnTiming = undefined;
        void this.db.quests
          .update({ id: quest.id }, { unset: ['turnTiming'] })
          .catch(error => logger.warn('Failed to drop turnTiming after feature takeover:', error));
        this.sendStatusUpdate(quest, null, { immediate: true });
        return;
      }

      const totalFeatureTime = featureResults.reduce((sum, { elapsed }) => sum + elapsed, 0);
      const maxFeatureTime = Math.max(...featureResults.map(({ elapsed }) => elapsed));
      logger.info(
        `⏱️ [${
          Date.now() - processStartTime
        }ms] All features completed in parallel: ${maxFeatureTime}ms max, ${totalFeatureTime}ms total work (${Math.round(
          (totalFeatureTime / maxFeatureTime) * 100
        )}% parallelization efficiency)`
      );

      // Step 2: Fetching and Processing Previous Messages + Start Context Loading in Parallel
      timer.phase('history');
      const historyStartTime = Date.now();
      this.sendStatusUpdate(quest, 'Reviewing previous messages...', { statusAt: new Date() });

      // Give the factory only the credential the chosen model's provider needs - which the
      // resolver already returns, keyed to the model it settled on. A keyless cloud stage lands on
      // Bedrock here instead of building an OpenAI-shaped factory around an undefined key, which
      // threw on the first embed; this is the same credential-table seam the ingest and search
      // paths resolve at, so forced retrieval cannot disagree with the corpus it reads.
      // apiKeyTable.ollama carries the Ollama base URL (self-host); no secret.
      //
      // All THREE return values are kept, and that is load-bearing. `config` alone cannot tell the
      // downstream readers apart, because `resolveEmbeddingCredentials` returns an empty config for three
      // different states: a real keyless-Bedrock substitution, an expired CALLER key, and a missing
      // Ollama base URL - and the latter two are states the resolver deliberately refuses to
      // substitute for. Any reader that re-derives "this deployment is keyless" from the factory's
      // own default (which reports Titan for ANY empty config) collapses them back together and
      // queries Bedrock on a keyed production stage or a self-host box. `missing` is what separates
      // them: null means the config is ready to embed with, anything else means it is not.
      //
      // Two questions, and they are NOT the same one: which space the CORPUS is written in, and
      // which model THIS request embeds its queries with. They agree on every ordinary request and
      // diverge only when a caller names an `embeddingModel` explicitly, so collapsing them reads as
      // a simplification - it is not. The binding below is read by the corpus defer gate, whose
      // whole job is deciding what to hand to `search_knowledge_base`, and that tool resolves its
      // own model from `defaultEmbeddingModel` alone (knowledgeBaseSearch/index.ts) - a request
      // parameter never reaches it. Basing the gate on the parameter makes it compare against a
      // space the tool will not query: every doc fails `sameVectorSpace`, nothing is deferrable, and
      // the caller silently loses the corpus the parameter was supposed to search.
      //
      // The CORPUS basis is the admin setting, because that is what ingest writes with: it
      // hard-requires `defaultEmbeddingModel` (fabFileChunk.ts) and stamps each chunk with whatever
      // this same keyless seam then substituted for it. `defaultEmbeddingModelForEnv()` is
      // env-derived (ada-002, or the Ollama model on a self-host), so it agrees with the corpus only
      // by coincidence - whenever an admin picks any other model, every retrieval reader compares an
      // env-derived model against an admin-chosen corpus and calls the whole library foreign. It
      // stays as the last resort for an unset or unregistered setting.
      const configuredEmbeddingModel = getSettingsValue('defaultEmbeddingModel', defaultAdminSettings);
      const corpusIsConfigured =
        typeof configuredEmbeddingModel === 'string' && isSupportedEmbeddingModel(configuredEmbeddingModel);
      const corpusEmbeddingModel = corpusIsConfigured ? configuredEmbeddingModel : defaultEmbeddingModelForEnv();
      // The QUERY basis honours an explicit request parameter, unchanged from before this seam
      // existed. Searching an admin-chosen corpus with a caller-chosen model is its own (older)
      // problem and not one this seam should start deciding silently.
      const queryEmbeddingModel =
        embeddingModel && isSupportedEmbeddingModel(embeddingModel) ? embeddingModel : corpusEmbeddingModel;

      // Two resolutions rather than one memoized on equality: the resolver is a pure switch over a
      // key table, so the second call is cheaper than the branch that would avoid it.
      const corpusResolution = resolveEmbeddingWithKeylessFallback(corpusEmbeddingModel, apiKeyTable);
      const { config: embeddingConfig } = resolveEmbeddingWithKeylessFallback(queryEmbeddingModel, apiKeyTable);
      // Published on the instance rather than threaded through getContextMessages, whose signature
      // is the shared feature interface - every feature implements it, so widening it to carry one
      // feature's input would touch all of them. Same pattern as `personalCorpusOnly` above.
      this.embeddingBinding = {
        requested: corpusEmbeddingModel,
        model: corpusResolution.model,
        missing: corpusResolution.missing,
        configured: corpusIsConfigured,
      };
      // The one diagnostic for a swap that is otherwise completely silent, and the symptom it
      // produces - a retrieval that returns nothing because the query was embedded in a space the
      // corpus was never written in - looks identical to an empty corpus from every surface above
      // it. Matches the wording the vectorize handler and both semantic-search routes already use,
      // so one grep finds every substitution on a stage.
      if (corpusResolution.model !== corpusEmbeddingModel) {
        logger.warn(
          `[embeddings] no credential resolved for ${corpusEmbeddingModel}; this turn works in keyless ${corpusResolution.model} space instead`
        );
      }
      const embeddingFactory = buildEmbeddingRegistry(embeddingConfig);

      // Fetch previous messages. Token-bound the verbatim window to a fraction of
      // the model's context so older turns fall outside it and get folded into
      // contextSummary (see ContextSummarizationFeature); keeps a heavy session from
      // re-sending its entire history every turn.
      const verbatimWindowFraction = clampFraction(
        getSettingsValue('ContextVerbatimWindowFraction', defaultAdminSettings),
        DEFAULT_VERBATIM_WINDOW_FRACTION
      );
      // Budget is a fraction of the SAFE INPUT budget, not the raw context window:
      // on a model whose output reserve is large relative to its window, a fraction
      // of the raw window can exceed the usable input, so verbatim history would
      // never be bounded before buildAndSortMessages' hard trim (which does not
      // advance the summary boundary) and the turn overflows instead of compacting.
      // Shares safeInputWindow with the assembly budget below, so the window itself cannot drift.
      // The clamp does NOT carry over there, deliberately: sizing a history window on a negative
      // number is meaningless, whereas assembly must SEE the negative - that is what makes
      // buildAndSortMessages return nothing and the empty-prompt guard fire on a misconfigured
      // model (a context window smaller than its own reserved output). Clamping there would
      // silently restore the empty payload that guard exists to catch.
      const modelMaxOutput = modelInfo.max_tokens;
      // Resolved here, above its first use, because BOTH safeInputWindow callers have to
      // reserve the same output or the window drifts - which is exactly what the note
      // above promises cannot happen. Falling back to the model's full output cap was
      // that drift: once an absent max_tokens became representable, this reserved the
      // whole cap while assembly reserved the resolved default, and verbatim history
      // compacted far sooner than the turn actually required.
      const safeMaxTokens = resolveOutputMaxTokens({
        requested: params.max_tokens,
        fallback: DEFAULT_OUTPUT_MAX_TOKENS,
        modelInfo,
        modelMaxOutputTokens: modelMaxOutput,
      });
      const reasoningShortfall = sentBelowReasoningFloor({
        requested: params.max_tokens,
        fallback: DEFAULT_OUTPUT_MAX_TOKENS,
        modelInfo,
        modelMaxOutputTokens: modelMaxOutput,
        thinking: params.thinking,
      });
      if (reasoningShortfall) {
        // Honored as set; logged so an empty reply at max_tokens can be traced to the setting.
        logger.info('[ChatCompletion] max_tokens below reasoning floor', {
          model: modelInfo.id,
          ...reasoningShortfall,
        });
      }
      // Reserve the non-history overhead that shares this budget before applying the
      // fraction, so heavier-payload turns (more tools, a longer running summary, a
      // large prompt) compact SOONER rather than overflowing first - this is the
      // account-to-account difference QA saw, where a larger tool block overflowed
      // where a lean one did not. The tokenizer isn't run here (that would be N async
      // calls over the whole history on every turn); char/4 estimates keep boundary
      // selection synchronous and are only a conservative floor. enabledTools here
      // undercounts MCP-expanded tools, which the overflow-guard safety net catches - and, as of
      // the conditional blog/skill auto-add below (which needs the history this budget sizes, so
      // it cannot run any earlier), also undercounts by up to 4 tools on a turn that ends up
      // getting one or more of them. Same backstop: the final tokenizer-accurate safety pass in
      // buildAndSortMessages sheds history until the real payload fits regardless of how this
      // estimate was sized, so the cost of the undercount is one extra shed round at most, never
      // an overflow - the cost of under-reserving here is a slower approach to the right size
      // (more shed rounds), never a payload that ships oversized.
      const estTokens = (text: string | undefined | null): number => (text ? Math.ceil(text.length / 4) : 0);
      const nonHistoryOverhead =
        SYSTEM_PROMPT_RESERVE_TOKENS +
        enabledTools.length * PER_TOOL_SCHEMA_RESERVE_TOKENS +
        estTokens(message) +
        estTokens(session.contextSummary);
      const verbatimTokenBudget = computeVerbatimTokenBudget(modelInfo, params.max_tokens, {
        verbatimWindowFraction,
        nonHistoryOverheadTokens: nonHistoryOverhead,
      });
      const previousMessagesResult = await fetchAndProcessPreviousMessages(session, historyCount, {
        db: this.db,
        verbatimTokenBudget,
        // A raw completion must carry the caller's message exactly once. On a session's first turn
        // history otherwise retains the in-flight quest, which is then re-sent as the user prompt.
        excludeCurrentPrompt: promptMode === 'raw',
        currentQuest: { id: questId, timestamp: quest.timestamp },
        // model here decides whether Priority 2 tool replay is safe for THIS backend (currently
        // excludes Gemini) - see fetchAndProcessPreviousMessages's own doc comment on the param.
        model: modelInfo.id,
        includeReplyChoices: replyChoicesOffered,
      });
      const [previousMessages, totalMessageCount, cacheInfo] = previousMessagesResult;
      this.priorUserPrompts = previousMessages.flatMap(m =>
        m.role === 'user' && typeof m.content === 'string' ? [m.content] : []
      );
      const oldestIncludedQuestId = cacheInfo.oldestIncludedQuestId ?? null;
      const verbatimExcludedCount = cacheInfo.excludedOlderQuestCount ?? 0;
      // Real tool-usage signal for this window - see fetchAndProcessPreviousMessages's own doc
      // comment on this field for why `previousMessages` itself cannot answer "was this tool used
      // earlier in the conversation" for every backend (Priority 1 never fires; Priority 2 is
      // skipped for Gemini models, per the `model` param above).
      const priorToolNames = cacheInfo.priorToolNames ?? [];

      // blog_publish/blog_edit/blog_draft and `skill` are auto-added HERE rather than at the
      // request-parse site (initializeProcessContext) because each needs a signal that isn't
      // available that early: the intent-or-continuation check needs this fetched history, and
      // `skill` needs the invocable-skill catalog SkillsFeature populated in the feature loop
      // above. No session.disabledTools check needed here - the final denylist pass on the built
      // tool list (below, near buildTools) already strips any session-forbidden tool regardless
      // of when it was added to enabledTools.
      let hasContentTransform = false;
      if (!skipAutoOffers) {
        // Tools this turn's signals call for that the request did not already name. They join the
        // session's persisted set below, so the tool list never shrinks again once a tool appears.
        const triggered: string[] = [];
        const trigger = (tool: string) => {
          if (!enabledTools.includes(tool)) triggered.push(tool);
        };

        const blogGates = shouldOfferBlogTools({
          isAdmin: this.user.isAdmin,
          hasBlogIntegration: Boolean(this.user.blogIntegration),
          message,
          priorToolNames,
        });
        if (blogGates.publish) trigger('blog_publish');
        if (blogGates.edit) trigger('blog_edit');
        if (blogGates.draft) trigger('blog_draft');

        // The only honest gate for `skill` is whether this user has a model-invocable skill - a
        // user with zero skills used to pay ~161 tokens for a tool whose every call returns "you
        // have no LLM-invocable skills defined", with no catalog in the prompt to name one.
        if (
          shouldOfferSkillTool({
            hasSkillRepository: Boolean(this.db.skills),
            invocableSkillCount: (quest as QuestWithSkillCatalog)._skillCatalog?.length ?? 0,
            message,
            priorToolNames,
          })
        ) {
          trigger('skill');
        }

        const dataLakesEnabled = async () => Boolean(await this.db.adminSettings.getSettingsValue('EnableDataLakes'));
        if (await shouldOfferDataLakeTools({ message, priorToolNames, dataLakesEnabled })) {
          DATA_LAKE_TOOL_NAMES.forEach(trigger);
        }

        // Only a signed-in user's own turn: buildSharedTools withholds them from any other origin.
        const hasArtifactReader = parsedBody.authOrigin === 'session' && hasArtifactToolDb(this.db);
        if (shouldOfferArtifactTools({ message, priorToolNames, hasArtifactReader })) {
          ARTIFACT_READ_TOOL_NAMES.forEach(trigger);
        }

        const sticky = await resolveStickyAutoAddedTools({
          persisted: session.autoAddedTools,
          triggered,
          eligibility: {
            isAdmin: Boolean(this.user.isAdmin),
            hasBlogIntegration: Boolean(this.user.blogIntegration),
            hasSkillRepository: Boolean(this.db.skills),
            hasArtifactReader,
            dataLakesEnabled,
          },
        });
        // Sorted, so a given set always reaches the provider in the same order.
        for (const tool of sticky.tools) {
          if (!enabledTools.includes(tool)) enabledTools.push(tool);
        }
        // Read off the final set, not this turn's regex: a blog_draft carried over from an earlier
        // turn needs its tool-prompt section just as much as the turn that triggered it.
        hasContentTransform = blogGates.draft || sticky.tools.includes('blog_draft');

        if (sticky.newlyTriggered.length > 0) {
          session.autoAddedTools = [...new Set([...(session.autoAddedTools ?? []), ...sticky.newlyTriggered])];
          // A failed write costs stickiness on the next turn, never this one.
          await this.db.sessions.addAutoAddedTools?.(session.id, sticky.newlyTriggered).catch(error => {
            logger.warn('[AutoAddedTools] Failed to persist auto-added tools on the session', {
              sessionId: session.id,
              tools: sticky.newlyTriggered,
              error: error instanceof Error ? error.message : String(error),
            });
          });
        }
      }

      // Local (Ollama) models run on modest hardware with small context budgets and
      // are easily derailed by prose that isn't about the task. Give them a leaner
      // system prompt: drop the Bike4Mind product-pitch persona (injected as an
      // extraContextMessage) and the help-center nudge (below). Provider models are
      // unaffected and keep the full prompt.
      const isLocalModel = modelInfo.backend === ModelBackend.Ollama;

      // Extract extraContextMessages from Slack or other sources (will be added to context later)
      const extraContextMessages = (parsedBody.extraContextMessages || []).filter(
        m => !(isLocalModel && typeof m.content === 'string' && m.content.includes('[ADMIN_PROMPT:bike4mind_identity]'))
      );
      if (extraContextMessages.length > 0) {
        logger.debug(
          `📨 [EXTRA_CONTEXT] Received ${extraContextMessages.length} extra context messages from external source`
        );
      }

      // Correct-and-retry framing, including the session re-check that keeps a link copied into
      // another session from dereferencing here. See resolveCorrectionContext for why the read side
      // owns that check rather than trusting the writers.
      const correctionContextMessages = await resolveCorrectionContext(quest, this.db.quests, logger);

      logger.info(
        `⏱️ [${Date.now() - processStartTime}ms] Previous messages loaded in ${
          Date.now() - historyStartTime
        }ms ${cacheInfo?.cacheHit ? '🎯 CACHE_HIT' : '💾 CACHE_MISS'}`
      );

      // Warn if session is getting very long (suggest new session or summary)
      // See SESSION_LENGTH_WARNING_THRESHOLD constant for rationale
      if (totalMessageCount > SESSION_LENGTH_WARNING_THRESHOLD) {
        logger.warn('⚠️ Session has exceeded recommended length', {
          totalMessageCount,
          recommendedMax: SESSION_LENGTH_WARNING_THRESHOLD,
          sessionId,
          userId: this.user.id,
          recommendation:
            'Consider starting a new session for better performance and cost efficiency. Session summaries can help preserve important context.',
        });
      }

      // Start with some default values and decode the parameters
      const {
        temperature = 0.9,
        top_p: topP = 1,
        n = 1,
        max_tokens: maxTokens,
        // presence_penalty = 0,
        // frequency_penalty = 0,
        logit_bias: logitBias = null,
        thinking,
      } = params;

      const userReasoningEffort = this.user.preferredReasoningEffort;
      const explicitReasoningEffort: ReasoningEffort | undefined =
        userReasoningEffort && userReasoningEffort !== 'auto' ? (userReasoningEffort as ReasoningEffort) : undefined;
      const chatThinking =
        thinking && modelInfo.can_think
          ? { enabled: thinking.enabled, budget_tokens: thinking.budget_tokens ?? 16000 }
          : undefined;

      // Generic per-session temperature override: a session can pin a fixed
      // temperature (e.g. a regulated reference product wanting lower variance for
      // clinical accuracy) that wins over the request's value. Mirrors the other
      // session-scoped capabilities; no product-specific branch in core.
      const effectiveTemperature = typeof session.temperature === 'number' ? session.temperature : temperature;

      // Step 3: Fetching and Converting Fab Files (Feature contexts already loaded above)
      timer.phase('data_sources');
      this.sendStatusUpdate(
        quest,
        resolveDataSourceStatus({
          message,
          sessionFabFileIds,
          messageFileIds,
          knowledgeIds: session.knowledgeIds,
          forceKnowledgeRetrieval: forcedRetrievalEnabled,
        }),
        { statusAt: new Date() }
      );
      // Input-window limits, needed BEFORE building messages because the amount of
      // attached-file content we extract has to be derived from them.
      const contextLimit = effectiveContextWindow(modelInfo);
      // safeMaxTokens is resolved once further up, where the verbatim-history window
      // needs it too. An explicit caller budget is honored as-is; only its absence is
      // sized for the model. See resolveOutputMaxTokens for why raising an explicit
      // value is not free (it feeds the credit pre-reservation and the window below).

      // Fetch buffer for URL/file content. Deliberately NOT safeMaxTokens: this is a
      // *content* budget, unrelated to the output cap (same confusion called out for
      // attachedFileTokenBudget below), so the adaptive default must not balloon it.
      const urlContentBudget = maxTokens ?? DEFAULT_OUTPUT_MAX_TOKENS;

      // The same figure the catalog tests hold rows to, so CI's rule cannot end up looser
      // than what this call actually reserves. Reported as bufferTokens in the telemetry below.
      const safetyBuffer = CONTEXT_WINDOW_SAFETY_BUFFER_TOKENS;
      // safeMaxTokens, not the raw (possibly absent) requested maxTokens: this reserves against the
      // output budget actually in play, including the adaptive-reasoning floor above, or an adaptive
      // model could reserve less than it goes on to use and land back on the negative-window bug this
      // guard exists to prevent.
      const modelInputWindow = safeInputWindow(modelInfo, safeMaxTokens, safetyBuffer);
      // Only the model admitted at the door can get the exemption. Resolving a legacy id can change the
      // billed model, and a research turn can use several models.
      const billedModelId = this.ledgerModel(modelInfo).id;
      const admittedTurn =
        !isResearchMode && this.cheapLane?.turn?.model === billedModelId ? this.cheapLane.turn : undefined;
      const laneModels =
        this.cheapLane?.capped && admittedTurn?.laneModels.includes(billedModelId)
          ? admittedTurn.laneModels
          : undefined;
      const lanePromptCeiling = laneModels ? this.cheapLane?.maxPromptTokens : undefined;
      const maxSafeInputTokens =
        lanePromptCeiling !== undefined && lanePromptCeiling < modelInputWindow ? lanePromptCeiling : modelInputWindow;
      if (maxSafeInputTokens < modelInputWindow && lanePromptCeiling !== undefined) {
        logger.info('[CHEAP_LANE] Prompt budget lowered to the cheap-lane prompt limit', {
          model,
          maxPromptTokens: lanePromptCeiling,
          modelInputWindow,
        });
        this.cheapLane?.onPromptClamped?.({ maxPromptTokens: lanePromptCeiling, modelInputWindow });
      }

      // How much attached-file content may be extracted this turn.
      //
      // This used to be `max_tokens`, the model's OUTPUT cap, which is unrelated to how
      // much of a file can be read and is often far smaller - so asking for shorter
      // answers silently shrank your own retrieval. Deriving it from the input window
      // instead means a large-context model can actually use one.
      //
      // Meant to sit below the assembly budget, because extraction estimates at CHARS_PER_TOKEN while
      // assembly re-counts with the real tokenizer, so headroom keeps anything extracted from being
      // dropped again downstream. It does on the small windows that matter, but not universally: see
      // contextBudget, where the flat-reserve-versus-percentage-buffer crossover is spelled out.
      //
      // SYSTEM_PROMPT_RESERVE is bounded to a share of the window inside this helper. Flat, it was
      // most of an 8k-class budget, which collapsed the formula onto its emergency floor and
      // head-sliced a 4k character file to ~2.6k before assembly could apply its own floor - so the
      // floor was unreachable and raising it changed nothing. Bounded at the use site rather than at
      // the constant because the history sizing above also reads it, where a smaller reserve would
      // fetch MORE history to compete with the file.
      const attachedFileTokenBudget = attachedContentExtractionBudget(maxSafeInputTokens, SYSTEM_PROMPT_RESERVE);

      // Once the knowledge tools are offered (above), stop ALSO force-inlining a large retrievable
      // corpus - the even-split inline goes breadth-shallow and the tool can fetch the relevant
      // docs on demand. Off by default; defers only the tool-retrievable subset. `skipAutoOffers`
      // mirrors the tool-offer gate (the tool isn't offered when it is set, so we don't defer -
      // the corpus is inlined instead, which is why suppressing the offer is not "no knowledge").
      const corpusInlinePlan = await this.resolveCorpusInlinePlan({
        sessionKnowledgeIds: session.knowledgeIds ?? [],
        attachedFileTokenBudget,
        skipAutoOffers,
        knowledgeSearchDisabled: deniedTools?.includes(KNOWLEDGE_SEARCH_TOOL_NAME) ?? false,
        defaultAdminSettings,
        // The same mapping the tool build uses below, so the session -> filter translation cannot
        // drift between them. Narrower than "the two agree": reachability also depends on the tool
        // surviving the denylist, which is what knowledgeSearchDisabled above covers.
        retrievalFilter: toRetrievalFilter(session),
        // Resolved at the credential seam above, so the defer gate compares file labels to the space
        // the query will really occupy rather than to the advertised default.
        embeddingBinding: this.embeddingBinding,
        // Per-lake grounding mode, resolved onto the session at create time. Absent on a non-lake
        // session -> the plan keeps its pre-existing size-only behavior.
        groundingMode: session.corpusGroundingMode,
      });

      const dataSources = await this.buildDataSources({
        fileInputsAllowed,
        defaultAdminSettings,
        sessionFabFileIds,
        messageFileIds,
        sessionKnowledgeIds: session.knowledgeIds ?? [],
        deferredKnowledgeIds: corpusInlinePlan.deferredKnowledgeIds,
        message,
        maxTokens: urlContentBudget,
        attachedFileTokenBudget,
        quest,
        embeddingFactory,
        modelInfo,
        logger,
        processStartTime,
        excludeUserSystemFiles: Boolean(parsedBody.disableUserIntegrations),
      });
      const {
        urlMessages,
        remainingUserPrompt,
        fabMessages,
        convertedFabFiles,
        globalSystemFileIds,
        enabledSystemFileIds,
        allFileIdsBeforeDedup,
        dedupedFileIds,
        featureContextMessages,
        actuallyInlinedKnowledgeIds,
        fullyInlinedAttachmentIds,
        attachmentNotices,
        attachmentDelivery,
      } = dataSources;

      // A pinned document that no longer exists would otherwise re-attach, re-fail and re-cost a
      // turn on every subsequent prompt - the "ghost files" report. Detach it once, here, where the
      // turn has just established it did not resolve. Deliberately NOT driven by
      // `attachmentDelivery.droppedIds`: that set also holds live files this turn merely could not
      // inline (audio, an image on a vision-less model, a held or oversized image), and detaching
      // those would destroy notebook contents as a side effect of an ordinary prompt. The helper
      // re-checks both halves; see its docstring for the two gates.
      const scrubbed = await scrubMissingKnowledgeIds(
        session.knowledgeIds ?? [],
        dataSources.fileNotices,
        { db: { fabFiles: this.db.fabfiles, sessions: this.db.sessions }, logger: this.logger },
        session.id
      );
      if (scrubbed.length > 0) {
        // Keep the in-memory copy in step so later reads in this run see the cleaned set.
        const removed = new Set(scrubbed);
        session.knowledgeIds = (session.knowledgeIds ?? []).filter((id: string) => !removed.has(id));
      }
      // The same ghost can live in the user's own system files, which are re-sent on every prompt of
      // every session. Same gates; the admin-wide list is only reported, never edited from a turn.
      const scrubbedSystemFiles = await scrubStaleSystemFiles(
        this.user.id,
        dataSources.enabledSystemFileIds,
        dataSources.fileNotices,
        { db: { fabFiles: this.db.fabfiles, users: this.db.users }, logger: this.logger }
      );
      if (scrubbedSystemFiles.length > 0) {
        const removed = new Set(scrubbedSystemFiles);
        this.user.systemFiles = (this.user.systemFiles ?? []).filter(entry => !removed.has(entry.fileId));
        this.systemFilesCache?.delete(`system-files-${this.user.id}`);
      }
      const globalSystemFileIdSet = new Set(dataSources.globalSystemFileIds);
      const unresolvedGlobalSystemFiles = dataSources.fileNotices.filter(
        notice => notice.band === 'unresolved' && globalSystemFileIdSet.has(notice.fabFileId)
      ).length;
      if (unresolvedGlobalSystemFiles > 0) {
        this.logger.warn('The SystemFiles admin setting lists files that did not resolve', {
          count: unresolvedGlobalSystemFiles,
        });
      }

      // Persisted before the completion runs: an attachment that failed to arrive is worth showing
      // even on a turn that later errors out, and this is the only durable record the user sees.
      // The delivery report goes with it and is written even when nothing failed - a turn whose
      // attachments all arrived produces no notices, and that silence is exactly what #1576 is
      // about: it reads identically to a turn that attached nothing.
      if (attachmentNotices.length > 0 || attachmentDelivery) {
        if (attachmentNotices.length > 0) quest.attachmentNotices = attachmentNotices;
        if (attachmentDelivery) quest.attachmentDelivery = attachmentDelivery;
        await saveQuest(quest);
      }

      // Step 5b: Build MCP tools and tool prompts before message assembly
      timer.phase('tool_setup');

      // Mutable holder for the abort signal - assigned later when the AbortController
      // is created, but accessible via closure by the delegate_to_agent tool at invocation time.
      const abortSignalHolder: { signal?: AbortSignal } = {};

      // Resolve entitlement keys once before building tools so the knowledge tools'
      // data-lake access (getDynamicDataLakeAccess) sees the same keys as forced retrieval. The
      // resolution's completeness half is not carried into ToolContext: no knowledge tool reads an
      // exclusion count, so the tool path simply gets `undefined` there (the honest answer for an
      // unvouched host) while its lake view keeps the optimistic default. Carry the half through if
      // a tool ever grows a consumer for that count.
      const { keys: entitlementKeys } = await this.resolveEntitlementKeys();

      const checkLaneToolSpend = laneModels ? this.cheapLane?.checkToolSpend : undefined;
      const toolBuilder = new ToolBuilder({
        urlProvenance,
        user: this.user,
        db: this.db,
        entitlementKeys,
        getEntitlements: async () => {
          const { keys, resolved } = await this.resolveEntitlementKeys();
          if (!resolved) throw new Error('entitlement resolution failed');
          return keys;
        },
        authOrigin: parsedBody.authOrigin,
        apiKeyId: parsedBody.apiKeyId,
        // Generic retrieval exclusion (opt-in per session) - keeps excluded/unvectorized lake files
        // out of the knowledge tools' search + retrieve arms, matching the surface's listing predicate.
        retrievalFilter: toRetrievalFilter(session),
        // Same source as forced retrieval's numbering (KnowledgeRetrievalFeature), so tools extend it.
        citationStyle: session.citationStyle,
        inlinedAttachmentIds: actuallyInlinedKnowledgeIds,
        attachedFileIds: [...new Set([...(session.knowledgeIds ?? []), ...sessionFabFileIds, ...messageFileIds])],
        fullyInlinedAttachmentIds,
        suppressLakeArms: this.personalCorpusOnly,
        // Narrows the knowledge tools' lake access to the lake this session is FOR.
        sessionRetrievalTags: session.retrievalTags,
        // Owner-vetted separately from the (unvetted) scope above - a share or teammate reply must
        // not inherit the owner's consent to the reader opt-in prompt-injection arm.
        sessionReaderConsentDatalakeTags: vetReaderConsentDatalakeTags(session, this.user.id),
        sessionLakeScopeExplicit: session.lakeScopeExplicit,
        sessionIncludeLibraryFiles: libraryFlagForScope(session),
        sessionKbMaxSearches: session.kbMaxSearches,
        sessionKbMaxRetrieves: session.kbMaxRetrieves,
        sessionPreauthorizedLakeIds: vetPreauthorizedLakeIds(session, this.user.id),
        followedLakeIds: await this.resolveFollowedLakeIds(),
        logger: this.logger,
        storage: this.storage,
        imageGenerateStorage: this.imageGenerateStorage,
        imageProcessorLambdaName: this.imageProcessorLambdaName,
        getMcpClient: this.getMcpClient,
        customMcp: this.customMcp,
        customMcpDeadline: this.customMcpDeadline,
        toolCreditsMap: this.toolCreditsMap,
        toolCreditModels: this.toolCreditModels,
        subagentTelemetryData: this.subagentTelemetryData,
        sendStatusUpdate: (q, status, options) => this.sendStatusUpdate(q, status, options),
        onToolPreamble: this.onToolPreamble,
        modelAdmission: this.modelAdmission,
        decide: this.decide,
        onFeatureUsed: this.onFeatureUsed,
        slackAssistant: turnSlack.backend,
        toLedgerModel: id => (this.isSubstituteId(id) ? this.shadowSubstitution?.requested : undefined),
        ...(checkLaneToolSpend
          ? {
              checkPaidToolSpend: async (requestedCredits: number) => {
                await checkLaneToolSpend(requestedCredits);
                await assertNewAccountSpendWithinCap(
                  { user: this.user, billedToOrganization: false, requestedCredits, logger },
                  this.db.newAccountSpendCap
                );
              },
            }
          : {}),
      });

      const { mcpToolsByServer, serverAgentConfig, customMcpToolNames } = await toolBuilder.buildMcpTools({
        enableMCPServer,
        requestedMcpServers: parsedBody.mcpServers,
        disabledMcpConnections: parsedBody.disabledMcpConnections,
        enabledPlatformMcpConnections: parsedBody.enabledPlatformMcpConnections,
        defaultAdminSettings,
        userMessage: initContext.message,
        logger,
        processStartTime,
        quest,
        disableUserIntegrations: userIntegrationsDisabled,
        // Omitted on Slack turns, which withholds custom connector tools there: the Slack Confirm
        // executor (pendingActionExecutor.ts) routes by built-in tool name only.
        onPendingAction: parsedBody.enableSlackTools
          ? undefined
          : async ({ toolName, args, ...customConnector }) => {
              // The pending action is quest-scoped but the connection is the acting user's, and only the
              // session owner may confirm: a teammate's write could never run and would show their connector.
              if (session.userId !== this.user.id) {
                throw new Error('Custom connector actions that need approval can only be run by the notebook owner.');
              }
              // Match the built-in MCP callback: a replaced card must never identify a newer action.
              const ts = Math.max(Date.now(), (quest.pendingAction?.ts ?? 0) + 1);
              quest.pendingAction = { tool: toolName, params: args, ts, customConnector };
              await saveQuest(quest);
            },
      });

      // Construct per-request agent store with user-specific config (e.g., selected repositories)
      const fullAgentStore = new ServerAgentStore(serverAgentConfig);

      // Gate `delegate_to_agent` on explicit user intent. Without this gate,
      // the tool was auto-injected on every chat completion and the model could
      // autonomously spawn subagent runs that burn millions of tokens on benign
      // prompts (live trace on the PR preview: a "compare smartphones" prompt
      // self-delegated to the researcher agent, burned 3.97M tokens over 75s, and
      // rolled up as 17,990 credits - all without any @mention or attached agent).
      //
      // The Smart Routing system is the intentional path into agent_executor;
      // this gate only affects the regular chat path, where delegate_to_agent had
      // been a silent side-channel.
      //
      // The signal set lives in `shouldOfferDelegation` (autoAddedToolGating.ts) alongside the
      // blog/skill gates, so all three auto-added surfaces are decided by seam-testable predicates
      // rather than an inline boolean here.
      //
      // The @mention arm is narrowed to mentions that name an agent this store can actually run.
      // "Any @mention at all" fired on every `@teammate` or pasted handle in ordinary prose, which
      // both paid the ~786-token schema on chats with no delegatable target and re-opened the
      // self-delegation side-channel above.
      //
      // Narrowing it costs no reachable behavior because a *persona* mention arrives here through
      // the session arm instead: AgentDetectionFeature.beforeDataGathering runs earlier in this
      // method (the features_before loop), resolves `@handle` against the `agents` collection by
      // trigger word, and writes every match onto `session.agentIds` in place - so by the time this
      // gate reads `session.agentIds`, a mention that named a real persona has already set it. The
      // mentions this narrowing drops are exactly the ones that resolved to nothing. (Personas
      // could not be delegation targets anyway: they are applied as a system prompt, while
      // `delegate_to_agent`'s `agent` enum only ever lists this store's own definitions.)
      //
      // The hand-off needs AgentDetectionFeature registered, which takes the per-user
      // `enableAgents` experimental feature (default OFF) plus the EnableAgents admin setting.
      // With either off the feature never runs, so a persona mention resolves to nothing and does
      // not apply its system prompt either - the mention was already inert, and withholding the
      // tool on it costs no working behavior. Verified live on a preview both ways.
      const hasAllowedAgentsAllowlist = (parsedBody.allowedAgents?.length ?? 0) > 0;
      const userRequestedDelegation = shouldOfferDelegation({
        // A curated surface that suppresses user integrations must never delegate to agents. This
        // hard veto makes `session.disableUserIntegrations` honor its "no agent delegation"
        // contract self-sufficiently; the disabledTools denylist below is the second layer.
        disableUserIntegrations: userIntegrationsDisabled,
        allowedAgents: parsedBody.allowedAgents,
        sessionAgentIds: session.agentIds,
        message,
        delegatableAgentNames: fullAgentStore.getAgentNames(),
        // Names cannot gate this tool (it is pushed as an object), so a denylist entry for it only
        // takes effect in the final build pass - read it here too, and skip the section entirely.
        deniedTools,
      });
      // All three delegation surfaces (the tool schema in sharedToolBuilder, the "Agent Delegation"
      // section of the tool prompt, and `promptMeta.offeredTools`) key off the `agentStore` below,
      // so this one line explains all of them.
      logger.debug(
        `[Delegation] delegate_to_agent ${userRequestedDelegation ? 'offered' : 'withheld'} ` +
          `(allowlist=${hasAllowedAgentsAllowlist}, sessionAgents=${session.agentIds?.length ?? 0})`
      );
      const agentStore = !userRequestedDelegation
        ? undefined
        : hasAllowedAgentsAllowlist
          ? fullAgentStore.getFilteredStore(parsedBody.allowedAgents!)
          : fullAgentStore;
      const agentOnlyMcpServers = fullAgentStore.getExclusiveMcpServers();

      // P7-a: Early-exit when there are no files to process
      // The majority of messages have no attachments - skip the entire data sources
      // phase (status updates, URL parsing, fab file fetching) when there's nothing to do.
      if (dedupedFileIds.length === 0) {
        // No files - still need to check for URLs in the message
        const urlResult = await processUrlsFromPrompt(
          message,
          urlContentBudget,
          this.user.id,
          async status => {
            this.sendStatusUpdate(quest, status, { statusAt: new Date() });
          },
          this.logger
        );
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (dataSources as any).urlMessages = urlResult.userMessages;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (dataSources as any).remainingUserPrompt = urlResult.remainingPrompt;
      }

      // Generation jobs hold their own credits and skip the ToolBuilder gate above, so the lane check goes with them.
      const paidJobGate = createPaidJobGate(checkLaneToolSpend);
      const audioToolJobs = this.audioToolJobs && {
        ...this.audioToolJobs,
        createSpeechJob: paidJobGate.wrap(this.audioToolJobs.createSpeechJob),
        createSoundEffectJob: paidJobGate.wrap(this.audioToolJobs.createSoundEffectJob),
      };
      const videoToolConfig = enabledTools.includes('video_generation')
        ? await resolveToolConfigSafely('video_generation', videoToolConfigResolver, logger)
        : null;
      const musicToolConfig = enabledTools.includes('music_generation')
        ? await resolveToolConfigSafely('music_generation', musicToolConfigResolver, logger)
        : null;
      const createImageJobs =
        enabledTools.includes('image_generation') || enabledTools.includes('edit_image')
          ? await resolveToolConfigSafely('image_generation', imageJobsResolver, logger)
          : null;
      const imageToolConfig: ImageToolConfig | typeof imageConfig = createImageJobs
        ? { selection: imageConfig, createJobs: paidJobGate.wrap(createImageJobs) }
        : imageConfig;

      const subagentModels = agentStore
        ? shadowSettings
          ? [modelInfo]
          : await this.loadSubagentModels(models, modelInfo, entitlementKeys, logger)
        : undefined;

      const buildToolsArgs: Parameters<ToolBuilder['buildTools']>[0] = {
        enabledTools,
        servingModel,
        // Auto-offers are OUR additions, not the caller's, and MCP tools are merged past the
        // `enabledTools` filter without ever being named - so a caller that suppressed our
        // additions gets them suppressed here too. This is what makes an empty tool profile
        // reachable at all for a caller with a server connected (#2960).
        offerOnlyNamedTools: skipAutoOffers,
        // Also enforced over the returned list below; passed here as well because two things the
        // builder produces never appear in that list - MCP tools and the delegate tool's captured
        // parentTools.
        sessionDisabledTools: deniedTools,
        orgToolPolicy: readOrgModelPolicy(organization?.modelPolicy),
        contributedToolNames,
        mcpToolsByServer,
        quest,
        saveQuest,
        llm,
        config: {
          deep_research: {
            ...deepResearchConfig,
            model: runModel,
            // An OpenAI key swaps the analysis model; restricted users keep their own.
            apiKeys: shadowSettings ? undefined : apiKeyTable,
          },
          edit_file: shadowSettings ? { model: runModel } : undefined,
          image_generation: imageToolConfig,
          edit_image: imageToolConfig,
          audio_generation: withAudioToolJobs(audioConfig, audioToolJobs),
          web_search: { imageUrlSigningSecret: this.imageUrlSigningSecret ?? this.telemetryHmacSecret },
          video_generation: videoToolConfig ? paidJobGate.wrapConfig(videoToolConfig) : undefined,
          music_generation: musicToolConfig ? paidJobGate.wrapConfig(musicToolConfig) : undefined,
        },
        model: runModel,
        organization,
        precomputed: {
          adminSettingsEnforceCredits: !!adminSettingsEnforceCredits,
          models,
        },
        subagentModels,
        substituteIdentity: this.shadowSubstitution
          ? {
              substituteId: this.shadowSubstitution.actual.id,
              identityId: this.shadowSubstitution.requested.id,
              displayName: this.shadowSubstitution.requested.name,
              chargedModel: this.shadowSubstitution.requested,
            }
          : undefined,
        agentOnlyMcpServers,
        apiKeyTable,
        getAbortSignal: () => abortSignalHolder.signal,
        thinking: thinking ? { enabled: thinking.enabled, budget_tokens: thinking.budget_tokens ?? 16000 } : undefined,
        thinkingVisibility: await this.resolveThinkingVisibility(),
        agentStore,
        externalTools,
        toolAvailability,
      };
      let allTools = toolBuilder.buildTools(buildToolsArgs);
      const localTools =
        !skipAutoOffers && !isResearchMode
          ? desktopTools?.map(tool => tool(() => abortSignalHolder.signal))
          : undefined;
      if (localTools?.length) allTools = [...(allTools ?? []), ...localTools];

      // Final denylist pass on the built tool list. The enabledTools filter above
      // can't catch tools injected inside buildTools (e.g. the auto-added
      // delegate_to_agent), so strip any session-forbidden tools here too - this
      // closes loopholes like a research subagent web-searching on a "curated
      // sources only" surface.
      if (deniedTools && allTools) {
        const denied = new Set(deniedTools);
        allTools = allTools.filter(t => !denied.has(t.toolSchema.name));
      }
      // A capped lane turn is exempt from the credit-velocity caps only for its own chat. A delegation cannot be priced
      // before it runs and its subagent may bill any model, so it is not offered there.
      if (laneModels && allTools?.some(t => CHEAP_LANE_WITHHELD_TOOLS.has(t.toolSchema.name))) {
        allTools = allTools.filter(t => !CHEAP_LANE_WITHHELD_TOOLS.has(t.toolSchema.name));
        logger.info('[CHEAP_LANE] Delegation not offered in a cheap-lane turn', { questId });
      }
      if (allTools) {
        const orgFiltered = applyOrgToolPolicy(
          allTools,
          readOrgModelPolicy(organization?.modelPolicy),
          localTools?.length
            ? new Set([...contributedToolNames, ...localTools.map(tool => tool.toolSchema.name)])
            : contributedToolNames
        );
        if (orgFiltered.stripped.length > 0) {
          logger.info('[OrgToolPolicy] stripped tools the organization does not allow', {
            tools: orgFiltered.stripped,
          });
          allTools = orgFiltered.tools;
        }
      }

      // Research Mode runs its configurations in parallel over one tool list, so a shared budget
      // would let one configuration's searches cap another's.
      const webSearchBudget = createWebSearchBudget(MAX_WEB_SEARCHES_PER_TURN);
      const toolFailureGuard = createToolFailureGuard();
      const toolRuns = createToolRunTracker();
      if (allTools && !isResearchMode) {
        allTools = toolFailureGuard.apply(webSearchBudget.apply(toolRuns.apply(allTools)));
      }

      // Local (Ollama) models are small and easily confused by tools they weren't
      // asked to use - they pick the wrong one or loop. Restrict them to the tools
      // the user explicitly enabled, dropping the auto/admin-added extras
      // (blog_draft, skill, navigate_view, blog_publish/edit) unless selected.
      if (modelInfo.backend === ModelBackend.Ollama && allTools) {
        // Companions of a selected tool count as selected (resolveEnabledTools' pairing), so the
        // Smart Tools save-to-data-lake toggle keeps its list/create partners on this backend too.
        const userSelected = new Set<string>(
          resolveEnabledTools({
            requestTools: [...(parsedBody.tools ?? [])],
            hasAttachedKnowledge: false,
            skipAutoOffers: true,
          })
        );
        const before = allTools.length;
        allTools = allTools.filter(
          t => !AUTO_ADDED_TOOL_NAMES.includes(t.toolSchema.name) || userSelected.has(t.toolSchema.name)
        );
        if (allTools.length !== before) {
          logger.info(
            `🔧 [Tools] Trimmed ${before - allTools.length} auto-added tool(s) for local model ${modelInfo.id}`
          );
        }
      }

      if (
        allTools &&
        withholdIdentityTool(
          modelInfo,
          allTools.map(t => t.toolSchema.name)
        )
      ) {
        allTools = allTools.filter(t => t.toolSchema.name !== CURRENT_MODEL_DETAILS_TOOL_NAME);
      }

      const offeredToolNames = allTools?.map(t => t.toolSchema.name) ?? [];
      turnOfferedToolNames = offeredToolNames;
      logger.info('🔧 [Tools] allTools:', {
        count: offeredToolNames.length,
        names: offeredToolNames,
      });
      // Record the final offered tool list for telemetry/eval. The API response's
      // effectiveTools is the API-layer (phrase-recommender) selection only; this is what
      // the model was actually given, so it reflects server-side offers like the attached-
      // knowledge auto-offer above.
      if (quest.promptMeta) quest.promptMeta.offeredTools = offeredToolNames;

      // Seed the turn's retrieval mode (#1394). Paired with `offeredTools` above deliberately:
      // together they are the denominator of "the model was OFFERED retrieval and chose not to
      // use it", which is the measurement the per-turn routing question rests on. Before this,
      // promptMeta recorded retrieval only when it RAN, so a turn where forced retrieval was
      // enabled but suppressed (ChatCompletionFeatures.getContextMessages' attached-files and
      // personal-corpus skips) was indistinguishable from a turn that was never forced at all -
      // and those are precisely the turns the question is about.
      //
      // Seeded only for turns that could have retrieved, so a turn with no knowledge in scope
      // still carries no `retrieval` field at all. Merged rather than assigned: the forced arm
      // and the knowledge tools write the same field later in the turn (mergeRetrievalSummary
      // keeps 'forced' and never lets this not-attempted seed erase a real outcome).
      const knowledgeToolOffered = offeredToolNames.includes('search_knowledge_base');
      // Resolved here rather than inline at the buildToolPrompt call below so the seed can record
      // whether the guidance section actually shipped. Read 2-arg on purpose: a cleared setting
      // returns '' and the section drops out, which is its documented off switch.
      const knowledgeBaseGuidance = getSettingsValue('KnowledgeBaseRetrievalPrompt', defaultAdminSettings);
      // ToolBuilder's gate is not the last word: its output is tagged `toolPrompt`, which
      // filterByPromptMode admits under no promptMode. A promptMode caller naming
      // search_knowledge_base itself still gets knowledgeToolOffered (resolveEnabledTools unions
      // requestTools before skipAutoOffers is consulted), so without this a `raw` turn - forced
      // retrieval off, hence in the optional fold - would record `true` having received no
      // section, biasing the exact arm the flag exists to measure. Read off PROMPT_MODE_SOURCES
      // rather than `!promptMode` so admitting `toolPrompt` to a mode moves the flag with it.
      const toolPromptAdmitted = !promptMode || PROMPT_MODE_SOURCES[promptMode].includes('toolPrompt');
      // Mirrors ToolBuilder.buildToolPrompt's gate, narrowed by the prompt-mode filter above. The
      // two ToolBuilder conditions are the same consts handed to the call below, so the recorded
      // flag and the actual emission cannot drift; the third sits downstream of that call and has
      // no ToolBuilder input to mirror.
      const knowledgeBaseGuidanceInjected =
        toolPromptAdmitted && knowledgeToolOffered && Boolean(knowledgeBaseGuidance);
      if (quest.promptMeta && (forcedRetrievalEnabled || knowledgeToolOffered)) {
        // The scope a retrieval surface WOULD have searched this turn, recorded whether or not one
        // ran - the point of the seed. `dataLakeTags` below stays empty because it means "what
        // retrieval used", and on a not-attempted turn that is nothing; `lakeScope` is the other
        // question, and recording it here is what lets the offline answerability replay probe the
        // turn's real corpus instead of rebuilding one from the session's tags as they stand at
        // replay time (see RetrievalSummarySchema.lakeScope).
        //
        // Mirrors resolveSessionLakeAccess, the one implementation every knowledge tool runs on:
        // owner-wide access narrowed to the session, and nothing at all where the corpus is
        // personal or the session grounds on no lake. Both of those are invisible to the narrowing
        // itself, which reads an empty scope as "no opinion". Fail direction is inherited from
        // getAccessibleDataLakeAccess, which degrades to empty access rather than throwing, so a
        // lake-resolution outage records an empty scope and the replay skips the turn.
        const accessForSeed =
          this.personalCorpusOnly || sessionGroundsOnNoLake(session.retrievalTags, session.lakeScopeExplicit)
            ? undefined
            : await this.getAccessibleDataLakeAccess();
        const narrowedAccess =
          accessForSeed === undefined
            ? undefined
            : scopeLakeAccessToSession(accessForSeed, session.retrievalTags, await this.resolveFollowedLakeIds());
        const lakeScope = narrowedAccess?.dataLakeTags ?? [];
        // Access-excluded count travels with the same resolution as lakeScope (#3055), but a REAL
        // narrowing (the session named a specific lake) cannot reuse the account-wide count
        // narrowLakeAccessToSession deliberately clears in that case: the account-wide number can
        // describe an unrelated lake outside this turn's selection. Instead, measure precisely
        // which of the session's OWN identity-named lakes (if any) are gate-excluded - see
        // measureIdentityNamedExclusion's own doc for why this is a separate, targeted query
        // rather than something narrowLakeAccessToSession itself can answer. The no-op path
        // (session names no lake) skips the targeted query entirely and keeps the account-wide
        // number, since nothing was narrowed away from it.
        //
        // Passes the SAME `DataLakeAccessContext` object `getAccessibleDataLakeAccess` (called just
        // above, via `accessForSeed`) already resolved with, not a fresh literal - the two calls
        // share getDynamicDataLakeTags.ts's per-turn membership/grant/supersession memos only on
        // object identity, so a second object here would silently re-read on a second snapshot.
        //
        // Excludes any tag THIS TURN successfully admitted via preauthorization
        // (`admittedPreauthorizedTags`, #3055 review) - never the raw session-named tags. A
        // preauthorized "Test this lake" session names its own lake by identity, and
        // `measureIdentityNamedExclusion`'s underlying gate query has no notion of that admission,
        // so left unfiltered it reports a lake the turn actually searched as excluded.
        const identityTagsToMeasure = datalakeTagsFrom(session.retrievalTags ?? []).filter(
          tag => !accessForSeed?.admittedPreauthorizedTags.has(tag)
        );
        // Both ways a named lake drops out of scope, measured only where the session named one:
        // gate-excluded (above), and draft - retrieval is active-only, so a draft narrows to
        // nothing; counted over the identity-named tags that did not survive into lakeScope.
        // Independent reads, so they run together.
        const namesALake = accessForSeed !== undefined && sessionNamesALake(accessForSeed, session.retrievalTags);
        const [excludedByAccessCount, notServingCount] = namesALake
          ? await Promise.all([
              this.getDataLakeAccessContext().then(accessContext =>
                measureIdentityNamedExclusion(accessContext, identityTagsToMeasure, {
                  callerMaySeeAllLakes: this.user?.isAdmin === true,
                })
              ),
              countNotServingNamedLakes(
                this.db.dataLakes,
                this.user.id,
                datalakeTagsFrom(session.retrievalTags ?? []).filter(tag => !lakeScope.includes(tag)),
                this.logger
              ),
            ])
          : [narrowedAccess?.excludedByAccessCount, undefined];
        // Written whenever the count was actually measured - INCLUDING a genuine zero, per this
        // field's own absence contract (RetrievalSummarySchema.excludedLakes: absent means not
        // recorded, never "nothing excluded"). A personal-corpus turn, a turn that grounds on no
        // lake, or a failed count query (excludedByAccessCount undefined) all correctly stay
        // unrecorded rather than reporting a zero that was never measured.
        const excludedLakes =
          excludedByAccessCount !== undefined ? { count: excludedByAccessCount, reason: 'access' as const } : undefined;
        const notServingLakes =
          notServingCount !== undefined ? { count: notServingCount, reason: 'draft' as const } : undefined;
        quest.promptMeta.retrieval = mergeRetrievalSummary(quest.promptMeta.retrieval, {
          attempted: false,
          mode: forcedRetrievalEnabled ? 'forced' : 'optional',
          surfaces: [],
          dataLakeTags: [],
          lakeScope,
          ...(excludedLakes ? { excludedLakes } : {}),
          ...(notServingLakes ? { notServingLakes } : {}),
          // Recorded only when the tool was offered: a forced-only turn never had a section to
          // ship, and writing `false` there would pad the A/B's control arm with turns that were
          // never in the experiment.
          ...(knowledgeToolOffered ? { knowledgeBaseGuidanceInjected } : {}),
        });
      }

      // Loud warning for the invisible failure mode: the caller has retrievable knowledge
      // (attached documents OR an accessible lake) but no knowledge tool survived into the final
      // offered set. Checked here against offeredToolNames (not at resolveEnabledTools) because
      // this is the authoritative post-build list - it sees the post-build denylist pass, the
      // Ollama auto-added trim, and tools injected inside buildTools, none of which the pre-build
      // enabledTools filter can. Skipped whenever auto-offers are suppressed (a promptMode or the
      // request field - see resolveSkipAutoOffers), where withholding the offer is deliberate, not
      // a failure. Silent otherwise means the model answers from its weights while the user
      // believes their knowledge was consulted.
      // The lake signal is held to a stricter bar than attached documents. The warning speaks to a
      // user belief that their knowledge was consulted, and attaching documents creates that belief
      // where merely owning a lake does not. So for the lake-only case we warn on an UNEXPECTED
      // disappearance and stay quiet when the tool is absent BY CONFIGURATION: a session that
      // denies it, or a model offered no tools at all. Without this, every turn of every
      // lake-holding caller on a non-tool model logs a warning and drowns the real case.
      const knowledgeToolWithheldByConfig =
        deniedTools?.includes(KNOWLEDGE_SEARCH_TOOL_NAME) || offeredToolNames.length === 0;
      if ((hasAttachedKnowledge || (hasAccessibleDataLake && !knowledgeToolWithheldByConfig)) && !skipAutoOffers) {
        const source = hasAttachedKnowledge
          ? `${session.knowledgeIds!.length} attached document(s)`
          : 'an accessible data lake';
        if (!offeredToolNames.includes('search_knowledge_base')) {
          this.logger.warn(
            `[knowledge] session ${session.id} has ${source} but search_knowledge_base is not offered - ` +
              `the answer will come from model weights, not the knowledge.`
          );
        } else if (!offeredToolNames.includes('retrieve_knowledge_content')) {
          // Search survived but its companion did not (e.g. a denylist stripped retrieve): the
          // model can locate passages but cannot read their text. See addPairedTool.
          this.logger.warn(
            `[knowledge] session ${session.id} offers search_knowledge_base without ` +
              `retrieve_knowledge_content - the model can locate passages but cannot read them.`
          );
        }
      }

      // For tool prompt guidance, only include MCP tools given directly to the main LLM
      // (agent-only tools are excluded - they're accessed via delegate_to_agent).
      //
      // Intersected with what actually survived into `allTools`: the raw server cache is what the
      // user connected, not what the model was offered, and everything that narrows the built list
      // (offerOnlyNamedTools, the session denylist, the local-model trim) happens after this map is
      // read. Describing a withheld tool in the prompt invites a call the model has no schema for.
      const offeredToolNameSet = new Set(offeredToolNames);
      const directMcpTools = Object.entries(mcpToolsByServer)
        .filter(([serverName]) => !agentOnlyMcpServers.includes(serverName))
        .flatMap(([, tools]) => tools)
        .filter(tool => offeredToolNameSet.has(tool.toolSchema.name));

      // Gate the blog workflow prompt on blog_draft surviving into the final tool set.
      // The auto-add flag alone is not enough: local (Ollama) models have blog_draft
      // trimmed from their schemas above, and telling a model to call a tool it does not
      // have makes it emit the call as leaked JSON text in the reply.
      const blogDraftAvailable = allTools?.some(t => t.toolSchema.name === 'blog_draft') ?? false;

      // Same gate, same reason, for the image prompt - except buildAndSortMessages appends that one
      // out of sight of this assembly site, so availability has to be threaded into the builder.
      const imageGenerationAvailable = allTools?.some(t => t.toolSchema.name === 'image_generation') ?? false;

      // navigate_view is auto-added (AUTO_ADDED_TOOL_NAMES), so the local-model trim above drops it
      // from the built list while it stays in the requested one - the view registry below would then
      // describe a tool the model never received.
      const navigateViewAvailable = allTools?.some(t => t.toolSchema.name === 'navigate_view') ?? false;
      const editImageAvailable = allTools?.some(t => t.toolSchema.name === 'edit_image') ?? false;
      // The built list drops video_generation without a usable config (buildSharedTools), so this is the real offer.
      const videoGenerationAvailable = allTools?.some(t => t.toolSchema.name === 'video_generation') ?? false;

      // Optional tools go out deferred and are added by history messages, so the cached tools+system
      // head is the same whichever of them this caller has. See deferredToolLoading.ts.
      let toolTimeline: ToolTimeline | null = null;
      let removedToolDeclarations: ICompletionOptionTools[] = [];
      if (
        getSettingsValue('EnableDeferredToolLoading', defaultAdminSettings) === true &&
        !isResearchMode &&
        !promptMode &&
        chatSupportsDeferredToolAddition(modelInfo) &&
        hasCoreTool(offeredToolNames)
      ) {
        const historyToolTurns = cacheInfo.toolTurns ?? [];
        const startTools = new Set(
          startToolNames(historyToolTurns, offeredToolNames, name =>
            Object.prototype.hasOwnProperty.call(b4mTools, name)
          )
        );
        let undeclarable = new Set<string>();
        toolTimeline = planToolTimeline(historyToolTurns, offeredToolNames, undeclarable, startTools);
        if (toolTimeline.notOffered.length > 0) {
          // Built by the same gates as an offer; whatever no longer builds is re-written out of history.
          const notOffered = new Set(toolTimeline.notOffered);
          const denied = new Set(deniedTools ?? []);
          removedToolDeclarations = (
            toolBuilder.buildTools({
              ...buildToolsArgs,
              enabledTools: toolTimeline.notOffered,
              offerOnlyNamedTools: true,
              mcpToolsByServer: {},
            }) ?? []
          ).filter(tool => notOffered.has(tool.toolSchema.name) && !denied.has(tool.toolSchema.name));
          const declared = new Set(removedToolDeclarations.map(tool => tool.toolSchema.name));
          undeclarable = new Set(toolTimeline.notOffered.filter(name => !declared.has(name)));
          if (undeclarable.size > 0) {
            toolTimeline = planToolTimeline(historyToolTurns, offeredToolNames, undeclarable, startTools);
          }
        }
        // A large start set is cheaper deferred while traffic leaves its own head cold; the limit is
        // the admin's call (0 defers every optional tool behind one shared head).
        const loaded = toolTimeline.loaded;
        const startTokens = estimateToolDefinitionTokens(
          [...(allTools ?? []), ...removedToolDeclarations].filter(tool => loaded.has(tool.toolSchema.name))
        );
        const startLimit = getSettingsValue('DeferredToolStartSetMaxTokens', defaultAdminSettings);
        if (loaded.size > 0 && startTokens > (startLimit ?? Number.POSITIVE_INFINITY)) {
          logger.info(
            `Deferring the tool start set: ~${startTokens} tokens exceeds the ${startLimit} limit (${loaded.size} tools)`
          );
          toolTimeline = planToolTimeline(historyToolTurns, offeredToolNames, undeclarable);
        }
      }
      const loadedStartTools = toolTimeline?.loaded ?? new Set<string>();
      // Guidance for a tool a change adds rides with that addition, whether or not it is offered now. A
      // start-set tool keeps its guidance in the system prompt even after a removal, so the head holds.
      const deferredGuidanceTools = new Set(
        (toolTimeline?.everAdded ?? []).filter(name => !loadedStartTools.has(name))
      );
      const guidanceTools = new Set([...deferredGuidanceTools, ...loadedStartTools]);
      const viewRegistryDeferred = deferredGuidanceTools.has('navigate_view');

      const toolPromptMessages = await toolBuilder.buildToolPrompt({
        toolPromptId,
        hasContentTransform: (hasContentTransform && blogDraftAvailable) || guidanceTools.has('blog_draft'),
        hasChessEngine: enabledTools.includes('chess_engine') || guidanceTools.has('chess_engine'),
        hasCurrentDateTime: enabledTools.includes('current_datetime') || guidanceTools.has('current_datetime'),
        // Unlike the two lines above, web_search is key-gated (GATED_TOOLS in toolAvailability.ts)
        // and can be dropped from the built schemas while the requested list still carries it, so
        // this reads the offered set for the same reason blog_draft and navigate_view do above.
        hasWebSearch: offeredToolNames.includes('web_search') || guidanceTools.has('web_search'),
        webSearchGuidance: getSettingsValue('WebSearchFreshnessPrompt', defaultAdminSettings),
        // Same offered-set check that seeds `promptMeta.retrieval.mode` above, so the nudge covers
        // the optional-path turns that fold measures. One caveat for a reader re-running that
        // measurement: the seed splits this set by `forcedRetrievalEnabled`, so forced turns are
        // nudged too and land in a different bucket. Whether the section actually shipped is
        // recorded per turn as `retrieval.knowledgeBaseGuidanceInjected`, which is what makes an
        // A/B driven by clearing the setting readable straight off the fold.
        hasKnowledgeBase: knowledgeToolOffered || guidanceTools.has('search_knowledge_base'),
        knowledgeBaseGuidance,
        hasArtifactTools: offeredToolNames.includes('list_artifacts') || guidanceTools.has('list_artifacts'),
        userTimezone,
        mcpTools: directMcpTools,
        hasCustomMcpTools: directMcpTools.some(tool => customMcpToolNames.has(tool.name)),
        sessionId,
        message,
        logger,
        processStartTime,
        agentStore,
        extraContextMessages,
        deferGuidanceFor: deferredGuidanceTools,
      });

      logger.info(`⏱️ [${Date.now() - processStartTime}ms] === TOOLS SETUP ===`);

      // Step 6: Building and Sorting Messages
      timer.phase('message_building');
      const messageBuildingStartTime = Date.now();
      // Generate current date context for the AI.
      // Use user's browser timezone if available, otherwise fall back to server timezone.
      //
      // Per timezone-day, so it sits BEHIND the deployment-wide shareable prefix (see
      // PER_CALLER_AUTHORED_SOURCES); leading the stack, it made that prefix a cache write per
      // user per day. It is still inside the caller's own cached region, hence:
      //
      // DAY granularity only, deliberately NO clock time. This block sits inside the
      // cached system prefix: the Anthropic caching adapter marks the LAST system block with
      // cache_control (caching/adapters/anthropic.ts applyCaching), so every system message
      // before that breakpoint is part of the cached region - including this one, wherever
      // buildAndSortMessages ends up ordering it (upstream helpers there may prepend hardcoded/
      // artifact/image system messages ahead of it). A minute-precision timestamp anywhere in
      // that region changed the prefix bytes every minute, busting the ~3k-token system-prompt
      // cache on every minute boundary: warm follow-ups then almost never earned a provider
      // cache READ, so the cache-read discount had nothing to re-rate (verified on the
      // preview - reads were absent/erratic across minute boundaries). Day granularity
      // keeps the prefix byte-stable for a full day (busts only at local midnight), mirroring
      // the daily-salt pattern already used for telemetry (dateKey = new Date().toISOString().split('T')[0]).
      const dateTimeContext = {
        role: 'system' as const,
        content: formatDateContext(new Date(), userTimezone),
      };
      logger.debug(`🕐 Date context (tz=${userTimezone || 'server'}): ${dateTimeContext.content}`);

      // Ensure user message is always present - when remainingUserPrompt is empty (URL-only
      // prompts), fall back to original message. URL content is still included via urlMessages.
      const effectiveUserPrompt = remainingUserPrompt || message;
      if (!remainingUserPrompt && urlMessages.length > 0) {
        logger.debug('User prompt was URL-only, using original message for LLM context', {
          originalMessagePreview: message.substring(0, 100),
        });
      }

      // Always-on system-prompt floor. Resolved once here (pure settings reads with
      // built-in fallbacks) so the assembly below and the telemetry itemization further
      // down measure the exact same content - see buildAlwaysOnFloorDetails.
      //
      // Admin setting AND the caller's request flag - see resolveArtifactsEnabled for why
      // `undefined` leaves the admin setting as the only gate. Gates the emission prompt here and
      // the extraction pass after streaming, so the two can never disagree.
      const artifactsEnabled = resolveArtifactsEnabled(
        Boolean(getSettingsValue('EnableArtifacts', defaultAdminSettings)),
        parsedBody.enableArtifacts
      );
      // Admin-editable via the `ArtifactEmissionPrompt` setting (general AI settings); falls back
      // to the built-in ARTIFACT_EMISSION_PROMPT default when unset/cleared, so a blank value can
      // never strip artifact guidance from completions.
      // Names the admin-listed Python data origins when there are any, and says how to write a callable function
      // when that is on for the requester; byte-identical otherwise.
      const artifactEmissionContent = withCallableFunctions(
        withArtifactDataOrigins(
          getSettingsValue('ArtifactEmissionPrompt', defaultAdminSettings, ARTIFACT_EMISSION_PROMPT),
          getSettingsValue('pythonArtifactDataOrigins', defaultAdminSettings)
        ),
        artifactsEnabled && (await resolveCallableFunctionsSafely(callableFunctionsResolver, logger))
      );
      // Admin-editable via the `HelpCenterPrompt` setting; a blank value falls back to the built-in
      // default so the nudge can never be silently stripped.
      const helpCenterContent = getSettingsValue('HelpCenterPrompt', defaultAdminSettings, HELP_CENTER_PROMPT);

      const recentImageJobFiles = await this.resolveRecentImageJobFiles({
        recentImageJobs: cacheInfo.recentImageJobs,
        resolver: imageJobFilesResolver,
        wanted: (editImageAvailable || videoGenerationAvailable) && session.userId === this.user.id,
        logger,
      });

      // Extracted so the overflow-guard safety net below can rebuild with a trimmed
      // history without duplicating this (long, order-sensitive) system/context block.
      // Keep alwaysOnPromptFloor.ts in sync when a source here starts shipping on every turn.
      const taggedContextMessages = buildTaggedContextMessages({
        dateContext: [dateTimeContext], // Always provide current date/time awareness
        extraContext: extraContextMessages, // Extra context messages from external sources, at the top
        ...correctionContextMessages,
        // Artifact emission guidance. Without this, correct <artifact> usage
        // is left to the model's defaults and large HTML/code can leak into the chat
        // body as raw markup. Gated on the same effective flag as extraction, so a turn is
        // never told to emit artifacts that the post-processing below will not extract.
        artifactEmission: buildArtifactEmissionMessages(artifactsEnabled, artifactEmissionContent),
        // Help-center awareness. Makes the model aware of the in-app
        // Help Center so a user who types a how-to question ("how do I add to my data lake?")
        // gets pointed to it instead of an ungrounded guess. Skipped for local models (lean prompt).
        helpCenter: isLocalModel ? [] : [{ role: 'system' as const, content: helpCenterContent }],
        // Abstention licence. Counterweight to the completeness pressure the rest of the prompt
        // applies - without it the model treats "answer fully" as unconditional and invents
        // specifics about the user or their data rather than naming the gap. Ships on every
        // in-app completion (not just the grounded surfaces) because that is where the pressure
        // is; a promptMode strips it like any other prompt we author. Admin-editable via
        // `AbstentionPrompt`; a blank value falls back to the built-in default so the licence can
        // never be silently stripped.
        abstention: [
          {
            role: 'system' as const,
            content: getSettingsValue('AbstentionPrompt', defaultAdminSettings, ABSTENTION_PROMPT),
          },
        ],
        // Inject view registry summary when the navigate_view tool reached the model. The base list
        // is the same for every user (shareable prefix); the admin views and the current-page
        // emphasis vary per caller and ride behind it as viewRegistryAdmin.
        viewRegistry:
          (navigateViewAvailable || loadedStartTools.has('navigate_view')) && !viewRegistryDeferred
            ? [
                {
                  role: 'system' as const,
                  // Dropped again if the turn later continues without tools; see stripToolDependentMessages.
                  requiresTool: 'navigate_view',
                  content: getViewSummaryForLLM({ isAdmin: false }),
                },
              ]
            : [],
        viewRegistryAdmin: navigateViewAvailable
          ? buildViewRegistryAdminMessages({ isAdmin: this.user?.isAdmin === true, extraContextMessages })
          : [],
        // Prompt-only, so unlike viewRegistry it needs no tool and runs on every in-app turn;
        // withheld with the other auto-offers - see replyChoicesOffered.
        replyChoices: replyChoicesOffered ? [{ role: 'system' as const, content: REPLY_CHOICES_GUIDANCE }] : [],
        // Split so the per-user half (timezone, MCP integrations, conversation entities, agent
        // roster) cannot cut the shareable prefix short; see ToolPromptMessages.
        toolPrompt: toolPromptMessages.guidance ? [toolPromptMessages.guidance] : [],
        toolContext: toolPromptMessages.context ? [toolPromptMessages.context] : [],
        agentDetection: featureContextMessages['agentDetection'], // Add agent system prompts
        organizationPrompt: featureContextMessages['organizationPrompt'], // Add team-wide system prompt
        sessionPrompt: featureContextMessages['sessionPrompt'], // Per-session system prompt (product surfaces)
        // Skills catalog (model-invocable `skill` tool discovery) + expanded `/skill-name`
        // invocations. Grouped with the instruction-shaping blocks above and ahead of the
        // data-context blocks below so an explicit invocation is not diluted by retrieval noise.
        skills: featureContextMessages['skills'],
        knowledgeRetrieval: featureContextMessages['knowledgeRetrieval'], // Forced data-lake retrieval (grounding + citations)
        lakeMemory: featureContextMessages['lakeMemory'], // Lake-memory hot card: durable beliefs extracted from the session's entitled lakes
        // Add LLM-optimized context summary if available (covers messages before verbatim window)
        contextSummary: session.contextSummary
          ? [
              {
                role: 'system' as const,
                content: `[Context from earlier in this conversation]\n${session.contextSummary}`,
              },
            ]
          : [],
        mementos: featureContextMessages['mementos'],
        project: featureContextMessages['project'],
        // Gated on the consuming tools reaching the built tool list, like the two prompts above: the
        // requested list agrees today only because neither is auto-added, which is exactly the
        // assumption that broke the view registry once navigate_view became auto-added.
        recentImages: buildRecentGeneratedImagesNote({
          images: cacheInfo.recentGeneratedImages,
          imageJobFiles: recentImageJobFiles,
          editImageAvailable,
          videoGenerationAvailable,
          sessionOwnerId: session.userId,
          callerId: this.user.id,
        }),
        urls: urlMessages,
        attachedFiles: fabMessages,
        // Caller-supplied systemPrompt, reachable from both POST /api/chat and /api/v1/turns.
        // Appended last so it sits at the tail of the stack - after even the caller's own
        // attached files/URLs above. Note this is assembly order only: in the retention table
        // it outranks lake grounding, so it defers by prose, not by budget priority.
        callerPrompt: renderCallerPromptMessages(parsedBody.systemPrompt),
      });
      const admittedContextMessages = filterByPromptMode(taggedContextMessages, promptMode);
      // Close the deployment-wide shareable prefix with a cache breakpoint. Applied after the
      // promptMode filter so the boundary lands on a block that actually ships. Unconditional
      // by design: `IMessage.cache` only DECLARES a breakpoint - each backend decides whether
      // to translate it (Anthropic-family does, the others ignore it per the field's contract),
      // and the cacheStrategy built later in this method still governs the other breakpoints.
      markShareablePrefixBoundary(admittedContextMessages);
      // The per-turn sources that ride in the current user turn instead of system (see
      // PER_TURN_CONTEXT_SOURCES). Not under a promptMode: those callers asked for a request
      // they can compare against the bare model, and moving their own system messages would alter it.
      // `extraContext` moves only where the producer flagged it: the same channel carries the real
      // system prompt of voice, Slack and programmatic launches.
      const perTurnExtraContext = new Set<IMessage>(extraContextMessages.filter(m => m.perTurn === true) as IMessage[]);
      const perTurnContextMessages = new Set<IMessage>(
        promptMode
          ? []
          : admittedContextMessages.filter(t => isPerTurnContext(t, perTurnExtraContext)).map(t => t.message)
      );
      const contextAndSystemMessages: IMessage[] = admittedContextMessages.map(t => t.message);
      // Carries each message's source across into the builder, which sees only an IMessage[] and so
      // could otherwise decide what to drop on array position alone. Keyed by reference, which survives
      // the map above; if a source ever contributed the same object twice the last tag would win, and
      // both entries would then hold the same priority anyway.
      const systemPromptPriorities = new Map<IMessage, number>(
        admittedContextMessages.map(t => [t.message, SYSTEM_PROMPT_PRIORITY[t.source]])
      );
      const currentUserPromptMessages = [{ role: 'user' as const, content: effectiveUserPrompt }];
      // An explicit mode also excludes the admin templates this helper appends downstream
      // (FormatPromptTemplate, image prompt) - they are invisible from the assembly above, so the
      // source filter alone would leave them in front of a "raw" completion.
      //
      // Shared with the overflow-recovery rebuild further down, so a prompt rebuilt after shedding
      // history cannot carry different builder options than the first build.
      const buildOptions = {
        verbose: false,
        skipAdminPromptTemplates: Boolean(promptMode),
        imageGenerationAvailable,
        systemMessagePriority: (message: IMessage) => systemPromptPriorities.get(message),
      };
      // Every input count this turn (assembly budget, overflow guard, pre-reservation, [BILLING_DRIFT])
      // goes through this one tokenizer, so they all agree on the model's units: cl100k_base scaled up to
      // the model's own tokenizer (see tokenEstimateMultiplier).
      const estimateTokenizer = withTokenEstimateMultiplier(this.tokenizer, tokenEstimateMultiplier(modelInfo.id));
      // messageTruncationInfo is captured ONLY from this first build - the overflow-recovery rebuild
      // further down does not refresh it, so downstream telemetry always reflects the first attempt.
      const firstBuild = await buildAndSortMessages(
        previousMessages,
        contextAndSystemMessages,
        currentUserPromptMessages,
        maxSafeInputTokens,
        defaultAdminSettings,
        historyCount,
        logger,
        estimateTokenizer,
        buildOptions
      );
      let messages = firstBuild.messages;
      // Where the cache breakpoint belongs: the last message the next turn will reproduce as history.
      // Reassigned by the overflow-recovery rebuild below, which sheds turns and rebuilds `messages`.
      let lastHistoryMessage = previousMessages.at(-1);
      const messageTruncationInfo = firstBuild.messageTruncation;
      // Unlike messageTruncationInfo, this DOES get refreshed by the overflow-recovery rebuild below -
      // that rebuild produces fresh message identities, so pinning to the first build would report
      // both blocks as token_limit-excluded on every turn that overflows. `?? []` covers a test mock
      // stubbing buildAndSortMessages without this field - the real function always returns it.
      let injectedBlocks = firstBuild.injectedBlocks ?? [];
      // The length check is the part that matters: buildAndSortMessages returns an EMPTY messages
      // array when the input budget is non-positive, and `!messages` is false for `[]`, so an empty
      // prompt used to reach the model. It then answers confidently from nothing, which reads to the
      // user as the assistant ignoring their file rather than as a misconfiguration.
      if (!messages || messages.length === 0) {
        throw new Error(
          `Cannot build a prompt for ${requestedModelInfo.name || model}: no input budget. The model's context window ` +
            `(${contextLimit}) minus its reserved output (${safeMaxTokens}) leaves no room for input. Lower the ` +
            `max output tokens for this model, or pick a model with a larger context window.`
        );
      }

      logger.info(
        `⏱️ [${Date.now() - processStartTime}ms] Message building completed (${messages.length} total messages) in ${
          Date.now() - messageBuildingStartTime
        }ms`
      );

      // Step 6: Creating and Handling Completion
      const completionSetupStartTime = Date.now();
      this.sendStatusUpdate(quest, AWAITING_MODEL_STATUS, { statusAt: new Date() });

      this.logEvent(
        {
          userId: this.user.id,
          type: LLMEvents.QUEUE_HANDLER_START_MODEL,
          counterValue: n,
          // source: 'web' covers all callers of ChatCompletionProcess today
          // (chat UI, Slack quest processor, agent executor). If we later need
          // to distinguish agent/slack flows, thread source through the
          // constructor and override here.
          metadata: { sessionId, questId, modelName: model, source: 'web' },
        },
        { ability: this.userAbility }
      );

      const replies: { [key: number]: string } = {};
      for (let i = 0; i < n; i++) {
        replies[i] = '';
      }

      // Calculate input tokens and per-source breakdown in parallel
      const tokenCalculationStartTime = Date.now();
      const tokenCalcOptions = { estimateOnly: false, tokenizer: estimateTokenizer };
      let tokensBySource:
        | {
            systemPrompts: number;
            conversationHistory: number;
            mementos: number;
            fabFiles: number;
            urlContent: number;
            toolSchemas: number;
            userPrompt: number;
            lakeRetrieval?: number;
          }
        | undefined;

      const mementoMessages = featureContextMessages['mementos'] ?? [];
      let inputTokens = 0;
      // Whether inputTokens came from the char estimator rather than the encoder. The overflow guard
      // below reads this: an estimate is fine to bill and reserve against, but not to reject a turn on.
      let inputTokensEstimated = false;

      try {
        const [totalTokens, mementoTokens, fabTokens, urlTokens, historyTokens, userPromptTokens] = await Promise.all([
          calculateTotalTokenLength(messages, tokenCalcOptions),
          calculateTotalTokenLength(mementoMessages, tokenCalcOptions),
          calculateTotalTokenLength(fabMessages, tokenCalcOptions),
          calculateTotalTokenLength(urlMessages, tokenCalcOptions),
          calculateTotalTokenLength(previousMessages, tokenCalcOptions),
          calculateTotalTokenLength([{ role: 'user' as const, content: effectiveUserPrompt }], tokenCalcOptions),
        ]);
        // Establish the input floor from the messages total FIRST. calculateTotalTokenLength
        // succeeded (we're past the await above), so this is a known-good value. Keeping it as the
        // floor before the tool-schema count means a throw in that count can only cost us the tool
        // delta - it can never leave inputTokens at 0 and silently disable the overflow guard,
        // under-reserve credits, or under-bill the fallback/quest total.
        inputTokens = totalTokens;

        // Tool schemas ship to the provider as a separate `tools` request param (not in
        // `messages`), so the count above missed them - they were hardcoded to 0. Count the
        // serialized schema with the same tokenizer and add it on top, so pre-reservation, the
        // context-overflow guard, and the [BILLING_DRIFT] ratio reflect the tool block. The
        // {name, description, input_schema} shape is an estimate-only proxy (roughly the Anthropic
        // wire form); exact, per-backend serialization lives in each adapter's formatTools.
        // Wrapped in its own try/catch: tool descriptions can be untrusted third-party text (e.g.
        // MCP tools via generateMcpToolsFromCache) containing special-token literals that trip the
        // tokenizer's encode(); on failure we fall back to 0 (tools uncounted), preserving the
        // messages-total floor set above.
        let toolSchemaTokens = 0;
        if (allTools && allTools.length > 0) {
          try {
            const serializedToolSchemas = allTools
              .map(t =>
                JSON.stringify({
                  name: t.toolSchema.name,
                  description: t.toolSchema.description,
                  input_schema: t.toolSchema.parameters,
                })
              )
              .join('');
            toolSchemaTokens = await estimateTokenizer.countTokens(serializedToolSchemas);
          } catch (toolTokenError) {
            logger.warn(
              '📊 Failed to count tool-schema tokens; leaving tools uncounted for this estimate',
              toolTokenError
            );
          }
        }

        inputTokens += toolSchemaTokens;
        logger.info(
          `⏱️ [${Date.now() - processStartTime}ms] Token calculation completed (${inputTokens} input tokens, ${toolSchemaTokens} in tool schemas) in ${
            Date.now() - tokenCalculationStartTime
          }ms`
        );

        // OVERFLOW SAFETY NET (see also the verbatim-budget reservation above). Part 1's
        // reserve normally makes compaction fire BEFORE a turn overflows, but overhead we
        // can't see when the summary boundary is chosen - MCP-expanded tool schemas, an
        // unusually large running summary - can still push a turn over. Throwing here would
        // kill the turn before the reactive summarizer's onComplete runs, permanently
        // bricking a heavy session. Instead shed the oldest verbatim turns and rebuild (via
        // the same tested buildAndSortMessages, so tool pairing stays intact) until the REAL
        // tokenizer says it fits, or nothing is left to shed. Only the overflow path pays this;
        // the common path is unchanged. NOTE: these shed turns are dropped from THIS turn only
        // and are not folded into contextSummary (the message layer has no quest-id boundary);
        // the estimate-layer boundary keeps advancing normally on subsequent turns.
        let effectiveTotalTokens = totalTokens;
        let effectiveHistoryTokens = historyTokens;
        if (
          inputTokens > maxSafeInputTokens &&
          previousMessages.length > 0 &&
          // If tool schemas alone already consume the whole budget, maxSafeInputTokens -
          // toolSchemaTokens is <= 0 and no amount of history shedding can recover: skip straight to
          // the hard-overflow check below instead of calling buildAndSortMessages with an invalid
          // budget, which would log at error severity for an outcome this branch already knows is
          // unrecoverable.
          toolSchemaTokens < maxSafeInputTokens
        ) {
          let recoveryHistory: IMessage[] = previousMessages;
          let shedTurns = 0;
          // Baseline from the first build (the full maxSafeInputTokens budget, not the
          // tool-schema-reserved one below) - a system message present there is content that should
          // survive recovery. preSystemBudget/systemTokenCap derive only from the budget argument, which
          // is fixed at maxSafeInputTokens - toolSchemaTokens for every iteration of this loop, so once
          // that reservation is too small to admit any system message it stays too small on every
          // iteration - shedding more history cannot free system-prompt budget.
          const hadSystemMessages = messages.some(message => message.role === 'system');
          while (inputTokens > maxSafeInputTokens) {
            const trimmed = dropOldestHistoryTurn(recoveryHistory);
            if (!trimmed) break; // only the most-recent turn left: system/tools/prompt itself is oversized
            recoveryHistory = trimmed;
            lastHistoryMessage = recoveryHistory.at(-1);
            // messageTruncationInfo is deliberately not refreshed here - it stays pinned to the first build.
            // Reserve toolSchemaTokens up front: this loop recomputes inputTokens as effectiveTotalTokens
            // + toolSchemaTokens at the bottom of every iteration, so budgeting this rebuild on the raw
            // maxSafeInputTokens would let it report "fits" and still overflow once tools are added back.
            const { messages: rebuilt, injectedBlocks: rebuiltBlocks } = await buildAndSortMessages(
              recoveryHistory,
              contextAndSystemMessages,
              currentUserPromptMessages,
              maxSafeInputTokens - toolSchemaTokens,
              defaultAdminSettings,
              historyCount,
              logger,
              estimateTokenizer,
              buildOptions
            );
            if (!rebuilt || rebuilt.length === 0) break; // keep the last good build; guard below decides
            // A non-empty rebuild can still have silently dropped every system message: the reserved
            // budget can land small enough that buildAndSortMessages' own system-prompt cap admits none
            // of them, and messageTruncation never reports this (its removed-message tracking only
            // covers history/content, not the system-candidate admission loop). Reject it the same way
            // as an empty rebuild rather than accepting a completion missing its system-role content.
            if (hadSystemMessages && rebuilt.every(message => message.role !== 'system')) break;
            messages = rebuilt;
            // Unlike messageTruncationInfo, refreshed here: the rebuild produces fresh message
            // identities, so the first build's injectedBlocks would misreport delivery against this
            // payload.
            injectedBlocks = rebuiltBlocks ?? [];
            shedTurns++;
            [effectiveTotalTokens, effectiveHistoryTokens] = await Promise.all([
              calculateTotalTokenLength(messages, tokenCalcOptions),
              calculateTotalTokenLength(recoveryHistory, tokenCalcOptions),
            ]);
            inputTokens = effectiveTotalTokens + toolSchemaTokens;
          }
          if (shedTurns > 0) {
            logger.warn(
              `⚠️ [Context Overflow Recovery] Shed ${shedTurns} oldest verbatim turn(s) and rebuilt; ` +
                `inputTokens now ${inputTokens}/${maxSafeInputTokens}. The verbatim budget under-reserved ` +
                `overhead this turn (likely MCP tools or a large running summary).`
            );
          }
        }

        // System prompts = the messages-only total (totalTokens) minus the known message sources.
        // This avoids double-counting (mementos/project are system-role but tracked separately) and
        // captures all other system content (dateTimeContext, toolPrompt, agentDetection, etc.).
        // Derived from totalTokens, NOT inputTokens, so the tool-schema count never inflates it.
        // Uses the post-recovery effective totals so a shed turn isn't double-counted as history.
        // Lake content is still inside this residual HERE. It is promoted to its own bucket below,
        // once systemPromptDetails has been derived, so what gets persisted is net of the lake layers.
        const knownSourceTokens = fabTokens + effectiveHistoryTokens + mementoTokens + urlTokens + userPromptTokens;
        const systemPromptTokens = Math.max(0, effectiveTotalTokens - knownSourceTokens);

        tokensBySource = {
          systemPrompts: systemPromptTokens,
          conversationHistory: effectiveHistoryTokens,
          mementos: mementoTokens,
          fabFiles: fabTokens,
          urlContent: urlTokens,
          toolSchemas: toolSchemaTokens,
          userPrompt: userPromptTokens,
        };

        logger.info(`📊 Token breakdown by source calculated`, tokensBySource);
      } catch (tokenBreakdownError) {
        logger.warn(`📊 Failed to calculate token breakdown:`, tokenBreakdownError);
        if (inputTokens === 0) {
          // Zero is not a neutral "unknown" downstream: it disables the context-overflow guard and
          // the pre-reservation eligibility check, and on backends that report no provider usage
          // (DeepSeek, Llama-on-Bedrock streaming) settlement falls back to this figure and
          // under-bills the turn. The estimate is pure char math with no encoder involved
          // (estimateTokenLength), so it cannot fail the way the real count just did.
          try {
            inputTokens = await calculateTotalTokenLength(messages, { ...tokenCalcOptions, estimateOnly: true });
            inputTokensEstimated = true;
            logger.warn(`📊 Input tokens fell back to the char-based estimate: ${inputTokens}`);
          } catch (estimateFallbackError) {
            logger.error(`📊 Estimate fallback failed; input tokens stay 0 for this turn`, estimateFallbackError);
          }
        }
      }

      // Per-source breakdown, derived from the same tagged list the prompt was assembled
      // from (see systemPromptSources) rather than re-listed by hand here. The hand-written
      // version this replaces covered a third of the sources and reported a `session_summary`
      // row built from `session.summary`, a field the assembled prompt never carried - it
      // carries `session.contextSummary`. The two always-on floor sources come from
      // systemPromptFloorTelemetry's buildAlwaysOnFloorDetails, which owns those rows outright -
      // including the wasIncluded:false inventory rows a derivation from the admitted stack
      // cannot produce; inclusion is read off the admitted stack rather than the raw settings
      // gates, so a promptMode that strips a block reports it excluded instead of billed.
      // The two blocks buildAndSortMessages appends downstream of this stack (FormatPromptTemplate,
      // image prompt) are itemized separately below via buildInjectedBlockDetails, reading
      // injectedBlocks back off that call rather than re-deriving the same gates a second time here.
      //
      // Persisted on the quest for every completion - unlike contextTelemetry, which exists
      // only when enhanced telemetry is on - so the API layer can report which prompts fed a
      // completion instead of leaving callers to infer it from behavior. Guarded: a counting
      // failure must degrade to a missing breakdown, never a failed completion.
      // What actually reached the model, by reference, read off the final payload so it accounts for
      // overflow recovery too. The budget can drop a system message deliberately now, so being in the
      // admitted stack no longer means being in the prompt, and every inclusion claim below has to be
      // read from here rather than from the assembly.
      const deliveredMessages = new Set<IMessage>(messages);
      const droppedSources = admittedContextMessages
        .filter(t => t.message.role === 'system')
        .reduce<Map<PromptSourceId, boolean>>(
          (kept, t) => kept.set(t.source, (kept.get(t.source) ?? false) || deliveredMessages.has(t.message)),
          new Map()
        );
      const shedSourceNames = [...droppedSources]
        .filter(([, survived]) => !survived)
        .map(([source]) => PROMPT_SOURCE_METADATA[source].name);
      if (shedSourceNames.length > 0) {
        // Deliberate, but not something to leave silent: the assistant's behaviour changes and only
        // this line says which instructions it lost.
        logger.warn(
          `📊 System prompts dropped to fit the input budget (${shedSourceNames.length}): ${shedSourceNames.join(', ')}`
        );
      }
      // Forced retrieval published its citation chips before the budget ran. Its lake prompt and its
      // passages are separate messages of one source, and the source-level map above ORs them, so read
      // delivery per message: a kept lake prompt must not mask a dropped passages block. The feature
      // then decides what actually justifies withdrawing, since it alone knows which message is which.
      const knowledgeRetrievalMessageShed = admittedContextMessages.some(
        t => t.source === 'knowledgeRetrieval' && t.message.role === 'system' && !deliveredMessages.has(t.message)
      );
      if (knowledgeRetrievalMessageShed) {
        this.features.get('knowledgeRetrieval')?.onContextDropped?.(quest, deliveredMessages);
      }

      const countSystemBlockTokens = (content: string) =>
        calculateTotalTokenLength([{ role: 'system' as const, content }], tokenCalcOptions);
      let systemPromptDetails: SystemPromptDetail[] | undefined;
      try {
        systemPromptDetails = await toPromptDetails(
          admittedContextMessages.filter(t => !ALWAYS_ON_FLOOR_SOURCES.includes(t.source)),
          messages => calculateTotalTokenLength(messages, tokenCalcOptions),
          deliveredMessages
        );
        // Two different questions, and the floor rows need both: whether the gates admitted a block at
        // all, and whether it survived the budget. Collapsing them would report a block the window could
        // not fit as though an admin had switched it off.
        const admitted = (source: PromptSourceId) => admittedContextMessages.some(t => t.source === source);
        const delivered = (source: PromptSourceId) =>
          admittedContextMessages.some(t => t.source === source && deliveredMessages.has(t.message));
        systemPromptDetails.push(
          ...(await buildAlwaysOnFloorDetails(
            {
              artifactEmissionEnabled: admitted('artifactEmission'),
              artifactEmissionContent,
              // The helper models exactly one exclusion ("local model"); a mode that strips
              // the help-center block must surface the same way: excluded, zero tokens.
              isLocalModel: !admitted('helpCenter'),
              helpCenterContent,
              artifactEmissionDelivered: delivered('artifactEmission'),
              helpCenterDelivered: delivered('helpCenter'),
            },
            countSystemBlockTokens
          ))
        );
      } catch (detailsError) {
        logger.warn(`📊 Failed to derive system prompt details:`, detailsError);
      }

      // Isolated from the try above: buildInjectedBlockDetails is new, so a throw here must not
      // drop the floor rows toPromptDetails/buildAlwaysOnFloorDetails already computed.
      if (systemPromptDetails) {
        try {
          systemPromptDetails.push(...(await buildInjectedBlockDetails(injectedBlocks, countSystemBlockTokens)));
        } catch (injectedDetailsError) {
          logger.warn(`📊 Failed to itemize injected format/image prompt blocks:`, injectedDetailsError);
        }
        // Sorted once, after every batch has landed, so the persisted array reads in the order the
        // model sees the blocks rather than the order the three helpers happened to run.
        systemPromptDetails = sortDetailsByDeliveryOrder(systemPromptDetails);
        quest.promptMeta!.context!.systemPromptDetails = systemPromptDetails;
      }

      // Promote the lake layers out of the residual. `tokensBySource.systemPrompts` above is gross -
      // it still contains the forced-retrieval and lake-memory content - so move exactly the tokens
      // the layer rows recorded as delivered into a bucket of their own, conserving the sum rather
      // than counting the lake messages a second time. One counter, and a lake block the budget
      // dropped is not billed (the rows carry `wasIncluded`). `undefined` means the details never
      // derived, so the volume is unknown and the residual stays gross rather than claiming zero.
      if (tokensBySource) {
        const lakeTokens = lakeContentTokens(systemPromptDetails);
        if (lakeTokens !== undefined) {
          tokensBySource = {
            ...tokensBySource,
            systemPrompts: Math.max(0, tokensBySource.systemPrompts - lakeTokens),
            lakeRetrieval: lakeTokens,
          };
        }
      }

      // Opt-in only, and built from the same tagged stack the breakdown above is derived from, so
      // the text and the metadata describing it can never disagree. Response-only: nothing here is
      // written to the quest.
      if (parsedBody.includeSystemPrompt) {
        try {
          this.systemPromptText = buildSystemPromptText(
            admittedContextMessages,
            deliveredMessages,
            undefined,
            injectedBlocks,
            perTurnContextMessages
          );
        } catch (promptTextError) {
          logger.warn(`📊 Failed to itemize the effective system prompt:`, promptTextError);
        }
      }

      // Feed breakdown into telemetry builder for detailed system prompt tracking
      if (telemetryBuilder && systemPromptDetails) {
        try {
          const systemPromptTokensTotal = systemPromptDetails.reduce((sum, p) => sum + p.tokenCount, 0);

          telemetryBuilder.setSystemPrompts({
            prompts: systemPromptDetails,
            totalTokens: systemPromptTokensTotal,
            duplicateCount: quest.promptMeta?.context?.duplicateSystemPromptCount ?? 0,
          });

          if (tokensBySource) {
            telemetryBuilder.setTokensBySource(tokensBySource);
          }
        } catch (telemetryError) {
          logger.warn(`📊 [Telemetry] Failed to set system prompt details:`, telemetryError);
        }
      }

      // Save tokensBySource on the quest for all paths (overflow and success)
      if (tokensBySource) {
        quest.promptMeta!.context!.tokensBySource = tokensBySource;
      }

      // Every backend refuses a conversation with nothing readable in it (a blank prompt with no
      // history or attachments). Refuse here, before any credit is reserved, instead of as a provider error.
      if (!hasReadableConversationMessage(messages)) {
        throw new EmptyConversationError();
      }

      // Detect and handle context overflow with detailed breakdown.
      // Measured counts only: the estimator assumes 3.5 chars/token against prose that really runs
      // ~6, so it over-counts prose by up to ~1.7x. Rejecting a turn on that figure would fail
      // perfectly valid requests, and the recovery loop above never ran on the estimate path either.
      const exceedsLaneCeiling = lanePromptCeiling !== undefined && inputTokens > lanePromptCeiling;
      if (inputTokensEstimated && inputTokens > maxSafeInputTokens && !exceedsLaneCeiling) {
        logger.warn(
          `⚠️ Skipping the context-overflow guard: input tokens are an estimate (${inputTokens} vs ` +
            `${maxSafeInputTokens} limit), not an encoder count. Letting the provider be the judge.`
        );
      }
      if ((!inputTokensEstimated || exceedsLaneCeiling) && inputTokens > maxSafeInputTokens) {
        if (exceedsLaneCeiling) this.cheapLane?.onPromptRefused?.();
        // Persist telemetry before throwing - the outer catch block's saveQuest() writes it to MongoDB
        if (telemetryBuilder) {
          telemetryBuilder.setContextWindow({
            inputTokens,
            outputTokens: 0,
            contextWindowLimit: contextLimit,
            utilizationPercentage: parseFloat(((inputTokens / contextLimit) * 100).toFixed(2)),
            reservedOutputTokens: safeMaxTokens,
            overflowDetected: true,
            overflowAmount: inputTokens - maxSafeInputTokens,
          });
          quest.promptMeta!.contextTelemetry = telemetryBuilder.build();
        }

        const mementoCount = (featureContextMessages['mementos'] ?? []).length;
        throw new ContextOverflowError(
          buildContextOverflowMessage({
            modelName: requestedModelInfo.name || model,
            inputTokens,
            maxSafeInputTokens,
            tokensBySource,
            messageCount: messages.length,
            mementoCount,
          }),
          {
            modelId: model,
            inputTokens,
            maxSafeInputTokens,
            contextLimit,
            reservedOutputTokens: safeMaxTokens,
            tokenBreakdown: tokensBySource ?? null,
            messageCount: messages.length,
            mementoCount,
          }
        );
      }

      // Block disputed accounts regardless of credit enforcement setting -
      // disputePending is a fraud prevention gate, not a credit-accounting gate.
      if (this.user.disputePending) {
        throw new InsufficientCreditsError(
          'Your account is under review due to a payment dispute. Please contact support to resolve this.'
        );
      }

      // Credits are priced on the requested model; token sizing stays on the one that runs.
      const chargedModelInfo = this.ledgerModel(modelInfo);

      // Restricted-tier daily token cap; refused like an empty balance.
      if (
        shadowSettings &&
        !(await reserveShadowTokenBudget(this.user, shadowSettings.dailyTokenCap, { cache: this.db.caches }))
      ) {
        await this.recordLimitEvent(logger, 'insufficient_credits', chargedModelInfo.id, {
          reason: 'restricted_tier_token_cap',
        });
        throw new InsufficientCreditsError(
          buildInsufficientCreditsMessage({
            available: 0,
            required: usdToCredits(getTextModelCost(chargedModelInfo, inputTokens, safeMaxTokens)) || 1,
            organizationName: organization?.name,
          }),
          'insufficient_credits'
        );
      }

      const resolveResearchRunModel = (requested: ModelInfo): ModelInfo =>
        shadowSettings
          ? (resolveShadowModelInfo(this.user, requested, models, shadowSettings.allowlist, logger, {
              orgModelPolicy,
            }) ?? requested)
          : requested;

      this.turnCreditLimiter = null;
      if (adminSettingsEnforceCredits) {
        const creditValidationStartTime = Date.now();

        // Atomic pre-reservation: reserve estimated credits BEFORE streaming begins
        // This prevents race conditions where concurrent requests overdraw the balance.
        // Pattern: recorded hold + check + rollback; see chatCreditHold.ts for how a hold is closed.
        //
        // Priced on a realistic output size, NOT safeMaxTokens: that is a ceiling the
        // model usually stops far short of, and holding it would gate the turn on a cost
        // it will not incur. See reservationOutputTokens for the under-reservation
        // tradeoff this accepts; settlement below charges actual usage either way.
        //
        // The Anthropic adapters raise the max_tokens they send past safeMaxTokens for thinking
        // (buildThinkingParams), so the hold and the member cap below are priced on the ceiling
        // actually sent, and a turn that thinks is held like one that reasons inside its output budget.
        const sentMaxTokens = sentMaxTokensFor(
          modelInfo,
          chatReasoningOptionsFor(modelInfo, explicitReasoningEffort, chatThinking).thinking,
          safeMaxTokens
        );
        // Research mode runs every enabled configuration instead of the primary, so it holds each of
        // them at the output ceiling it runs with (researchConfigMaxTokens), and the cap below too.
        // Size each configuration on its executing model; credit pricing keeps the requested model.
        // Thinking is inherited from the turn and reconciled per executing model, as in ResearchModeService.
        const researchThinking = chatThinking;
        const researchCosts = isResearchMode
          ? researchMode.configurations
              .filter(config => config.enabled)
              .map(config => {
                const configModel = models.find(m => m.id === config.model);
                if (!configModel) throw new BadRequestError(`Invalid model: "${config.model}" is not available`);
                const runConfigModel = resolveResearchRunModel(configModel);
                const requested = researchConfigMaxTokens(config.parameters?.maxTokens, safeMaxTokens, runConfigModel);
                const ceiling = sentMaxTokensFor(
                  runConfigModel,
                  chatReasoningOptionsFor(runConfigModel, explicitReasoningEffort, researchThinking).thinking,
                  requested
                );
                return {
                  hold: getTextModelCost(
                    configModel,
                    inputTokens,
                    reservationOutputTokens(ceiling, ceiling > requested || reasonsWithinOutputBudget(runConfigModel))
                  ),
                  ceiling: getTextModelCost(configModel, inputTokens, ceiling),
                };
              })
          : null;
        const usdCost = researchCosts
          ? researchCosts.reduce((sum, cost) => sum + cost.hold, 0)
          : primaryTurnReservationUsd(
              chargedModelInfo,
              inputTokens,
              reservationOutputTokens(
                sentMaxTokens,
                sentMaxTokens > safeMaxTokens || reasonsWithinOutputBudget(modelInfo)
              ),
              sessionCacheTtlFor(modelInfo)
            );
        const requiredCredits = usdToCredits(usdCost);

        const reservationUserCredits = payer.balance();

        // The payer's own limits, before anything is held. The member cap is priced on the unshrunk
        // ceiling rather than the hold: it has no settlement counterpart (see memberCreditCap.ts), so
        // an under-estimate lets a member blow past the cap in one turn with nothing left to catch it.
        // Still not an upper bound on the turn - it prices one round at the uncached input rate on the
        // primary model, so a tool loop, a cache-write turn, or a fallback hop can each settle above it.
        const refusal = await payer.checkCanAfford(
          {
            requiredCredits,
            capCheckCredits: usdToCredits(
              researchCosts
                ? researchCosts.reduce((sum, cost) => sum + cost.ceiling, 0)
                : getTextModelCost(chargedModelInfo, inputTokens, sentMaxTokens)
            ),
            ...(admittedTurn ? { cheapLane: admittedTurn } : {}),
          },
          details => this.recordLimitEvent(logger, 'insufficient_credits', chargedModelInfo.id, details)
        );
        if (refusal) throw new InsufficientCreditsError(refusal.message, refusal.code);

        // Preserve low-credits notification (checks current balance before reservation). A platform
        // balance is the budget hold, not credits anyone can top up.
        if (payer.kind !== 'platform' && reservationUserCredits < LOW_CREDIT_ALERT_THRESHOLD) {
          const { getNotificationDeduplicator } = await import('@bike4mind/utils');
          getNotificationDeduplicator()
            .handleLowCreditNotification(
              this.user.id,
              this.user.name || 'Unknown',
              this.user.email || 'No email',
              reservationUserCredits,
              payer.organization ? { id: payer.organization.id, name: payer.organization.name } : null,
              this.slackWebhookUrl
            )
            .catch((error: Error) => {
              logger.error('Failed to send low credits notification:', error);
            });
        }

        this.turnProjectId = await resolveUsageProject({
          projectId,
          user: this.user,
          projects: this.db.projects,
          ownerId: payer.ownerId,
          ownerType: payer.ownerType,
        }).catch(() => {
          logger.warn('Project usage attribution unavailable; recording as Unassigned');
          return undefined;
        });
        const holderAfterReservation = await payer.holdCredits(requiredCredits);

        if (!holderAfterReservation || holderAfterReservation.currentCredits < 0) {
          // Rollback immediately and reject
          await payer.returnHeldCredits();
          await payer.releaseHold('unspent');
          const actualBalance = (holderAfterReservation?.currentCredits ?? 0) + requiredCredits;
          const errorMessage = buildInsufficientCreditsMessage({
            // Only a balance that was already negative before this hold is debt; otherwise a
            // sibling hold still in flight is what pushed it below zero.
            available: reservationUserCredits < 0 ? actualBalance : Math.max(0, actualBalance),
            required: requiredCredits,
            organizationName: payer.organization?.name,
          });
          await this.recordLimitEvent(logger, 'insufficient_credits', chargedModelInfo.id, {
            reason: 'balance',
            requiredCredits,
            availableCredits: actualBalance,
          });
          throw new InsufficientCreditsError(errorMessage, 'insufficient_credits');
        }
        try {
          await assertInterventionSpendAllowed(
            { userId: this.user.id, credits: requiredCredits },
            { users: this.db.users, window: this.db.newAccountSpendCap.interventionSpendWindow }
          );
        } catch (interventionRefusal) {
          await payer.returnHeldCredits();
          await payer.releaseHold('unspent');
          throw interventionRefusal;
        }

        // Update in-memory balance so mid-stream tool validation sees the reduced balance
        payer.syncBalance(holderAfterReservation.currentCredits);

        // Notify if balance will drop below the alert threshold after reservation
        if (payer.kind !== 'platform' && holderAfterReservation.currentCredits < LOW_CREDIT_ALERT_THRESHOLD) {
          const { getNotificationDeduplicator } = await import('@bike4mind/utils');
          getNotificationDeduplicator()
            .handleLowCreditNotification(
              this.user.id,
              this.user.name || 'Unknown',
              this.user.email || 'No email',
              holderAfterReservation.currentCredits,
              payer.organization ? { id: payer.organization.id, name: payer.organization.name } : null,
              this.slackWebhookUrl
            )
            .catch((error: Error) => {
              logger.error('Failed to send low credits notification:', error);
            });
        }

        // Store reservation details for post-completion reconciliation
        this.reservedCredits = requiredCredits;
        this.reservedPayer = payer;
        this.reservedCreditHolder = holderAfterReservation;
        this.unchargedAllowances = unchargedTurnAllowances(defaultAdminSettings);
        this.reservationBasis = {
          modelInfo,
          inputTokens,
          // A granted turn reuses the lane's limits but is not lane spend.
          ...(laneModels && payer.kind !== 'organization' && !this.grantedModelId
            ? { cheapLaneModels: laneModels }
            : {}),
        };

        // The hold is a realistic estimate, not a bound: cap the turn at what this payer can pay
        // (chatCreditCap.ts), and refuse it now if that cannot buy even a short answer. Research
        // mode runs several configurations in parallel off one hold and is left to the hold alone.
        // The limit is priced off this hold-time snapshot, so it bounds one turn, not concurrent ones.
        if (!isResearchMode) {
          const hasPaidPlan =
            payer.kind === 'user' &&
            (await this.resolveEntitlementKeys().then(
              ({ keys, resolved }) => resolved && keys.includes(PAID_PLAN_ENTITLEMENT_KEY),
              () => false
            ));
          const allowanceCredits = completionOverdraftAllowance({
            billedToOrganization: payer.kind === 'organization',
            hasPaidPlan,
            allowanceCredits: Number(getSettingsValue('paidCompletionOverdraftCredits', defaultAdminSettings)),
          });
          const balanceBeforeHold = holderAfterReservation.currentCredits + requiredCredits;
          const limiter = new TurnCreditLimiter(balanceBeforeHold + allowanceCredits, allowanceCredits);
          const firstRound = limiter.beginRound({
            modelInfo: chargedModelInfo,
            inputTokens,
            inputUsd: conservativeRoundInputUsd(chargedModelInfo, inputTokens, sessionCacheTtlFor(modelInfo)),
            spentUsd: 0,
            maxOutputTokens: sentMaxTokens,
          });
          if (!firstRound.affordable) {
            await this.releaseReservedCredits(questId, logger, 'unspent');
            await this.recordLimitEvent(logger, 'insufficient_credits', chargedModelInfo.id, {
              reason: 'balance',
              requiredCredits: firstRound.minimumCredits,
              availableCredits: balanceBeforeHold,
            });
            throw new InsufficientCreditsError(
              buildInsufficientCreditsMessage({
                available: balanceBeforeHold,
                required: firstRound.minimumCredits,
                organizationName: payer.organization?.name,
              }),
              'insufficient_credits'
            );
          }
          if (firstRound.outputTokens < sentMaxTokens) {
            logger.info('[CREDIT_CAP] Output budget lowered to what the balance can pay for', {
              model: modelInfo.id,
              maxTokens: sentMaxTokens,
              affordableOutputTokens: firstRound.outputTokens,
              allowanceCredits,
            });
          }
          this.turnCreditLimiter = limiter;
        }

        logger.info(
          `⏱️ [${Date.now() - processStartTime}ms] Credit pre-reservation completed in ${
            Date.now() - creditValidationStartTime
          }ms (reserved ${requiredCredits} credits, balance now ${holderAfterReservation.currentCredits})`
        );
      }

      quest.promptMeta!.context!.totalMessageCount = totalMessageCount;
      quest.promptMeta!.tokenUsage = {
        ...quest.promptMeta!.tokenUsage,
        inputTokens,
      };
      quest.promptMeta!.context!.mementoCount = (featureContextMessages['mementos'] ?? []).length;
      quest.promptMeta!.context!.attachedFiles = convertedFabFiles.map(file => ({
        name: file.fileName,
        type: file.mimeType,
        size: file.fileSize ?? 0,
      }));
      quest.promptMeta!.context!.messageHistoryLength = messages.length;
      quest.promptMeta!.prompt = message;
      quest.promptMeta!.questId = questId;
      quest.promptMeta!.performance ??= {};
      quest.promptMeta!.performance!.contextRetrievalTime = Date.now() - processStartTime;
      quest.reply = null;

      // Do NOT persist extraContextMessages CONTENT into promptMeta: the quest is serialized
      // to the client on many read paths (res.json({ quest }), chat history, WS), and for legacy
      // product-surface sessions extraContextMessages carries a server-owned proprietary prompt
      // - persisting it would leak the prompt to the client, the
      // same class of leak as systemPromptText. Nothing reads this
      // field back (verified repo-wide: the only reference was this write); the count below
      // preserves the debugging/tracking intent without the content.
      if (extraContextMessages.length > 0) {
        logger.debug(
          `📨 [EXTRA_CONTEXT] ${extraContextMessages.length} extra context messages (not persisted to promptMeta)`
        );
      }

      // Add system prompt tracking to promptMeta
      quest.promptMeta!.context!.sessionFileIds = sessionFabFileIds;
      quest.promptMeta!.context!.messageFileIds = messageFileIds;
      quest.promptMeta!.context!.knowledgeInlining = {
        attachedCount: corpusInlinePlan.attachedCount,
        retrievableCount: corpusInlinePlan.retrievableCount,
        deferredCount: corpusInlinePlan.deferredKnowledgeIds.length,
        deferredToRetrieval: corpusInlinePlan.deferredToRetrieval,
        minInlineTokensPerDoc: corpusInlinePlan.minInlineTokensPerDoc,
      };
      quest.promptMeta!.context!.globalSystemFileIds = globalSystemFileIds;
      quest.promptMeta!.context!.userSystemFileIds = enabledSystemFileIds;
      quest.promptMeta!.context!.dedupedSystemPrompts = dedupedFileIds;
      quest.promptMeta!.context!.totalSystemPromptCount = allFileIdsBeforeDedup.length;
      quest.promptMeta!.context!.duplicateSystemPromptCount = allFileIdsBeforeDedup.length - dedupedFileIds.length;

      // Track project system prompts separately
      const projectFileIds = featureContextMessages['project']
        ? // eslint-disable-next-line @typescript-eslint/no-explicit-any
          featureContextMessages['project'].map((msg: any) => msg.metadata?.fileId).filter(Boolean)
        : [];
      quest.promptMeta!.context!.projectSystemFileIds = projectFileIds;

      // File-level breakdown of every system-prompt source, by bucket - see
      // buildSystemPromptSourceFiles for why fileName is absent for project-sourced entries.
      quest.promptMeta!.context!.systemPromptSources = buildSystemPromptSourceFiles(
        new Map(convertedFabFiles.map(file => [file.id, file.fileName])),
        {
          global: globalSystemFileIds,
          userEnabled: enabledSystemFileIds,
          project: projectFileIds,
        }
      );

      logger.info(
        `⏱️ [${Date.now() - processStartTime}ms] === CONTEXT RETRIEVAL PHASE COMPLETED in ${
          Date.now() - processStartTime
        }ms ===`
      );
      logger.info(
        `⏱️ [${Date.now() - processStartTime}ms] Completion setup completed in ${
          Date.now() - completionSetupStartTime
        }ms`
      );

      let stopSignalSent = false;
      const actualTokenUsage: Pick<
        CompletionInfo,
        | 'inputTokens'
        | 'outputTokens'
        | 'cacheReadInputTokens'
        | 'cacheCreationInputTokens'
        | 'cacheWrite1hInputTokens'
        | 'turnUsage'
      > & { stopReason?: string } = {
        inputTokens: undefined,
        outputTokens: undefined,
        cacheReadInputTokens: undefined,
        cacheCreationInputTokens: undefined,
        cacheWrite1hInputTokens: undefined,
        turnUsage: undefined,
        stopReason: undefined,
      };
      let cacheTtlForSettlement: PromptCacheTtl = DEFAULT_PROMPT_CACHE_TTL;
      if (this.reservationBasis) this.reservationBasis.reported = actualTokenUsage;
      unrecordedShadowUsage = actualTokenUsage;

      if (THROTTLE_INTERVAL) {
        logger.info(`🚫 [STREAMING] Server throttling DISABLED for maximum TTFVT in ${process.env.NODE_ENV} mode`);
      } else {
        logger.info(`⏱️ [STREAMING] Server throttling enabled: ${THROTTLE_INTERVAL}ms interval`);
      }

      // Add timing logs
      const streamStartTime = Date.now();
      let chunkCount = 0;

      /**
       * Wipe everything that describes a single streaming attempt, so a retry starts clean.
       *
       * The timings reset with the rest of it because a retry discards the reply the user was
       * shown, and `promptMeta.model` is relabelled to whichever model finally answers. Keeping
       * a first attempt's fast TTFVT would attribute it to the model that replaced it - the row
       * would claim sub-second on a turn the user watched freeze.
       *
       * Scope, and it is not uniform: `streamStartTime` is declared outside the retry loop, so
       * `streamingPerformance.totalStreamTime` spans every attempt - but `chunkCount` and `replies`
       * are reset here, so `totalChars` and `chunkCount` describe the last attempt only, and
       * `charsPerSecond` divides one by the other and understates on any retried turn. The resets
       * are what let a retry restart cleanly and are deliberately kept; the TTFVT pair is
       * per-attempt by design.
       */
      const resetStreamStateForRetry = () => {
        for (const key of Object.keys(replies)) {
          replies[parseInt(key)] = '';
        }
        quest.replies = [];
        chunkCount = 0;
        quest.promptMeta!.performance!.firstChunkTime = undefined;
        quest.promptMeta!.performance!.firstTokenTime = undefined;
        webSearchBudget.reset();
        toolFailureGuard.reset();
        liveToolSteps.reset();
      };

      logger.info(`⏱️ [${Date.now() - processStartTime}ms] === LLM STREAMING PHASE START ===`);

      // Determine reasoning effort: user preference takes precedence over auto-classification
      // If user set 'auto' or null, use auto-classification from queryComplexity
      if (explicitReasoningEffort) {
        logger.info(`🧠 [ReasoningEffort] Using user preference: ${explicitReasoningEffort}`);
      } else {
        logger.info(`🧠 [ReasoningEffort] Using auto-classification from complexity: ${queryComplexity}`);
      }

      const options: Partial<ICompletionOptions> = {
        temperature: effectiveTemperature,
        topP,
        n: 1, // TODO: Force it to 1 for now. We need to reimplement how we handle multiple responses
        stream: modelInfo.can_stream && stream,
        maxTokens: safeMaxTokens,
        logitBias: logitBias ?? undefined,
        // Pass query complexity for auto-classification of reasoning effort
        complexity: queryComplexity as 'simple' | 'contextual' | 'complex',
        // Pass explicit user reasoning effort preference (if not 'auto'); narrowed per attempt below
        reasoningEffort: explicitReasoningEffort,
        // Gate on can_think so we never ask a non-thinking model to think:
        // Ollama returns a hard 400 ("does not support thinking") for think:true
        // on such a model, which would fail the whole completion.
        thinking: chatThinking,
        tools: allTools,
        // The adapters append a model-identity line on their own; see resolveIdentityReminder.
        ...resolveIdentityReminder({ promptMode, offeredToolNames }),
      };

      // Create an AbortController to allow cancelling the request. Set up before the Research
      // Mode branch below, which returns early: both paths share one controller and one watcher,
      // and the holder assignment is what lets tools on the research path see the turn signal.
      const abortController = new AbortController();
      // Make the signal available to subagents via the closure captured by buildTools
      abortSignalHolder.signal = abortController.signal;
      this.thinkingMeter = new ThinkingMeter({ signal: abortController.signal, promptTokens: inputTokens });
      // Plain abort(), not abort(reason): a custom reason would surface as a non-abort error.
      if (abortSignal?.aborted) abortController.abort();
      else abortSignal?.addEventListener('abort', () => abortController.abort(), { once: true });

      // Store reference to the AbortController in a map using questId as key
      // This is used for actual request cancellation when a quest is stopped
      if (!this.abortControllers) {
        this.abortControllers = new Map();
      }
      this.abortControllers.set(questId, abortController);

      // Clean up the abort controller reference once completion is done
      const cleanupAbortController = () => {
        if (this.abortControllers && this.abortControllers.has(questId)) {
          this.abortControllers.delete(questId);
        }
      };

      // A user Stop has already persisted 'stopped' (sessionOperations.ts), and an aborted
      // backend resolves rather than throws, so the success path must not overwrite it.
      const successStatus = (): 'done' | 'stopped' =>
        stopSignalSent || (abortController.signal.aborted && !this.turnCreditLimiter?.stoppedForCredits)
          ? 'stopped'
          : 'done';

      // Set up a dedicated cancellation watcher that checks more frequently
      // than the regular status updates
      let giveUpOnAttempt: AbortController | undefined;
      let handledRetryRequestAt = quest.retryRequestedAt?.getTime();
      const startCancellationWatcher = () => {
        // Check for cancellation every 500ms
        cancelWatcherInterval = setInterval(async () => {
          // A stream going silent sends no event, so the change has to be looked for.
          if (quest.status === 'running') liveProgress?.update();
          try {
            // PERFORMANCE OPTIMIZATION: Use lightweight status check instead of full document fetch
            const latestQuestCheck = await this.db.quests.findByIdWithStatus(questId);
            if (latestQuestCheck?.status === 'stopped' && !stopSignalSent) {
              logger.info(`Cancellation watcher detected stopped quest ${questId}`);
              // The watcher only ever sees a quest somebody stopped, so an unstamped stop is attributed
              // to the user. The cause is read back by REQUESTED_STOPS in settleAbortedReservation, where
              // it decides whether a turn with no output settles or returns the whole hold.
              recordStop(latestQuestCheck.turnStop ?? turnStopNow('user_stop'));
              // If the quest is stopped, try to abort the underlying request
              if (this.abortControllers && this.abortControllers.has(questId)) {
                logger.info(`Aborting request for quest ${questId} via cancellation watcher`);
                this.abortControllers.get(questId)?.abort();
                cleanupAbortController();

                // Get full quest document for status update
                const fullQuest = await this.db.quests.findById(questId);
                if (fullQuest) {
                  await this.sendStatusUpdate(fullQuest, 'Generation cancelled by user', {
                    immediate: true,
                  });
                }
                stopSignalSent = true;

                // Clear this interval
                if (cancelWatcherInterval) {
                  clearInterval(cancelWatcherInterval);
                  cancelWatcherInterval = null;
                }
              }
              return;
            }
            const retryRequestAt = latestQuestCheck?.retryRequestedAt?.getTime();
            if (retryRequestAt !== undefined && retryRequestAt !== handledRetryRequestAt) {
              handledRetryRequestAt = retryRequestAt;
              // Checked again here: the model may have resumed since the user clicked.
              if (progress.isStreamDead()) {
                logger.info(`[Stream Idle Retry] User asked to retry the dead stream of quest ${questId}`);
                giveUpOnAttempt?.abort();
              }
            }
          } catch (error) {
            logger.warn(`Error in cancellation watcher for quest ${questId}:`, error);
          }
        }, 500);
      };

      // Start the cancellation watcher
      startCancellationWatcher();

      // The request body. Per-turn context moves from the system prompt into the front of the current
      // user message here, last: budgeting, delivery telemetry and overflow recovery above all work
      // on the system-role form, and `messages` stays that form for everything persisted from it.
      // The history breakpoint is flagged on the message itself, before relocation, so both the
      // adapter's same-role merge and the tool rounds below see the same object.
      const lookback = toolTimeline
        ? lookbackAnchor(previousMessages, cacheInfo.toolTurns?.at(-1)?.prompt, toolTimeline.changes)
        : undefined;
      const anchoredMessages = markHistoryCacheAnchor(markHistoryCacheAnchor(messages, lastHistoryMessage), lookback);
      const turnContext = relocatePerTurnContext(
        anchoredMessages,
        perTurnContextMessages,
        currentUserPromptMessages[0]
      );
      let outboundMessages = turnContext.messages;
      let deferredState: { declaredOnly: Set<string>; guidance: string } | null = null;
      if (toolTimeline && options.tools) {
        const guidance = new Map(toolPromptMessages.deferredGuidance.map(entry => [entry.tool, entry.text]));
        if (viewRegistryDeferred) guidance.set('navigate_view', getViewSummaryForLLM({ isAdmin: false }));
        options.tools = declareDeferredTools(options.tools, removedToolDeclarations, toolTimeline.loaded);
        outboundMessages = applyToolTimeline(outboundMessages, toolTimeline.changes, guidance);
        deferredState = {
          // A removed start-set tool keeps its guidance in the system prompt, so an undo hop keeps it declared too.
          declaredOnly: new Set([
            ...removedToolDeclarations.map(t => t.toolSchema.name).filter(name => !toolTimeline.loaded.has(name)),
            DEFERRED_ANCHOR_TOOL_NAME,
          ]),
          guidance: offeredToolNames
            .map(name => guidance.get(name)?.trim())
            .filter((text): text is string => Boolean(text))
            .join('\n\n'),
        };
      }
      // The adapter's own end-of-array anchor would only add a breakpoint on the volatile current turn.
      const historyAnchorMarked = anchoredMessages !== messages;

      // Check if Research Mode is enabled and handle parallel processing
      if (isResearchMode) {
        this.providerCallStarted = true;
        logger.info(
          `🔬 [Research Mode] Starting parallel processing with ${researchMode.configurations.length} configurations`
        );

        const researchModeService = new ResearchModeService(
          apiKeyTable,
          models,
          logger,
          this.user.id,
          resolveResearchRunModel
        );

        // Handle Research Mode parallel processing
        const researchResults = await researchModeService.processResearchMode(
          researchMode,
          outboundMessages,
          // Each configuration runs on its own model: the tool is bound to the primary's serving
          // model, so withhold it and let every adapter keep naming its own model.
          {
            ...options,
            tools: allTools?.filter(t => t.toolSchema.name !== CURRENT_MODEL_DETAILS_TOOL_NAME),
            identityViaTool: false,
          } as ICompletionOptions,
          async (configId: string, streamedTexts: (string | null | undefined)[], completionInfo?: unknown) => {
            // Handle streaming for each configuration
            this.sendResearchModeStreamUpdate(quest, configId, streamedTexts, completionInfo);
          },
          abortController.signal,
          await this.resolveThinkingVisibility()
        );

        // Update quest with Research Mode results. A Stop makes the cancellation watcher
        // abort the controller, so the terminal status has to reflect that rather than
        // unconditionally claiming the turn finished.
        // runModel and streamedChars stay server-side: the client only ever sees the requested model.
        quest.researchModeResults = researchResults.map(
          ({ runModel: _runModel, streamedChars: _streamedChars, ...result }) => result
        );
        setTerminalQuestStatus(quest, successStatus());

        if (shadowSettings) {
          const researchTokens = researchModeUsages(researchResults, models, inputTokens).reduce(
            (sum, usage) => sum + usage.inputTokens + usage.outputTokens,
            0
          );
          await recordShadowTokenUsage(this.user, researchTokens, { cache: this.db.caches });
        }

        // This branch returns before the normal settlement, so each configuration's usage settles
        // the hold here; one that streamed nothing (failed or cancelled up front) costs nothing.
        if (adminSettingsEnforceCredits && this.reservedPayer) {
          // The results already streamed, so a settlement failure is logged rather than failing the turn.
          await this.settleReservation(
            quest,
            researchModeUsages(researchResults, models, inputTokens),
            processStartTime,
            logger
          ).catch(settleError =>
            logger.error(`Failed to settle research mode credits for quest ${questId}; refunding its hold`, settleError)
          );
          // A no-op once settled; a settlement that failed before moving the balance refunds the hold.
          await this.releaseReservedCredits(questId, logger, 'abandoned');
        }

        if (!adminSettingsEnforceCredits) {
          const usages = researchModeUsages(researchResults, models, inputTokens);
          const spendCapLifted = usages.length > 0 && (await resolveLlmSpendCapLifted(this.user, this.db.users));
          for (const usage of usages) {
            logLlmUsageSettled({
              backend: usage.modelInfo.backend,
              model: usage.modelInfo.id,
              inputTokens: usage.inputTokens,
              outputTokens: usage.outputTokens,
              usd: getTextModelCost(usage.modelInfo, usage.inputTokens, usage.outputTokens),
              source: 'chat',
              userId: this.user.id,
              accountCreatedAt: this.user.createdAt,
              spendCapLifted,
            });
          }
        }

        // This early return skips the normal-path cleanup below, so drop the controller entry
        // and the watcher here; the outer finally only clears the interval.
        cleanupAbortController();
        if (cancelWatcherInterval) {
          clearInterval(cancelWatcherInterval);
          cancelWatcherInterval = null;
        }

        logger.info(`🔬 [Research Mode] Saving quest with results:`, {
          questId: quest.id,
          resultsCount: researchResults.length,
          results: researchResults.map(r => ({
            configId: r.configurationId,
            success: r.success,
            responseLength: r.response?.length || 0,
          })),
        });

        // This path skips the normal finalize below, so end the record here: the reply is done
        // and its Answer diagnosis would otherwise show "still running" permanently.
        finishTurn();
        await saveQuest(quest);

        // Send final status update to complete the Research Mode processing
        await this.sendStatusUpdate(quest, null, { immediate: true });

        logger.info(`🔬 [Research Mode] Completed parallel processing`);

        return;
      }

      // (P2b) Resolve the overlapped rapid reply lookup before streaming begins - by now it
      // has run concurrently with all of context assembly, so this await is effectively free.
      rapidReplyResult = await rapidReplyPromise;
      logger.info(
        `🔍 [${Date.now() - processStartTime}ms] [RAPID REPLY] resolved (overlapped): ${rapidReplyResult ? 'FOUND' : 'none'}`
      );

      timer.phase('llm_completion');
      turnTiming.markLlmRequestStarted();
      logger.info(`⏱️ [${Date.now() - processStartTime}ms] === LLM STREAMING PHASE START ===`);

      // Bounded multi-hop fallback: a provider-wide outage walks the preference chain one
      // model per hop, so the cap must cover the longest chain (the flagship Opus chain has
      // 4 Anthropic entries before its cross-provider tail) to actually cross providers.
      const MAX_FALLBACK_HOPS = 5;

      // Initialize fallback variables in proper scope
      let completionSuccess = false;
      let stoppedForPromptLimit = false;
      let lastError: Error | null = null;
      let currentModel = modelInfo;
      let currentLlm = llm;
      let fallbackAttempt = 0;
      // Models already tried this request, seeded with the primary. Passed to getLlmWithFallback
      // so no hop re-selects a model that just failed.
      const triedModelIds = new Set<string>([modelInfo.id]);
      // Backends whose provider account hit its spend limit this request: every model on them
      // fails identically, so no hop goes back to one.
      const spendLimitedBackends = new Set<string>();
      // Why the REQUESTED model failed; later hops fail for their own reasons, which would misattribute.
      let primaryFailureReason: string | undefined;
      let overloadRetryCount = 0;
      let overloadRetriesExhausted = false;
      let toolPairingRetried = false;
      let requestTimeoutRetried = false;
      let streamIdleTimeoutRetried = false;
      let streamEndedWithoutFinishRetried = false;
      let hiddenReasoningOnlyRetried = false;
      // A timed-out stream rejects before reporting usage and the next attempt resets
      // actualTokenUsage, so the usage the provider billed for it is recorded here as COGS only:
      // when the loop moves on, and when the timeout ends the turn (nothing else settles it then).
      // The set keeps an error rethrown after its hop was recorded from being booked twice.
      const recordedTimeouts = new WeakSet<Error>();
      const recordTimedOutAttempt = (error: unknown, attemptModel: typeof currentModel) => {
        if (!adminSettingsEnforceCredits || !isLlmTimeoutError(error) || !error.usage) return;
        if (recordedTimeouts.has(error)) return;
        recordedTimeouts.add(error);
        this.db.usageEvents
          ?.record({
            requestId: quest.id,
            userId: this.user.id,
            ...this.billedOwner(),
            sessionId: quest.sessionId,
            projectId: this.turnProjectId,
            feature: 'chat',
            source: 'web',
            ...timedOutAttemptUsageFields(attemptModel, error.usage),
            provider: this.ledgerModel(attemptModel).backend,
            model: this.ledgerModel(attemptModel).id,
            ...executedModelFields(this.ledgerModel(attemptModel), attemptModel),
            latencyMs: Date.now() - processStartTime,
          })
          .catch((usageEventError: unknown) => {
            logger.warn('Failed to record timed-out attempt usage event', usageEventError);
          });
      };
      // Where the last tool call landed in the visible reply, so the end of the turn can tell
      // an answer written after the tools ran from a preamble written before them. The slots
      // themselves can't say this: every iteration appends into the same indices.
      let toolCallsSeen = 0;
      let visibleCharsAtLastToolCall = 0;
      // The live array the backend mutates (recordToolResult stamps results in place), so it
      // still holds the final tool result at post_process when no callback followed it.
      let echoToolsUsed: ToolsUsedEntry[] = [];
      // Generating tools deliver through statusUpdate({ images }) or, for a background job (video, music, image),
      // statusUpdate({ generationJobs }); applyQuestStatusChanges (tools/ToolBuilder.ts) merges both with
      // dedup, so growth means a new file or a new job card.
      const countDeliverables = () => (quest.images?.length ?? 0) + questGenerationJobs(quest).length;
      const deliverableCountAtTurnStart = countDeliverables();
      // Tools set pendingAction to a fresh object (imageGeneration's model picker, MCP confirm
      // tokens via ToolBuilder onPendingAction), so a changed reference means this turn set one.
      const pendingActionAtTurnStart = quest.pendingAction;
      const countVisibleChars = (slots: readonly string[] | undefined) =>
        (slots ?? [])
          .map(slot => visibleReplyText(slot))
          .join('')
          .trim().length;

      const producedNonTextDeliverable = () =>
        countDeliverables() > deliverableCountAtTurnStart ||
        (quest.pendingAction != null && quest.pendingAction !== pendingActionAtTurnStart);

      turnDeliveredNothing = () =>
        countVisibleChars(quest.replies?.length ? quest.replies : [quest.reply ?? '']) === 0 &&
        !producedNonTextDeliverable() &&
        this.chargedToolCredits() === 0 &&
        !toolRuns.mayHaveSucceeded() &&
        Math.max(toolCallsSeen, echoToolsUsed.length) <= echoToolsUsed.filter(tool => tool.success === false).length;

      // Re-snapshotted at each fallback hop: a deliverable the failed primary produced must not
      // count as the fallback's answer.
      let deliverableCountAtFallbackHop = deliverableCountAtTurnStart;
      let pendingActionAtFallbackHop = pendingActionAtTurnStart;
      const producedDeliverableSinceFallbackHop = () =>
        countDeliverables() > deliverableCountAtFallbackHop ||
        (quest.pendingAction != null && quest.pendingAction !== pendingActionAtFallbackHop);

      // A fallback hop can be selected (fallbackInfo set) and then end with nothing to show
      // for it: the user stops it before it streams (an aborted backend resolves rather than
      // throws, so this reaches the success path with status 'stopped'), or it runs to a
      // 'done' status with only hidden output (unterminated <think>, or max_tokens cut before
      // any prose). Gate on the absence of an answer, not on status, so a turn that answered
      // nothing never reports "answered by <fallback>".
      clearStaleFallbackInfoIfNoAnswer = () => {
        if (countVisibleChars(quest.replies) === 0 && !producedDeliverableSinceFallbackHop()) {
          quest.fallbackInfo = null;
        }
      };

      // Rapid reply handoff: initialize handoff variables outside streaming callback
      let handOff = false;
      let transitionMode = 'replace';
      let rapidReplyContent = '';

      const modelInferenceStartTime = Date.now();
      try {
        // Loop covers the primary attempt plus up to MAX_FALLBACK_HOPS cross-model hops
        // (same-model overload/timeout retries below re-enter without advancing fallbackAttempt).
        while (!completionSuccess && fallbackAttempt <= MAX_FALLBACK_HOPS) {
          try {
            const isInitialAttempt = fallbackAttempt === 0;

            // Reset per attempt: the sticky field-wise merge below would otherwise
            // carry a failed attempt's counts (e.g. its cache reads) into the next
            // attempt's settlement - a billing bug now that provider usage is the
            // settlement basis, not audit data.
            actualTokenUsage.inputTokens = undefined;
            actualTokenUsage.outputTokens = undefined;
            actualTokenUsage.cacheReadInputTokens = undefined;
            actualTokenUsage.cacheCreationInputTokens = undefined;
            actualTokenUsage.turnUsage = undefined;
            actualTokenUsage.stopReason = undefined;
            toolCallsSeen = 0;
            visibleCharsAtLastToolCall = 0;

            // Same reasoning for tool-credit reservations: quest.promptMeta.functionCalls
            // is reassigned (not appended) per attempt, but toolCreditsMap is instance
            // state that persists across the loop. A discarded attempt's reservation left
            // in the queue would be shifted onto the next attempt's call by
            // settleToolCallCredits and billed as its cost. Clear it so only the surviving
            // attempt's delivered tools settle.
            this.toolCreditsMap.clear();
            this.toolCreditModels.clear();

            logger.info(
              `⏱️ [${Date.now() - processStartTime}ms] === ${
                isInitialAttempt ? 'STARTING' : `FALLBACK ATTEMPT ${fallbackAttempt}`
              } LLM COMPLETION === (${currentModel.id})`
            );

            if (!isInitialAttempt && !this.shadowSubstitution) {
              // Update quest metadata to reflect fallback attempt
              quest.promptMeta!.model!.name = currentModel.id;
              quest.promptMeta!.model!.backend = currentModel.backend;
              this.sendStatusUpdate(quest, `Trying alternative model: ${currentModel.id}...`, { statusAt: new Date() });
            }

            // NonNullable<CompletionInfo['toolsUsed']> (Array<RecordableToolUse>, not re-exported
            // on its own) rather than a hand-rolled {name,arguments,id} shape - the old narrower
            // annotation compiled fine (the extras are optional) but hid returnValue/success from
            // TypeScript entirely, defeating toolsUsedToFunctionCalls's whole reason for existing.
            let toolsUsed: NonNullable<CompletionInfo['toolsUsed']> = [];
            echoToolsUsed = toolsUsed;

            // Get idle timeout settings for Anthropic streaming hang detection
            const enableIdleTimeout = getSettingsValue('EnableStreamIdleTimeout', defaultAdminSettings) === true;
            const idleTimeoutSeconds = Number(getSettingsValue('StreamIdleTimeoutSeconds', defaultAdminSettings)) || 90;

            // Diagnostic logging to verify streaming timeout feature flag status at runtime
            // Note: enableRequestTimeout uses the same flag as enableIdleTimeout since both
            // protect against a known Anthropic SDK streaming-hang bug
            logger.info('[LLM] Streaming timeout settings:', {
              enableIdleTimeout,
              enableRequestTimeout: enableIdleTimeout, // Uses same flag
              idleTimeoutSeconds,
              model: currentModel.id,
              isAnthropicModel: currentModel.backend === ModelBackend.Anthropic,
            });

            // Determine cache strategy (enable for multi-turn conversations with 2+ messages)
            const messageCount = outboundMessages.length;
            const hasTools = !!options.tools?.length;

            // Count message types for debugging
            const messageBreakdown = {
              system: outboundMessages.filter(m => m.role === 'system').length,
              user: outboundMessages.filter(m => m.role === 'user').length,
              assistant: outboundMessages.filter(m => m.role === 'assistant').length,
            };

            const roundCacheTtl = sessionCacheTtlFor(currentModel);
            const cacheStrategy: ICacheStrategy = {
              enableCaching: messageCount >= 2, // Enable caching for multi-turn conversations
              cacheSystemPrompt: true, // Always cache system prompts
              cacheTools: hasTools, // Cache tools if present
              // A flagged history message already closes the cached prefix; asking the adapter for
              // its own end-of-array anchor would cache the current turn as well.
              cacheConversationHistory: !historyAnchorMarked && messageCount >= 2, // Cache history for multi-turn
              // One TTL for every breakpoint: a 1h marker may not follow a 5m one, and the head
              // must outlive the history it prefixes or a 1h history entry has nothing to extend.
              cacheTTL: roundCacheTtl,
              conversationId: quest.id, // Use quest ID for xAI cache affinity
              // Session-scoped, so every turn of the session shares SubQ's prompt cache.
              ...(currentModel.backend === ModelBackend.SubQ && quest.sessionId
                ? { promptCacheKey: String(quest.sessionId) }
                : {}),
            };
            quest.promptMeta!.tokenUsage = { ...quest.promptMeta!.tokenUsage, promptCacheTtl: roundCacheTtl };
            cacheTtlForSettlement = roundCacheTtl;
            if (this.reservationBasis) this.reservationBasis.cacheTtl = roundCacheTtl;

            // Log cache strategy decision with structured metadata
            this.logger.info('[PromptCache] Strategy determined', {
              component: 'ChatCompletionProcess',
              enabled: cacheStrategy.enableCaching,
              messageCount,
              messageBreakdown,
              hasTools,
              toolCount: options.tools?.length || 0,
              model: currentModel.id,
              backend: currentModel.backend,
              cacheTTL: cacheStrategy.cacheTTL,
            });

            // Preview/E2E-only test affordance: provider/model fallback is a sustained-
            // outage safety net that can't be exercised without a real 5xx/throttle, so
            // there is no way for QA to verify it on a preview otherwise. When E2E
            // endpoints are enabled (production forces E2E off - see isE2EEnabled) AND the
            // prompt contains FORCE_FALLBACK_TEST_MARKER, simulate a provider-wide Anthropic
            // outage: fail every Bedrock- and Anthropic-backed hop so the real loop multi-hops
            // off the Anthropic path entirely and degrades to a cross-provider model (OpenAI/
            // Gemini), rendering the "Fallback: <model>" badge with the provider-path switch.
            // Double-gated (E2E-only, never production) and confined to the Anthropic family, so
            // a normal request can never trigger it and the surviving cross-provider hop runs for
            // real. The error mimics a Bedrock capacity outage (ServiceUnavailableException) so it
            // takes the real overloaded-error path: same-model overload retries on the primary,
            // then forceSwitch through the fallback chain - matching how a genuine sustained
            // outage degrades. See the Guide for Testers.
            const previewTestMarkerActive = (marker: string) =>
              process.env.E2E_ENDPOINTS_ENABLED === 'true' &&
              (currentModel.backend === ModelBackend.Bedrock || currentModel.backend === ModelBackend.Anthropic) &&
              JSON.stringify(outboundMessages).includes(marker);
            if (previewTestMarkerActive(FORCE_FALLBACK_TEST_MARKER)) {
              const forced = new Error(
                `ServiceUnavailableException: simulated ${currentModel.backend} outage for fallback testing (preview only)`
              );
              forced.name = 'ServiceUnavailableException';
              throw forced;
            }
            // Same gate; the real typed timeout the backend raises, so the loop takes the slow path.
            if (previewTestMarkerActive(FORCE_STREAM_STALL_TEST_MARKER)) {
              // A typed timeout's attempt summary logs at debug, leaving the warning to whoever
              // raised it; this one is raised here, not by a backend.
              logger.warn(`Simulated ${currentModel.backend} stream stall (preview only)`, { model: currentModel.id });
              throw new LlmTimeoutError(
                'stream_idle',
                idleTimeoutSeconds * 1000,
                `stream timeout - simulated ${currentModel.backend} stall (preview only)`
              );
            }

            // Per attempt: a fallback hop restarts the stream and can change the answering model.
            const reasoningWithholder = withholdsReasoning(await this.resolveThinkingVisibility(), currentModel.id)
              ? createReasoningWithholder(reasoningChannelOf(currentModel))
              : null;
            this.withheldReasoningChars = 0;
            let lastStreamIndex = 0;
            const attemptLedgerModel = this.ledgerModel(currentModel);

            // A fallback hop gets its identity line back wherever the primary turn would have.
            const hopWithholdsIdentity =
              !!options.identityViaTool &&
              withholdIdentityTool(
                currentModel,
                (options.tools ?? []).map(t => t.toolSchema.name)
              );
            const hopTools = hopWithholdsIdentity
              ? options.tools?.filter(t => t.toolSchema.name !== CURRENT_MODEL_DETAILS_TOOL_NAME)
              : options.tools;
            // A hop that cannot take deferred tools, or would be left with none loaded, gets today's shape.
            const hopRequest =
              !deferredState ||
              (chatSupportsDeferredToolAddition(currentModel) && hopTools?.some(t => !t.toolSchema.defer_loading))
                ? { messages: outboundMessages, tools: hopTools }
                : undoDeferredTools(outboundMessages, hopTools, deferredState);

            // Every provider round of this hop, tool-loop rounds included, gets an output budget the
            // payer can afford, priced on this hop's model (a fallback can be dearer).
            const creditLimiter = this.turnCreditLimiter;
            const hopMessageCount = hopRequest.messages.length;
            const laterAttempt = fallbackAttempt > 0 || this.providerCallStarted;
            const hopLlm =
              creditLimiter || lanePromptCeiling !== undefined
                ? gateEveryRound(currentLlm, async (roundMessages, roundOptions, round) => {
                    const roundInputTokens =
                      inputTokens + (round === 0 ? 0 : estimateAddedInputTokens(roundMessages.slice(hopMessageCount)));
                    if (lanePromptCeiling !== undefined && (round > 0 || laterAttempt)) {
                      // The measured count when there is one; the char estimate runs above it for ordinary prose, so
                      // taking the larger would refuse a round whose first prompt already fit.
                      const promptTokens =
                        inputTokens > 0 && !inputTokensEstimated
                          ? roundInputTokens
                          : Math.max(
                              roundInputTokens,
                              estimateInputTokens(roundMessages) + estimateToolTokens(roundOptions.tools ?? [])
                            );
                      if (promptTokens > lanePromptCeiling) {
                        this.cheapLane?.onPromptRefused?.();
                        logger.info('[CHEAP_LANE] Provider round stopped at the prompt limit', {
                          questId,
                          model: currentModel.id,
                          round,
                          promptTokens,
                          maxPromptTokens: lanePromptCeiling,
                        });
                        if (round === 0) {
                          throw new ContextOverflowError(CHEAP_LANE_PROMPT_LIMIT_NOTICE, {
                            modelId: currentModel.id,
                            inputTokens: promptTokens,
                            maxSafeInputTokens: lanePromptCeiling,
                            contextLimit: currentModel.contextWindow ?? contextLimit,
                            reservedOutputTokens: safeMaxTokens,
                            tokenBreakdown: null,
                            messageCount: roundMessages.length,
                            mementoCount: mementoMessages.length,
                          });
                        }
                        adoptAccumulatedUsage(actualTokenUsage, roundOptions._internal, cacheTtlForSettlement);
                        stoppedForPromptLimit = true;
                        return null;
                      }
                    }
                    if (!creditLimiter) return roundOptions;
                    // Earlier hops' spend is not carried into round 0; the settlement floor bounds the charge.
                    // Their tool charges are dropped with toolCreditsMap at the hop start and never billed.
                    const budget = creditLimiter.beginRound({
                      modelInfo: attemptLedgerModel,
                      inputTokens: roundInputTokens,
                      inputUsd: conservativeRoundInputUsd(attemptLedgerModel, roundInputTokens, roundCacheTtl),
                      spentUsd: round === 0 ? 0 : accumulatedRoundsUsd(attemptLedgerModel, roundOptions._internal),
                      toolCredits: this.chargedToolCredits(),
                      maxOutputTokens: roundOptions.maxTokens ?? safeMaxTokens,
                    });
                    if (budget.affordable) return capRoundOutput(roundOptions, budget.outputTokens);
                    // The adapter reports earlier rounds' usage only on its terminal round, which a
                    // stopped loop never reaches, so settlement takes it from here.
                    adoptAccumulatedUsage(actualTokenUsage, roundOptions._internal, cacheTtlForSettlement);
                    logger.info('[CREDIT_CAP] Turn stopped: the balance cannot pay for another round', {
                      questId,
                      model: currentModel.id,
                      round,
                      requiredCredits: budget.minimumCredits,
                      limitCredits: creditLimiter.limitCredits,
                    });
                    return null;
                  })
                : currentLlm;
            const attemptReasoning = chatReasoningOptionsFor(currentModel, options.reasoningEffort, options.thinking);
            urlProvenance.recordMessages(hopRequest.messages);
            this.providerCallStarted = true;
            attemptCosts.start();
            summary.model = currentModel.id;
            summary.effort =
              attemptReasoning.reasoningEffort ?? (queryComplexity ? `auto:${queryComplexity}` : undefined);
            summary.usage = actualTokenUsage;
            progress.startAttempt();
            autoRetriesDeadStream = enableIdleTimeout && !streamIdleTimeoutRetried;
            liveProgress?.startAttempt();
            giveUpOnAttempt = new AbortController();
            await hopLlm.complete(
              currentModel.id,
              hopRequest.messages,
              {
                ...options,
                tools: hopRequest.tools,
                ...(hopWithholdsIdentity ? { identityViaTool: false } : {}),
                // A substitute may answer from its own training instead of calling the tool, so the
                // line naming the requested model is always sent.
                ...(this.shadowSubstitution ? { identityViaTool: false } : {}),
                // Per attempt: a fallback hop must name the model that actually serves it.
                modelDisplayName: attemptLedgerModel.name,
                modelIdentityId: attemptLedgerModel.id,
                // Per attempt: a fallback can swap a GPT model for a Claude one (and back). Unset, the
                // adapter falls back to the auto-classified `complexity`, then the model default.
                reasoningEffort: attemptReasoning.reasoningEffort,
                // Apply Ollama's backend-specific default after reconciling this attempt's saved preference.
                thinking: withOllamaThinkingDefault(attemptReasoning.thinking, currentModel),
                abortSignal: abortController.signal,
                cacheStrategy,
                _internal: {
                  ...options._internal,
                  turnTelemetry,
                  thinkingMeter: this.thinkingMeter ?? undefined,
                  giveUpOnStreamSignal: giveUpOnAttempt.signal,
                  enableIdleTimeout,
                  enableRequestTimeout: enableIdleTimeout,
                  idleTimeoutMs: idleTimeoutSeconds * 1000,
                  // Cap tool-call rounds via the generic `maxToolCalls` session field
                  // (strips tools after N rounds so an eager model can't keep re-emitting
                  // capped search/retrieve calls). Set by product surfaces at session
                  // create; the legacy product-flag fallback was retired in M0.5.
                  // Clamped as well as schema-bounded: a session stored or cloned before the bound existed.
                  ...(session.maxToolCalls != null
                    ? { maxToolCalls: Math.min(session.maxToolCalls, MAX_TOOL_CALLS_CEILING) }
                    : {}),
                },
              },
              async (streamedTexts, completionInfo) => {
                toolsUsed = completionInfo?.toolsUsed || [];
                // Not reset by a text-only callback, which carries no toolsUsed.
                if (completionInfo?.toolsUsed) echoToolsUsed = completionInfo.toolsUsed;
                // Include tool ID for Anthropic API tool pairing reconstruction
                quest.promptMeta!.functionCalls = toolsUsedToFunctionCalls(
                  toolsUsed,
                  ({ toolName, argumentsPreview, error }) => {
                    logger.warn('[ChatCompletionProcess] Skipping malformed tool arguments in functionCalls (#9328)', {
                      toolName,
                      argumentsPreview,
                      error,
                    });
                  }
                );
                // First chunk of ANY kind, hidden reasoning included, so this is explicitly
                // not the user-visible latency - a thinking-first turn stamps this while the
                // transcript is still empty. TTFVT is stamped further down, off the
                // accumulated reply.
                if (streamedTexts.some(text => text != null && text.trim().length > 0)) {
                  if (!quest.promptMeta!.performance!.firstChunkTime) {
                    const timeToFirstChunk = Date.now() - streamStartTime;
                    quest.promptMeta!.performance!.firstChunkTime = Date.now() - processStartTime;
                    this.sendStatusUpdate(quest, 'First model response', { statusAt: new Date(), silent: true });

                    logger.info(`⏱️ [${Date.now() - processStartTime}ms] Time to first chunk: ${timeToFirstChunk}ms`);
                    logger.info('First content chunk received', { modelId: currentModel.id });
                  }
                } else if (chunkCount === 0 && streamedTexts.some(text => text != null)) {
                  // Some models might send empty or whitespace-only first chunks
                  logger.info('Empty first chunk received', { modelId: currentModel.id });
                }

                chunkCount++;

                // PERFORMANCE OPTIMIZATION: Removed redundant database query on every chunk!
                // The cancellation watcher (running every 500ms) already handles quest status checking
                // with optimized findByIdWithStatus. This saves 750-1500ms of database overhead.

                // Check if stop signal was already sent by cancellation watcher
                if (stopSignalSent) {
                  logger.info(
                    `🛑 [${Date.now() - processStartTime}ms] Generation cancelled by user (attempt ${fallbackAttempt})`
                  );
                  return;
                }

                // A step that starts or finishes sends a frame itself: no reply text may come with it.
                if (liveToolSteps.observe(completionInfo)) throttledSend();

                // Handle rapid reply transition when main quest starts
                // Check if rapid reply content exists (regardless of active state since rapid reply finishes first)
                if (
                  rapidReplyResult &&
                  rapidReplyResult.rapidResponse.content.length > 0 &&
                  rapidReplyResult.status === 'success' &&
                  handOff === false
                ) {
                  // hand off
                  rapidReplyContent = rapidReplyResult.rapidResponse.content;
                  handOff = true;
                  logger.info(` 🔍 🔍 🔍 🔍 🔍 🔍  AFTER HANDOFF OPERATIONS 🔍 🔍 🔍 🔍 🔍 🔍 `);

                  // Get transition mode from rapid reply settings
                  const rapidReplySettings = await this.db.rapidReply?.settings.getSettings();
                  transitionMode = rapidReplySettings?.transitionMode || 'replace';

                  logger.info(
                    `[TRANSITION_DEBUG] Query complexity: ${queryComplexity}, Transition mode: ${transitionMode}, Rapid reply length: ${rapidReplyContent.length}`
                  );

                  // Handle transition based on mode
                  if (transitionMode === 'replace') {
                    // Replace mode: Clear rapid reply content and start fresh
                    logger.info(`🔄 [TRANSITION] Replace mode - clearing rapid reply content`);
                    quest.replies = [];
                    quest.reply = '';
                  } else if (transitionMode === 'append') {
                    // Append mode: initialize replies[0] with rapid reply content + space for separation
                    const rapidContentWithSpace = rapidReplyContent + ' ';
                    replies[0] = rapidContentWithSpace;
                    quest.reply = rapidContentWithSpace;
                    quest.replies = [rapidContentWithSpace];
                    logger.info(`🔄 [APPEND] replies[0] after setting: "${replies[0]}"`);
                  } else {
                    logger.info(`🔄 [DEBUG] Unknown transition mode: ${transitionMode}`);
                  }
                  // Note: 'enhance' mode would be more complex and could be implemented later
                }

                // Snapshot before this chunk lands: backends grow toolsUsed only after the
                // tool-calling stream ends, so this chunk already belongs to the next iteration.
                if (toolsUsed.length > toolCallsSeen) {
                  toolCallsSeen = toolsUsed.length;
                  visibleCharsAtLastToolCall = countVisibleChars(quest.replies);
                }

                const streamedChars = streamedTexts.reduce((sum, text) => sum + (text?.length ?? 0), 0);
                attemptCosts.recordStreamed(streamedChars);
                if (!abortController.signal.aborted && creditLimiter?.recordStreamed(streamedChars)) {
                  logger.info('[CREDIT_CAP] Stream stopped: the answer reached what the balance can pay for', {
                    questId,
                    model: currentModel.id,
                    limitCredits: creditLimiter.limitCredits,
                  });
                  abortController.abort();
                }

                streamedTexts.forEach((streamedText, index) => {
                  if (!streamedText) return;
                  progress.recordChunk(streamedText, completionInfo?.channel);
                  const text = reasoningWithholder
                    ? reasoningWithholder.visible(streamedText, completionInfo?.channel)
                    : streamedText;
                  this.withheldReasoningChars += streamedText.length - text.length;
                  if (!text) return;
                  lastStreamIndex = index;
                  appendStreamedChunk(replies, text, index, transitionMode);
                  quest.replies = Object.values(replies);
                  // Send message to the client for each received streamed message
                  smartSend();
                });
                if (streamedTexts.some(Boolean)) liveProgress?.onOutput();

                // Time To First Visible Token: stamped off the ACCUMULATED reply, not the raw
                // chunk, for two reasons. Hidden reasoning and the answer that follows it can
                // land in a single chunk (kimiBackend and xaiBackend both prepend the close
                // marker to real text), so only the accumulated slots say what the transcript
                // now shows. And
                // `replies` is already cleared on every fallback/overload/timeout retry path,
                // where a running "am I inside a thinking block" flag would need resetting at
                // each of the five - drift this derivation cannot have.
                // Deliberately left unset when nothing visible ever streams: absent reads as
                // "never rendered", where a number would read as fast.
                if (
                  shouldStampFirstVisibleToken(
                    quest.promptMeta!.performance!,
                    replies,
                    transitionMode,
                    rapidReplyContent
                  )
                ) {
                  quest.promptMeta!.performance!.firstTokenTime = Date.now() - processStartTime;
                  logger.info(
                    `⏱️ [TTFVT] First visible token at ${
                      quest.promptMeta!.performance!.firstTokenTime
                    }ms (first chunk of any kind: ${
                      quest.promptMeta!.performance!.firstChunkTime ?? 'n/a'
                    }ms, model: ${currentModel.id})`
                  );
                }
                // Field-wise assign-not-clobber (mirrors cliCompletions.ts:211-214). Some
                // adapters fire intermediate callbacks carrying only {toolsUsed} or with
                // inputTokens: 0 (see anthropicBackend.ts:1598-1604) before the terminal
                // turn reports the accumulated total. A whole-object replace would wipe
                // earlier counts if a future adapter ever emitted a tail callback without
                // usage. != null guard keeps legitimate 0 values from being lost.
                if (completionInfo?.inputTokens != null) actualTokenUsage.inputTokens = completionInfo.inputTokens;
                if (completionInfo?.outputTokens != null) actualTokenUsage.outputTokens = completionInfo.outputTokens;
                if (completionInfo?.cacheReadInputTokens != null)
                  actualTokenUsage.cacheReadInputTokens = completionInfo.cacheReadInputTokens;
                if (completionInfo?.cacheCreationInputTokens != null)
                  actualTokenUsage.cacheCreationInputTokens = completionInfo.cacheCreationInputTokens;
                if (completionInfo?.cacheWrite1hInputTokens != null)
                  actualTokenUsage.cacheWrite1hInputTokens = completionInfo.cacheWrite1hInputTokens;
                if (completionInfo?.turnUsage?.length)
                  actualTokenUsage.turnUsage = withRequestTtlWrites(completionInfo.turnUsage, cacheTtlForSettlement);
                // stopReason follows the same preserve-last-non-null contract as token
                // counts. Previously this field was overwritten by every callback (via
                // the whole-object replace), so a tail callback emitting undefined would
                // clobber a real value. Read downstream for telemetry, the usage-event
                // status, and promptMeta.finishReason, all of which benefit from sticky
                // last-known semantics.
                if (completionInfo?.stopReason != null) actualTokenUsage.stopReason = completionInfo.stopReason;
              }
            );
            const heldText = reasoningWithholder?.flush();
            if (heldText) {
              this.withheldReasoningChars -= heldText.length;
              appendStreamedChunk(replies, heldText, lastStreamIndex, transitionMode);
              quest.replies = Object.values(replies);
              smartSend();
            }
            // Completion succeeded
            completionSuccess = true;
            // Also a reply the degenerate-stream guard cut off: its thinking is deliberately left uncharged.
            if (!abortController.signal.aborted) this.thinkingMeter?.callFinished();
            markModelDone();
            liveProgress?.update();
            logger.info(
              `✅ [${Date.now() - processStartTime}ms] LLM completion succeeded with ${
                currentModel.id
              } (attempt ${fallbackAttempt})`
            );
          } catch (attemptError) {
            // Our own credit stop: keep what streamed and settle it, instead of retrying or falling back.
            if (this.turnCreditLimiter?.stoppedForCredits && isAbortError(attemptError)) {
              completionSuccess = true;
              markModelDone();
              break;
            }
            progress.endAttempt();
            lastError = attemptError as Error;
            if (attemptCosts.running) attemptCosts.fail(this.failedAttemptCost(lastError, attemptCosts.streamedChars));
            // Costed above. An abort is settled later (settleAbortedReservation) and still needs the count.
            if (!isAbortError(lastError)) this.thinkingMeter?.callFinished();
            // Same message and status, so the fallback classifiers below see the provider error unchanged.
            lastError = asUserApiKeyRejection(lastError, currentModel, apiKeyTable) ?? lastError;
            // Recoverable interruptions keep their stack at warn; unexpected failures page.
            if (lastError instanceof UserApiKeyRejectedError) {
              // The user's own saved key, not ours: an expected user-side outcome, logged once here.
              logger.warn('[User API Key] Provider rejected the user-supplied API key', lastError.logFields);
            } else if (isExpectedCompletionError(lastError) || isEmptyConversationError(lastError)) {
              // Already warned by the backend or the attempt summary below; an empty conversation is
              // settled at warn by the outer catch.
            } else if (
              isAbortError(lastError) ||
              isStreamIdleTimeoutError(lastError) ||
              lastError instanceof ResponsesStreamTruncatedError ||
              isOutputBudgetExhaustedError(lastError) ||
              isHiddenReasoningOnlyEmptyError(lastError)
            ) {
              logger.warn(lastError);
            } else if (isProviderSpendLimitError(lastError)) {
              // Operator action needed (raise the provider limit): one error line per backend per
              // request, worded so the alert says so, instead of the raw dump plus a rethrow.
              if (!spendLimitedBackends.has(currentModel.backend)) {
                logger.error(
                  `[Provider Spend Limit] ${currentModel.backend} account limit reached on ${currentModel.id}; ` +
                    `falling back off this backend: ${lastError.message}`
                );
              }
              spendLimitedBackends.add(currentModel.backend);
            } else {
              logger.error(lastError);
            }
            const isRetryableError = shouldTriggerFallback(lastError);
            // A refused call throws rather than settles, so record it here, whether or not a
            // fallback then answers. Same enforceCredits gate as the settlement row. Not charged (the
            // user got no answer); what the provider billed before the refusal, if any, is kept as COGS.
            if (adminSettingsEnforceCredits && isSafetyRefusalError(lastError)) {
              const refusalLedgerModel = this.ledgerModel(currentModel);
              const refusedUsage = refusedUsageOf(lastError);
              this.db.usageEvents
                ?.record({
                  requestId: quest.id,
                  userId: this.user.id,
                  ...this.billedOwner(),
                  sessionId: quest.sessionId,
                  projectId: this.turnProjectId,
                  feature: 'chat',
                  source: 'web',
                  ...(refusedUsage
                    ? timedOutAttemptUsageFields(currentModel, refusedUsage)
                    : {
                        inputTokens: 0,
                        outputTokens: 0,
                        cachedInputTokens: 0,
                        cacheWriteTokens: 0,
                        costUsd: 0,
                        creditsCharged: 0,
                      }),
                  provider: refusalLedgerModel.backend,
                  model: refusalLedgerModel.id,
                  ...executedModelFields(refusalLedgerModel, currentModel),
                  status: 'refusal',
                })
                .catch((usageEventError: unknown) => {
                  logger.warn('Failed to record refusal usage event', usageEventError);
                });
            }

            const logAttempt =
              isSafetyRefusalError(lastError) || isLlmTimeoutError(lastError)
                ? logger.debug.bind(logger)
                : logger.warn.bind(logger);
            // A rejected user key was logged once above; the summary would repeat the provider message.
            if (!(lastError instanceof UserApiKeyRejectedError)) {
              logAttempt(
                `\u274C [${Date.now() - processStartTime}ms] LLM completion failed with ${
                  currentModel.id
                } (attempt ${fallbackAttempt}):`,
                {
                  error: lastError.message,
                  shouldRetry: isRetryableError,
                }
              );
            }

            // Tool pairing recovery: if this is a tool_use/tool_result pairing error,
            // strip all tool blocks from history and retry with the same model
            if (isToolPairingError(lastError) && !toolPairingRetried) {
              toolPairingRetried = true;
              logger.warn(
                `🔧 [Tool Pairing Recovery] Detected tool pairing error, stripping tool blocks from history and retrying`
              );
              messages = stripAllToolBlocks(messages, logger);
              outboundMessages = stripAllToolBlocks(outboundMessages, logger);
              turnTiming.recordRetry(lastError, 0, this.ledgerModel(currentModel).id);

              resetStreamStateForRetry();

              continue; // Retry the while loop with cleaned messages
            }

            // If this is not a retryable error, re-throw immediately
            if (!isRetryableError) {
              logger.warn(`🚫 [Fallback] Non-retryable error, failing immediately`);
              throw lastError;
            }

            // A timeout our own timers raised means a slow model, not a busy provider. Checked
            // explicitly so it never takes the overload branch, even worded the old way ("may be
            // overloaded") by a backend deployed before the typed timeout errors.
            const isSlowModelTimeout = isSlowModelTimeoutError(lastError);

            // Same-model retry: for overloaded errors, retry with exponential backoff
            // before falling back to a different model (transient outages often resolve quickly)
            if (!isSlowModelTimeout && isOverloadedError(lastError) && fallbackAttempt === 0) {
              const MAX_OVERLOAD_RETRIES = 3;
              const BASE_DELAY_MS = 2000;
              overloadRetryCount++;

              if (overloadRetryCount <= MAX_OVERLOAD_RETRIES) {
                const delay = BASE_DELAY_MS * Math.pow(2, overloadRetryCount - 1);
                const jitter = Math.floor(Math.random() * delay * 0.25);
                const totalDelay = delay + jitter;

                logger.info(
                  `🔄 [Overload Retry] ${currentModel.id} overloaded, retrying in ${totalDelay}ms (attempt ${overloadRetryCount}/${MAX_OVERLOAD_RETRIES})`
                );

                liveToolSteps.reset();
                this.sendStatusUpdate(
                  quest,
                  `AI service is busy, retrying... (attempt ${overloadRetryCount}/${MAX_OVERLOAD_RETRIES})`,
                  { statusAt: new Date() }
                );

                turnTiming.recordRetry(lastError, totalDelay, this.ledgerModel(currentModel).id);
                await new Promise(resolve => setTimeout(resolve, totalDelay));

                resetStreamStateForRetry();

                continue; // Re-enter the while loop to retry with the same model
              }

              logger.warn(`🚫 [Overload Retry] All ${MAX_OVERLOAD_RETRIES} retries exhausted for ${currentModel.id}`);
              overloadRetriesExhausted = true;
            }

            // Timeout retry: for request timeouts (pre-streaming), retry once with short backoff
            // then fall back quickly. Unlike overloaded (3 retries), timeouts indicate the model
            // may not respond at all - one retry covers transient blips, then bail to fallback.
            if (isRequestTimeoutError(lastError) && !requestTimeoutRetried) {
              requestTimeoutRetried = true;
              const TIMEOUT_RETRY_DELAY_MS = 2000;
              const jitter = Math.floor(Math.random() * 500);

              logger.info(
                `🔄 [Timeout Retry] ${currentModel.id} request timeout, retrying once in ${TIMEOUT_RETRY_DELAY_MS + jitter}ms`
              );

              liveToolSteps.reset();
              this.sendStatusUpdate(quest, 'AI service is slow, retrying...', { statusAt: new Date() });

              turnTiming.recordRetry(lastError, TIMEOUT_RETRY_DELAY_MS + jitter, this.ledgerModel(currentModel).id);
              await new Promise(resolve => setTimeout(resolve, TIMEOUT_RETRY_DELAY_MS + jitter));

              resetStreamStateForRetry();

              continue;
            }

            // Stream idle timeout retry: for mid-stream stalls, retry once with short backoff.
            // Unlike request timeouts (model never started), stream idle timeouts mean the model
            // started responding but stalled. One retry, then fall back: repeating the same stall
            // on the same model wastes minutes. A keepalive timeout is no stall: the same model
            // would think just as long again, so it goes straight to the fallback.
            const isKeepaliveTimeout = isKeepaliveStreamTimeout(lastError);
            if (isKeepaliveTimeout) {
              logger.info(
                `[Stream Idle Retry] ${currentModel.id} was still generating when the keepalive ceiling cut the stream; skipping the same-model retry, which would re-bill the thinking phase`
              );
            }
            if (isStreamIdleTimeoutError(lastError) && !streamIdleTimeoutRetried && !isKeepaliveTimeout) {
              streamIdleTimeoutRetried = true;
              const STREAM_IDLE_RETRY_DELAY_MS = 3000;
              const jitter = Math.floor(Math.random() * 1000);

              logger.info(
                `🔄 [Stream Idle Retry] ${currentModel.id} stream stalled mid-response, retrying once in ${STREAM_IDLE_RETRY_DELAY_MS + jitter}ms`
              );

              liveToolSteps.reset();
              this.sendStatusUpdate(quest, 'AI service is slow, retrying...', { statusAt: new Date() });

              turnTiming.recordRetry(lastError, STREAM_IDLE_RETRY_DELAY_MS + jitter, this.ledgerModel(currentModel).id);
              recordTimedOutAttempt(lastError, currentModel);
              await new Promise(resolve => setTimeout(resolve, STREAM_IDLE_RETRY_DELAY_MS + jitter));

              resetStreamStateForRetry();

              continue;
            }

            // A stream that closed with no finish reason and no output: one same-model retry,
            // then the fallback chain.
            if (isStreamEndedWithoutFinishError(lastError) && !streamEndedWithoutFinishRetried) {
              streamEndedWithoutFinishRetried = true;
              const EMPTY_STREAM_RETRY_DELAY_MS = 2000;
              const jitter = Math.floor(Math.random() * 500);

              logger.info(
                `[Empty Stream Retry] ${currentModel.id} stream ended without a finish reason, retrying once in ${EMPTY_STREAM_RETRY_DELAY_MS + jitter}ms`
              );

              liveToolSteps.reset();
              this.sendStatusUpdate(quest, 'AI service is slow, retrying...', { statusAt: new Date() });

              turnTiming.recordRetry(lastError, EMPTY_STREAM_RETRY_DELAY_MS + jitter, currentModel.id);
              await new Promise(resolve => setTimeout(resolve, EMPTY_STREAM_RETRY_DELAY_MS + jitter));

              resetStreamStateForRetry();

              continue;
            }

            // A turn that ended normally after hidden reasoning only: usually a one-off sampling
            // outcome, so one same-model retry, then the fallback chain. The discarded attempt is not
            // settled, so the retry is not billed twice.
            if (isHiddenReasoningOnlyEmptyError(lastError) && !hiddenReasoningOnlyRetried) {
              hiddenReasoningOnlyRetried = true;
              const HIDDEN_REASONING_RETRY_DELAY_MS = 1000;
              const jitter = Math.floor(Math.random() * 500);

              logger.info(
                `[Hidden Reasoning Retry] ${currentModel.id} returned only hidden reasoning, retrying once in ${HIDDEN_REASONING_RETRY_DELAY_MS + jitter}ms`
              );

              liveToolSteps.reset();
              this.sendStatusUpdate(quest, 'The model returned no answer, retrying...', { statusAt: new Date() });

              turnTiming.recordRetry(
                lastError,
                HIDDEN_REASONING_RETRY_DELAY_MS + jitter,
                this.ledgerModel(currentModel).id
              );
              await new Promise(resolve => setTimeout(resolve, HIDDEN_REASONING_RETRY_DELAY_MS + jitter));

              resetStreamStateForRetry();

              continue;
            }

            // If we've exhausted the bounded multi-hop traversal, throw the last error
            if (fallbackAttempt >= MAX_FALLBACK_HOPS) {
              logger.warn(`🚫 [Fallback] Multi-hop budget exhausted (${MAX_FALLBACK_HOPS} hops), no more attempts`);
              throw lastError;
            }
            // The restricted tier never takes the fallback chain: every chain model is outside its
            // allowlist. A substituted turn walks the rest of the allowlist instead, as silently as
            // the substitution itself (no status, no fallbackInfo, the requested id stays shown).
            // A failing allowlisted requested model starts a substitution here.
            if (shadowSettings) {
              const next = shadowCandidates(models, shadowSettings.allowlist, { orgModelPolicy }).find(
                m => !triedModelIds.has(m.id)
              );
              const nextLlm =
                next && getLlmByModel(chatApiKeyTable, { modelInfo: next, logger, endUserId: this.user.id });
              if (!next || !nextLlm) {
                throw isOverloadedError(lastError) || isSlowModelTimeout
                  ? lastError
                  : new Error(MODEL_UNAVAILABLE_ERROR_REPLY);
              }
              logger.info('[ModelRouting] substitute failed; trying the next allowlisted model', {
                failed: currentModel.id,
                next: next.id,
              });
              // No turnTiming retry: a normal user's failed request records none, so one here would show.
              if (!this.shadowSubstitution) {
                this.shadowSubstitution = { requested: requestedModelInfo, actual: next, substituteIds: new Set() };
                maskSubstituteRetries();
              }
              this.shadowSubstitution.actual = next;
              this.shadowSubstitution.substituteIds.add(next.id);
              currentModel = next;
              currentLlm = nextLlm;
              if (this.reservationBasis) this.reservationBasis.modelInfo = currentModel;
              triedModelIds.add(next.id);
              fallbackAttempt++;
              resetStreamStateForRetry();
              deliverableCountAtFallbackHop = countDeliverables();
              pendingActionAtFallbackHop = quest.pendingAction;
              continue;
            }

            // Fallback: try to get a fallback model
            try {
              // Extract fallback model ID from request. A platform-paid turn runs the configured model, and
              // its hold is sized for it, so the client's pick never applies there.
              const fallbackModelId = adminAssistantBudget ? undefined : body.fallbackModel;

              const failedModel = currentModel; // the model that just failed this hop
              // On the final allowed hop, guarantee the traversal crosses to a different provider:
              // a provider-wide outage would otherwise burn the whole budget on same-provider
              // models and hard-fail before ever reaching the cross-provider tail.
              const isFinalHop = fallbackAttempt >= MAX_FALLBACK_HOPS - 1;
              const fallbackResult = await getLlmWithFallback(
                currentModel,
                fallbackModelId,
                models,
                chatApiKeyTable,
                logger,
                {
                  // A timeout that reaches here has spent its one same-model retry, or skipped it
                  // because the model was still generating (isSlowModelTimeout covers both).
                  // triedModelIds already excludes the failed model; forceSwitch states that intent outright.
                  forceSwitch: overloadRetriesExhausted || isSlowModelTimeout,
                  excludeModelIds: triedModelIds,
                  preferUntriedBackend: isFinalHop,
                  excludeBackends: spendLimitedBackends,
                  endUserId: this.user.id,
                  // the identity tool alone does not need a tool-capable fallback
                  requireTools: !!options.tools?.some(t => t.toolSchema.name !== CURRENT_MODEL_DETAILS_TOOL_NAME),
                  isAdmitted: laneModels
                    ? async id => laneModels.includes(id) && ((await this.modelAdmission?.admits(id)) ?? true)
                    : this.modelAdmission?.admits,
                }
              );

              if (!fallbackResult || fallbackResult.attempt === 0) {
                // No fallback available or we got the same model back
                logger.warn(`🚫 [Fallback] No suitable fallback model available`);
                throw lastError;
              }

              recordTimedOutAttempt(lastError, failedModel);

              // Update to the fallback model
              currentModel = fallbackResult.model;
              currentLlm = fallbackResult.backend;
              // The failed attempt left its tool rounds in outboundMessages in its own provider's
              // shape, which another backend may not read (OpenAI-shape tool_calls reach Anthropic as null).
              if (currentModel.backend !== failedModel.backend) {
                outboundMessages = convertOpenAIToolHistoryToCanonical(outboundMessages);
              }
              servingModel.current = currentModel;
              if (this.reservationBasis) this.reservationBasis.modelInfo = currentModel;
              primaryFailureReason ??= sanitizeTelemetryError(lastError);
              fallbackAttempt++;
              triedModelIds.add(currentModel.id);
              // The failure that caused the hop is a retry too, on another model.
              turnTiming.recordRetry(lastError, 0, failedModel.id);
              turnTiming.recordFallbackHop();

              logger.info(`🔄 [Fallback] Switching to fallback model: ${currentModel.id} (attempt ${fallbackAttempt})`);

              // Store fallback info in quest data for consistent streaming delivery. primaryModel is
              // the originally-requested model (modelInfo), not the immediately-preceding hop, so
              // the badge always contrasts the final model against what the user actually asked for.
              const fallbackInfo = {
                sessionId,
                primaryModel: modelInfo.id,
                primaryModelName: modelInfo.name,
                fallbackModel: currentModel.id,
                fallbackModelName: currentModel.name,
                // The badge cannot infer the provider path from the id alone: a
                // bare vendor slug is the direct API on a hosted deployment and
                // an Ollama pull on a self-hosted one.
                primaryModelBackend: modelInfo.backend,
                fallbackModelBackend: currentModel.backend,
                reason: primaryFailureReason,
                timestamp: Date.now(),
              };

              // Store fallback info in quest so it's included in all streamed_chat_completion messages
              quest.fallbackInfo = fallbackInfo;

              // Track fallback in telemetry
              if (telemetryBuilder) {
                try {
                  const fallbackReasonText = lastError instanceof Error ? lastError.message : 'Unknown error';
                  telemetryBuilder.setFallback(true, fallbackReasonText);
                  telemetryBuilder.setActualModel(currentModel.id);
                  logger.info(`📊 [Telemetry] Recorded fallback: ${failedModel.id} → ${currentModel.id}`);
                } catch (telemetryError) {
                  logger.warn(`📊 [Telemetry] Failed to record fallback:`, telemetryError);
                }
              }

              logger.info(
                `📤 [Fallback] Added fallback info to quest data for consistent streaming: ${fallbackInfo.primaryModel} → ${fallbackInfo.fallbackModel}`
              );

              liveToolSteps.reset();
              this.sendStatusUpdate(quest, `Trying alternative model: ${currentModel.id}...`, { statusAt: new Date() });

              // Clear previous replies for retry
              resetStreamStateForRetry();
              deliverableCountAtFallbackHop = countDeliverables();
              pendingActionAtFallbackHop = quest.pendingAction;
              // Continue the loop with the new model
              continue;
            } catch (fallbackError) {
              logger.warn(`🚫 [Fallback] Failed to get fallback model:`, fallbackError);
              throw lastError;
            }
          }
        }

        // If we reach here without success, throw the last error
        if (!completionSuccess) {
          throw lastError || new Error('LLM completion failed without specific error');
        }

        // Clean up the abort controller and intervals
        cleanupAbortController();
        if (cancelWatcherInterval) {
          clearInterval(cancelWatcherInterval);
          cancelWatcherInterval = null;
        }

        // Mark quest as done when all the replies are received
        const finalStatus = successStatus();
        setTerminalQuestStatus(quest, finalStatus);
        clearStaleFallbackInfoIfNoAnswer();
        const visibleCharsBeforeStrip = countVisibleChars(quest.replies);
        // Read before the strips and notices below: text the user watched stream counts, a notice does not.
        summary.deliveredNothing = turnDeliveredNothing();
        summary.noReplyText = visibleCharsBeforeStrip === 0;
        // A Stop that resolves ends the stream wherever it was, same as the rejecting Stop below.
        const narratedStrip = applyNarratedToolCallStrip(quest, turnOfferedToolNames, {
          truncated: finalStatus === 'stopped',
        });
        flagNarratedToolCalls(narratedStrip.toolNames);
        // The snapshot counted blocks the strip just removed. Taking their size off it keeps a short
        // answer after the last real tool call from reading as no answer; a block stripped after
        // the call is covered by endsOnCall instead. The clamp only bites when blocks stripped after
        // the call outweigh the visible text before it, which overstates the answer, never hides one.
        visibleCharsAtLastToolCall = Math.max(
          0,
          visibleCharsAtLastToolCall - (visibleCharsBeforeStrip - countVisibleChars(quest.replies))
        );
        // Before the incomplete-answer notice below appends its own slot, so the block is still trailing.
        const replyChoicesOutcome = applyReplyChoices(quest);
        // The system-prompt budget can evict the guidance after it was requested (lowest priority in
        // systemPromptSources.ts), so `offered` reads what was actually delivered.
        const replyChoicesDelivered =
          quest.promptMeta?.context?.systemPromptDetails?.some(
            detail => detail.name === 'reply_choices' && detail.wasIncluded
          ) ?? false;
        if (quest.promptMeta) {
          quest.promptMeta.replyChoices = {
            offered: replyChoicesOffered && replyChoicesDelivered,
            ...replyChoicesOutcome,
          };
        }
        if (replyChoicesOutcome.status === 'invalid') {
          logger.warn('[ReplyChoices] Choices block failed validation; no buttons shown', {
            questId,
            model: currentModel.id,
            offered: replyChoicesOffered && replyChoicesDelivered,
            reason: replyChoicesOutcome.reason,
          });
        }

        // Widen explicitly: the terminal flip happens inside setTerminalQuestStatus, so control
        // flow analysis still believes status is 'running' at this point.
        const statusAtEnd = quest.status as IChatHistoryItemDocument['status'];
        const lastToolUse = echoToolsUsed.at(-1);
        const lastToolFailed = lastToolUse?.success === false;
        const incompleteAnswerNotice = buildIncompleteAnswerNotice({
          stopped: statusAtEnd === 'stopped',
          toolCallCount: toolCallsSeen,
          visibleCharsAfterLastToolCall: countVisibleChars(quest.replies) - visibleCharsAtLastToolCall,
          stopReason: actualTokenUsage.stopReason,
          producedNonTextDeliverable: producedNonTextDeliverable(),
          // An adapter only ends a turn on 'tool_use' via shouldEndTurnAfterTools; a normal tool
          // round recurses. Known gap, accepted as narrow: OpenAI-family backends also report a
          // per-round 'tool_use', and stopReason is sticky, so a follow-up that reports no stop
          // reason after a mixed round ending in a flagged tool also skips the notice.
          endedOnAnswerTool:
            actualTokenUsage.stopReason === 'tool_use' &&
            lastToolUse !== undefined &&
            isTurnEndingTool(lastToolUse.name, allTools),
          lastToolError: lastToolFailed
            ? { name: lastToolUse.name, message: lastToolUse.returnValue ?? '' }
            : undefined,
        });
        // When the reply ended on a stripped call, say why in place of the generic notice. An answer
        // written after the call gets no notice: "try again" next to it would read as "you got nothing".
        const narratedCallLeftNoAnswer = narratedStrip.endsOnCall && statusAtEnd !== 'stopped';
        const turnNotice = stoppedForPromptLimit
          ? `_${CHEAP_LANE_PROMPT_LIMIT_NOTICE}_`
          : this.turnCreditLimiter?.stoppedForCredits
            ? outOfCreditsNotice(organization?.name)
            : narratedCallLeftNoAnswer
              ? NARRATED_TOOL_CALL_NOTICE
              : incompleteAnswerNotice;
        if (incompleteAnswerNotice && !narratedCallLeftNoAnswer && !stoppedForPromptLimit) {
          logger.warn('[IncompleteAnswer] Turn ended without an answer', {
            questId,
            model: currentModel.id,
            stopReason: actualTokenUsage.stopReason,
            toolCallCount: toolCallsSeen,
            lastToolName: lastToolUse?.name,
            lastToolFailed,
          });
        }
        // Same shape as setErrorReply in the catch below: the notice is its own slot and
        // quest.reply carries the visible text. Visible only, because the client's
        // extractThinking reads reply AND replies, so raw slots here would show the
        // reasoning twice. The leading break keeps it off the preamble's line, since
        // extractReplies joins slots with ''.
        if (turnNotice) {
          quest.replies = [...(quest.replies ?? []), `\n\n${turnNotice}`];
          quest.reply = quest.replies.map(slot => visibleReplyText(slot)).join('');
        }

        const modelInferenceTime = Date.now() - modelInferenceStartTime;
        quest.promptMeta!.performance!.modelInferenceTime = modelInferenceTime;

        // Log TTFVT measurement result
        if (quest.promptMeta!.performance!.firstTokenTime) {
          logger.info(
            `✅ [TTFVT] Successfully measured: ${quest.promptMeta!.performance!.firstTokenTime}ms for ${
              currentModel.id
            } ${fallbackAttempt > 0 ? `(fallback attempt ${fallbackAttempt})` : ''}`
          );

          // Update rapid reply result with actual TTFVT savings now that main quest is complete
          if (this.db.rapidReply?.results?.updateResult) {
            try {
              const mainQuestTtfvt = quest.promptMeta!.performance!.firstTokenTime;

              if (rapidReplyResult && rapidReplyResult.rapidResponse.ttfvt) {
                const actualTtfvtSavings = mainQuestTtfvt - rapidReplyResult.rapidResponse.ttfvt;

                // Get the current metrics and add ttfvtSavings
                const currentMetrics = rapidReplyResult.metrics || {};
                const updatedMetrics = {
                  ...currentMetrics,
                  ttfvtSavings: actualTtfvtSavings,
                };

                const updateData = {
                  $set: {
                    metrics: updatedMetrics,
                    questId: questId,
                  },
                };
                this.db.rapidReply.results.updateResult(rapidReplyResult.id, updateData);
              } else {
                logger.debug(`ℹ️ [TTFVT] No rapid reply result found for quest ${questId} or no rapid TTFVT recorded`);
              }
            } catch (error) {
              logger.error(`❌ [TTFVT] Failed to update rapid reply result:`, error);
            }
          }
        } else if (chunkCount > 0) {
          // The frozen-turn signature: chunks arrived (hidden reasoning; tool-call argument
          // deltas are consumed without being forwarded, so they never show up here at all)
          // while the user saw nothing. Deliberately left unstamped, which makes this log the
          // only place such a turn surfaces - keep it a warning.
          logger.warn(
            `⚠️ [TTFVT] Never rendered for ${currentModel.id}: ${chunkCount} chunks streamed but no visible text (first chunk of any kind: ${
              quest.promptMeta!.performance!.firstChunkTime ?? 'n/a'
            }ms)`
          );
        } else {
          logger.warn(
            `⚠️ [TTFVT] No streaming chunks received for ${currentModel.id} - possible non-streaming response`
          );
        }

        logger.info(
          `⏱️ [${Date.now() - processStartTime}ms] === LLM COMPLETION FINISHED in ${modelInferenceTime}ms ===`
        );

        timer.phase('post_process');

        // Process artifacts if enabled. Same effective gate as the guidance prompt above:
        // convertCodeBlocksToArtifacts REWRITES the reply, so a caller that passed
        // enableArtifacts:false previously got <artifact> markup spliced into a response it had
        // explicitly asked to keep artifact-free.
        if (artifactsEnabled) {
          // The barrel is the only export path for these two; there is no artifactParser subpath
          // that carries them, so this import stays as-is.
          const { parseArtifacts, convertCodeBlocksToArtifacts, createToolEchoMatcher } =
            await import('@bike4mind/utils');
          // The detector DOES have its own subpath, so use it here too - same reasoning as the
          // client: nothing should pull the whole of @bike4mind/utils for a dependency-free scan.
          //
          // Resolved defensively rather than destructured directly: this is the one part of the elision
          // path that runs OUTSIDE the crash guards below, and an unresolvable subpath here would land
          // in the catch that overwrites `quest.reply` with an error - turning every completed artifact
          // reply into an error quest over an advisory feature. The subpath is wired (package.json
          // exports + tsdown entry) so this is not currently reachable; the guard is for build drift.
          type ElisionDetector = typeof import('@bike4mind/utils/artifactElision').detectElidedContent;
          let detectElision: ElisionDetector | null = null;
          try {
            detectElision = (await import('@bike4mind/utils/artifactElision')).detectElidedContent;
          } catch (importError) {
            logger.warn('[Elision] Detector subpath failed to load; skipping elision detection', importError);
          }
          const artifactProcessingStartTime = Date.now();

          // Elision hits accumulate across every reply/artifact, then get stamped on promptMeta
          // once below. Pre-formatted at push time so no type from the detector needs importing
          // into this module's static graph (@bike4mind/utils is loaded dynamically here).
          //
          // KNOWN SCOPE MISMATCH, accepted rather than fixed: the verdict is QUEST-level while the
          // client renders ONE reply, so on a multi-reply quest a verdict earned by a sibling reply
          // banners the rendered one. Narrowing it needs per-reply metadata, which `promptMeta` has no
          // shape for, and the failure is a slightly over-eager advisory banner on a rare shape - not
          // worth a storage change on this path. If per-reply metadata ever lands, scope this with it.
          const elisionHits: Array<{ confidence: 'high' | 'low'; signals: string[] }> = [];

          const echoSources = buildToolEchoSources(echoToolsUsed);
          const convertOptions = echoSources.length > 0 ? { isToolEcho: createToolEchoMatcher(echoSources) } : {};

          quest.replies = quest.replies?.map(reply => {
            const processedReply = convertCodeBlocksToArtifacts(reply, convertOptions);
            const { artifacts } = parseArtifacts(processedReply);

            // Guarded because this runs inside the try whose catch RE-THROWS, and the outer handler
            // overwrites quest.reply with the error message - so an unhandled throw here would
            // destroy an already-completed reply to report an ADVISORY signal. Matches the
            // protective try/catch around post-streaming processing further down. A crash degrades
            // to "nothing detected"; the reply and its artifacts always stand.
            try {
              // Scan only what main's server pass promoted: the merged pass also promotes tsx/jsx and
              // python fences, and a routine edit snippet ("// ... existing code") would stamp a verdict.
              const elisionArtifacts =
                detectElision && artifacts.some(a => a.type === 'react' || a.type === 'python')
                  ? parseArtifacts(
                      convertCodeBlocksToArtifacts(reply, { ...convertOptions, skipClientOnlyPromotions: true })
                    ).artifacts
                  : artifacts;
              for (const artifact of detectElision ? elisionArtifacts : []) {
                const elision = detectElision!(artifact.content, artifact.type);
                if (!elision.elided) continue;
                elisionHits.push({
                  confidence: elision.confidence,
                  signals: elision.signals.map(signal => {
                    // Capped: the title and the matched comment text are both model-authored and
                    // unbounded, and these strings are persisted on the quest.
                    const title = truncateElisionText(artifact.title, ELISION_TITLE_MAX);
                    // Exhaustive on purpose. With a `default:` branch, a fifth ElisionSignal kind was
                    // silently described as "calls X(), never defined" - wrong, and invisible. The
                    // assertNever below makes adding a kind a compile error here instead.
                    switch (signal.kind) {
                      case 'placeholder_comment':
                        return `"${title}" line ${signal.line}: placeholder comment - ${truncateElisionText(
                          signal.match,
                          ELISION_MATCH_MAX
                        )}`;
                      case 'undefined_reference':
                        return `"${title}": calls ${truncateElisionText(
                          signal.name,
                          ELISION_NAME_MAX
                        )}(), never defined`;
                      case 'undefined_handler':
                        return `"${title}": ${signal.attribute} calls ${truncateElisionText(
                          signal.name,
                          ELISION_NAME_MAX
                        )}(), never defined`;
                      case 'empty_function_body':
                        return `"${title}": ${truncateElisionText(
                          signal.name,
                          ELISION_NAME_MAX
                        )}() has no body, only a comment`;
                      default:
                        return assertNeverElisionSignal(signal);
                    }
                  }),
                });
              }
            } catch (elisionError) {
              logger.warn('[Elision] Detector threw; leaving this reply unflagged', elisionError);
            }

            if (artifacts.length > 0) {
              logger.info(`Found ${artifacts.length} artifacts in response`);
              if (quest.promptMeta) {
                // Preserve tool-extracted artifacts (source: 'tool_result') - they contain
                // deterministic output and rich metadata. Only add LLM text artifacts for
                // types that weren't already extracted from tool results.
                // Build a set of internal artifact types (e.g. 'chess', 'react') that were
                // already extracted from tool results. parseArtifacts() returns internal types
                // (like 'chess'), not MIME types (like 'application/vnd.ant.chess'), so we must
                // compare using the same representation.
                const toolInternalTypes = new Set(
                  (quest.promptMeta.artifacts || [])
                    .filter(a => a.metadata && (a.metadata as Record<string, unknown>).source === 'tool_result')
                    .map(a => {
                      // Map MIME type back to internal type via the shared single-source mapper
                      // (this previously inlined the switch, which let lattice's
                      // b4m-namespaced MIME dodge the dedup set). Fall back to raw MIME.
                      const mime = (a.metadata as Record<string, unknown>).artifactType as string;
                      return mapMimeTypeToArtifactType(mime) ?? mime;
                    })
                );

                const textArtifacts = artifacts
                  .filter(artifact => {
                    // Skip LLM text artifacts whose internal type was already captured from the tool
                    if (toolInternalTypes.has(artifact.type)) {
                      logger.debug(
                        `Skipping LLM text artifact (type=${artifact.type}) — already extracted from tool result`
                      );
                      return false;
                    }
                    return true;
                  })
                  .map(artifact => ({
                    type: artifact.type,
                    content: artifact.content,
                    metadata: {},
                    timestamp: new Date(),
                  }));

                // Merge: keep tool artifacts, add non-duplicate text artifacts
                quest.promptMeta.artifacts = [...(quest.promptMeta.artifacts || []), ...textArtifacts];
              }
            }

            return processedReply;
          });

          // Suspected elision: the model abbreviated instead of hitting the ceiling, so
          // finishReason is clean and the truncation path below never fires. Advisory only -
          // the reply and its artifacts are left exactly as generated; the client renders a
          // "may be incomplete" notice. Unlike truncation this works on every backend,
          // including those that never report a stop reason at all.
          // Guarded for the same reason as the detection loop: stamping an advisory field must never
          // be able to cost the completed reply. The rollup itself lives in elisionStamp.ts so it is
          // unit-testable without a harness for this module.
          try {
            const stamp = quest.promptMeta
              ? buildElisionStamp(elisionHits, {
                  stoppedEarly: isEarlyStop(actualTokenUsage?.stopReason),
                  priorWarnings: quest.promptMeta.warnings ?? [],
                })
              : null;
            if (stamp && quest.promptMeta) {
              quest.promptMeta.suspectedElision = stamp.suspectedElision;
              quest.promptMeta.warnings = stamp.warnings;
              // DATA CLASSIFICATION: no model-authored artifact text in this line, deliberately. It
              // once carried `details[0]` (~280 chars: a capped title plus the matched comment) on the
              // grounds that the phrase is what makes the entry actionable - but the phrase is already
              // persisted on the quest, so quoting it here bought one saved lookup in exchange for
              // putting user content in a tier with its own retention and access rules. Every other
              // log line in this file emits ids and lengths; this one now matches. Triage reads
              // `promptMeta.suspectedElision.details` on the quest, which has the FULL array rather
              // than just the first entry. Do not reintroduce reply content here.
              logger.warn(
                `[Elision] Suspected abbreviated artifact (quest=${quest.id}, model=${currentModel.id}, confidence=${stamp.suspectedElision.confidence}, signals=${stamp.suspectedElision.signalCount}); phrases on promptMeta.suspectedElision.details`
              );
            } else if (quest.promptMeta?.suspectedElision) {
              // Zero hits this pass, so any verdict present came from an earlier one - clear it rather
              // than let it stand. `buildElisionStamp` returns null on zero hits and therefore cannot
              // express "no longer elided" on its own. Unreachable as a bug today because the retry
              // path replaces `promptMeta` wholesale, but an in-place re-completion would otherwise
              // inherit a banner for content that no longer has any stub markers.
              quest.promptMeta.suspectedElision = undefined;
              quest.promptMeta.warnings = (quest.promptMeta.warnings ?? []).filter(w => w !== ELISION_WARNING);
            }
          } catch (elisionError) {
            logger.warn('[Elision] Failed to stamp the elision verdict; reply left intact', elisionError);
          }

          // Capture actual artifact processing duration
          actualArtifactProcessingDuration = Date.now() - artifactProcessingStartTime;

          // Update execution tracking with artifact processing
          quest.promptMeta!.executionTracking = {
            ...quest.promptMeta!.executionTracking,
            steps: [
              ...(quest.promptMeta!.executionTracking?.steps || []),
              {
                name: 'artifact_processing',
                status: 'completed',
                startTime: new Date(artifactProcessingStartTime),
                endTime: new Date(),
              },
            ],
            completedSteps: [...(quest.promptMeta!.executionTracking?.completedSteps || []), 'artifact_processing'],
          };

          // Update feature execution times
          quest.promptMeta!.performance!.featureExecutionTimes = {
            ...quest.promptMeta!.performance!.featureExecutionTimes,
            artifactProcessing: Date.now() - artifactProcessingStartTime,
          };
        }

        // Update the streaming performance metrics
        const totalStreamTime = Date.now() - streamStartTime;
        const totalChars = Object.values(replies).reduce((sum, reply) => sum + reply.length, 0);
        const charsPerSecond = totalStreamTime > 0 ? totalChars / (totalStreamTime / 1000) : 0;

        quest.promptMeta!.performance!.streamingPerformance = {
          chunkCount,
          totalStreamTime,
          totalChars,
          charsPerSecond: Math.round(charsPerSecond),
        };
      } catch (error) {
        logger.debug(`Error during fallback-enabled model invocation (final model: ${currentModel.id}):`, error);
        recordTimedOutAttempt(error, currentModel);
        // Only a turn that ends refused counts: a refusal a fallback model answered may be a
        // classifier false positive, and the hit drives throttling/suspension.
        if (error instanceof Error && isSafetyRefusalError(error)) {
          await this.recordModerationHit('provider', [], quest.id, logger);
        }
        throw error; // Re-throw the error to be handled by the outer try-catch
      }

      // Post-streaming processing: token counting, credits, performance metrics, features.
      // Wrapped in protective try/catch so failures here never overwrite quest.reply or leave quest stuck.
      try {
        // Calculate output tokens, in the units of the model that actually answered
        const answeringMultiplier = tokenEstimateMultiplier(currentModel.id);
        const outputTokenCalculationStartTime = Date.now();
        const streamedOutputTokens = await withTokenEstimateMultiplier(this.tokenizer, answeringMultiplier).countTokens(
          Object.values(replies),
          currentModel.id
        );
        logger.info(
          `⏱️ [${Date.now() - processStartTime}ms] Output token calculation completed (${streamedOutputTokens} tokens) in ${
            Date.now() - outputTokenCalculationStartTime
          }ms`
        );

        if (this.verbose) {
          logger.log('\n📈 Token Usage:');
          logger.log(`• Input Tokens: ${actualTokenUsage?.inputTokens?.toLocaleString() ?? 'N/A'}`);
          logger.log(`• Output Tokens: ${actualTokenUsage?.outputTokens?.toLocaleString() ?? 'N/A'}`);
          logger.log(
            `• Total Tokens: ${(
              (actualTokenUsage?.inputTokens ?? 0) + (actualTokenUsage?.outputTokens ?? 0)
            ).toLocaleString()}`
          );
        }

        // Settlement basis: provider-reported usage when present, the true COGS
        // basis matching the cliCompletions path - all four components (input,
        // output, cache read, cache creation) at their per-model rates. Both
        // counts must be strictly positive: adapters coerce missing usage to 0
        // (DeepSeek and Llama-Bedrock streaming never populate it), so a zero
        // basis means "provider reported nothing", not "the call was free".
        // Deliberately including the output axis: a report with real input but
        // zero output falls back to the local estimate rather than billing the
        // zeroed axis as free.
        // Anything less than full positive usage falls back to the local
        // estimate, which also remains the pre-reservation basis. The fallback
        // bills capped cache reads at the model's own cache-read rate (the same
        // one the provider basis uses) and never bills cache creation. The bases
        // never blend.
        //
        // Disjoint-fields assumption: whatever an adapter forwards as
        // cacheReadInputTokens must NOT also be counted in inputTokens. Anthropic-family
        // adapters (the direct Anthropic adapter and Claude-on-Bedrock,
        // bedrockBackend/base.ts) get this for free - their input_tokens already exclude
        // cached tokens. Providers that report prompt tokens INCLUSIVE of cache
        // (OpenAI, Moonshot) subtract in the adapter before forwarding, via each
        // backend's splitCachedInput. An adapter that forwards without subtracting
        // double-bills the cached portion here; one that forwards nothing bills every
        // cache hit at the full input rate.
        //
        // Long-context tiers: providers pick the tier per request on that request's
        // whole prompt (cache included), so the provider basis prices turnUsage turn by
        // turn when the adapter reports it. Aggregates alone are cache-exclusive and
        // summed across tool round-trips, which picks the wrong tier in both directions.
        // Summed across all three input components, not just the uncached tail: on a
        // fully-cached prompt the provider legitimately reports 0 uncached input, and
        // reading that as "nothing reported" would drop the row onto the local estimate
        // and discard the very discount that zeroed it.
        const providerInputTokens =
          (actualTokenUsage?.inputTokens ?? 0) +
          (actualTokenUsage?.cacheReadInputTokens ?? 0) +
          (actualTokenUsage?.cacheCreationInputTokens ?? 0);
        const hasProviderUsage = providerInputTokens > 0 && (actualTokenUsage?.outputTokens ?? 0) > 0;
        const settledBasis = hasProviderUsage ? ('provider' as const) : ('local' as const);
        // Thinking of a call that was cut off before its usage arrived; 0 for a turn that finished.
        // Withheld reasoning is not in the replies counted above, so it is not taken off the estimate.
        const estimatedThinkingTokens =
          this.thinkingMeter?.unreportedTokens(hasProviderUsage ? 0 : this.withheldReasoningChars) ?? 0;
        const outputTokens = streamedOutputTokens + estimatedThinkingTokens;
        // inputTokens was counted in the requested model's units (estimateTokenizer). When a fallback that
        // tokenizes differently answered, restate it in that model's units before it prices or drift-checks.
        const requestedMultiplier = tokenEstimateMultiplier(modelInfo.id);
        const localInputTokens =
          requestedMultiplier === answeringMultiplier
            ? inputTokens
            : Math.ceil((inputTokens * answeringMultiplier) / requestedMultiplier);
        const settledInputTokens = hasProviderUsage ? (actualTokenUsage.inputTokens ?? 0) : localInputTokens;
        const settledOutputTokens = hasProviderUsage
          ? actualTokenUsage.outputTokens! + estimatedThinkingTokens
          : outputTokens;
        const cacheReadInputTokens = hasProviderUsage
          ? (actualTokenUsage.cacheReadInputTokens ?? 0)
          : Math.min(actualTokenUsage?.cacheReadInputTokens ?? 0, localInputTokens);
        // Provider-basis only: the local fallback deliberately never bills cache creation,
        // so recording a value there would imply a charge that was not made.
        const cacheCreationInputTokens = hasProviderUsage ? (actualTokenUsage.cacheCreationInputTokens ?? 0) : 0;
        const cacheWrite1hInputTokens = !hasProviderUsage
          ? 0
          : actualTokenUsage.turnUsage?.length
            ? sumOneHourCacheWrites(actualTokenUsage.turnUsage)
            : oneHourWritesOf(
                cacheCreationInputTokens,
                actualTokenUsage.cacheWrite1hInputTokens,
                cacheTtlForSettlement
              );
        // Aggregate usage carries no turn timestamps, so it prices at both ends of the inference.
        const inferenceSpan = [new Date(modelInferenceStartTime), new Date()];
        const lastTurn = actualTokenUsage?.turnUsage?.at(-1);
        const lastReportedPrompt =
          (lastTurn?.inputTokens ?? 0) +
          (lastTurn?.cacheReadInputTokens ?? 0) +
          (lastTurn?.cacheCreationInputTokens ?? 0);
        const turnCostOn = (pricedModel: ModelInfo): number =>
          hasProviderUsage
            ? actualTokenUsage.turnUsage?.length
              ? getTurnsCost(pricedModel, actualTokenUsage.turnUsage) +
                // The turns that reported usage do not include the call that was cut off.
                getTextModelCost(pricedModel, 0, estimatedThinkingTokens, 0, 0, lastReportedPrompt, 0, inferenceSpan)
              : getTextModelCost(
                  pricedModel,
                  settledInputTokens,
                  settledOutputTokens,
                  cacheReadInputTokens,
                  cacheCreationInputTokens,
                  settledInputTokens + cacheReadInputTokens + cacheCreationInputTokens,
                  cacheWrite1hInputTokens,
                  inferenceSpan
                )
            : getTextModelCost(
                pricedModel,
                localInputTokens - cacheReadInputTokens,
                outputTokens,
                cacheReadInputTokens,
                0,
                // The local estimate is one whole prompt; the cache discount above must not lower its tier.
                localInputTokens,
                0,
                inferenceSpan
              );
        const estimatedCost = turnCostOn(currentModel);
        const chargedCost = turnCostOn(this.ledgerModel(currentModel));
        // Single stochastic settlement draw, shared by the quest meta, the
        // usage event, and the ledger deduction below so they can never
        // disagree about what was charged.
        const waivedShare =
          summary.deliveredNothing && adminSettingsEnforceCredits
            ? await this.waiveTurn(logger, 'empty', {
                questId: quest.id,
                model: currentModel.id,
                costUsd: estimatedCost,
                stopCause: summary.stop?.cause,
              })
            : 0;
        const textCreditsUsed = usdToCreditsStochastic(chargedCost * (1 - waivedShare));
        unrecordedShadowUsage = undefined;
        await recordShadowTokenUsage(
          this.user,
          settledInputTokens + cacheReadInputTokens + cacheCreationInputTokens + settledOutputTokens,
          { cache: this.db.caches }
        );
        quest.promptMeta!.tokenUsage = {
          ...quest.promptMeta!.tokenUsage,
          // Local-estimate counts stay in outputTokens/totalTokens (comparable
          // across all rows; estimatedThinkingTokens is the part no text backs); provider
          // counts stay in actual*; settledBasis says
          // which of the two priced this row.
          outputTokens,
          totalTokens: inputTokens + outputTokens,
          estimatedThinkingTokens: estimatedThinkingTokens > 0 ? estimatedThinkingTokens : undefined,
          actualInputTokens: actualTokenUsage?.inputTokens,
          actualOutputTokens: actualTokenUsage?.outputTokens,
          cacheReadInputTokens: cacheReadInputTokens > 0 ? cacheReadInputTokens : undefined,
          cacheCreationInputTokens: cacheCreationInputTokens > 0 ? cacheCreationInputTokens : undefined,
          cacheWrite1hInputTokens: cacheWrite1hInputTokens > 0 ? cacheWrite1hInputTokens : undefined,
          settledBasis,
          estimatedCost,
          creditsUsed: textCreditsUsed,
        };
        logLlmUsageSettled({
          backend: currentModel.backend,
          model: currentModel.id,
          inputTokens: settledInputTokens,
          outputTokens: settledOutputTokens,
          cacheReadTokens: cacheReadInputTokens,
          cacheWriteTokens: cacheCreationInputTokens,
          usd: estimatedCost,
          source: 'chat',
          userId: this.user.id,
          accountCreatedAt: this.user.createdAt,
          spendCapLifted: await resolveLlmSpendCapLifted(this.user, this.db.users),
        });

        // Drift detection: log when our tokenizer diverges substantially from what
        // the provider reports. With provider-basis settlement this no longer
        // guards billing; it monitors the quality of the local estimate that still
        // drives pre-reservation (and fallback settlement). Causes worth
        // investigating: a new content-block shape we don't measure, or a provider
        // accounting change, or a Claude release whose tokenizer tokenEstimateMultiplier
        // does not cover. For calibrated Claude models the estimate is a deliberate lower
        // bound, so expect ratios a little under 1, and lower on code-heavy turns (Claude
        // spends ~2x cl100k on code against a 1.5x factor). Tool-carrying turns add
        // wire-shape approximation (our {name,description,input_schema} proxy vs each
        // backend's formatTools) and any preamble the provider injects for tools.
        // Threshold is symmetric +/-30%.
        // Compare against the provider's FULL input accounting, not just the uncached tail.
        // Provider `input_tokens` reports only the tokens NOT served from / written to cache;
        // on a prompt-cache hit or write the rest lands in cache_read/cache_creation. Summing
        // all three keeps the ratio ~1 during routine cache activity, so [BILLING_DRIFT] stays
        // a signal for real tokenizer divergence instead of tripping on every warm cache read
        // (which would otherwise blow past the threshold, e.g. 3041 / 2).
        const apiInputForDrift =
          actualTokenUsage?.inputTokens != null
            ? actualTokenUsage.inputTokens +
              (actualTokenUsage.cacheReadInputTokens ?? 0) +
              (actualTokenUsage.cacheCreationInputTokens ?? 0)
            : undefined;
        if (apiInputForDrift != null && apiInputForDrift > 0) {
          const ratio = localInputTokens / apiInputForDrift;
          if (ratio < 0.7 || ratio > 1.3) {
            logger.warn('[BILLING_DRIFT] Local vs provider input-token count diverges', {
              questId: quest.id,
              userId: this.user.id,
              sessionId: quest.sessionId,
              model: currentModel.id,
              backend: currentModel.backend,
              localInputTokens,
              providerInputTokens: apiInputForDrift,
              ratio: Number(ratio.toFixed(2)),
              tokensBySource: quest.promptMeta?.context?.tokensBySource,
            });
          }
        }
        // Assign each tool call its own reserved credits from the per-name queue so a
        // tool called more than once in a turn settles as the sum of every call, not
        // the count times the last call's cost (see settleToolCallCredits).
        quest.promptMeta!.functionCalls = settleToolCallCredits(
          this.withReservedToolCalls(quest.promptMeta!.functionCalls || []),
          this.toolCreditsMap
        );

        // Update execution tracking
        quest.promptMeta!.executionTracking = {
          ...quest.promptMeta!.executionTracking,
          steps: [
            {
              name: 'initialization',
              status: 'completed',
              startTime: new Date(processStartTime),
              endTime: new Date(),
            },
            {
              name: 'model_inference',
              status: 'completed',
              startTime: new Date(), // Fallback to now
              endTime: new Date(),
            },
            {
              name: 'artifact_processing',
              status: 'completed',
              startTime: new Date(), // Fallback to now
              endTime: new Date(),
            },
          ],
          completedSteps: ['initialization', 'model_inference', 'artifact_processing'],
        };

        // Calculate actual individual durations for each phase
        const abilityDuration = essentialDataStartTime - abilityStartTime;
        const essentialDataDuration = modelSetupStartTime - essentialDataStartTime;
        const modelSetupDuration = historyStartTime - modelSetupStartTime;
        const historyDuration = completionSetupStartTime - historyStartTime;
        const artifactDuration = actualArtifactProcessingDuration; // Actual measured duration
        const onCompleteDuration = actualOnCompleteDuration; // Actual measured duration

        // Update feature execution times (using Map to match Mongoose schema)
        quest.promptMeta!.performance!.featureExecutionTimes = new Map([
          ['abilitySetup', Math.max(0, abilityDuration)], // Individual duration
          ['essentialDataFetch', Math.max(0, essentialDataDuration)], // Individual duration
          ['modelSetup', Math.max(0, modelSetupDuration)], // Individual duration
          ['historyLoading', Math.max(0, historyDuration)], // Individual duration
          ['artifactProcessing', Math.max(0, artifactDuration)], // Individual duration
          ['onCompleteFeatures', onCompleteDuration], // Approximate duration
        ]);

        // Database operations - use actual measurements where available
        quest.promptMeta!.performance!.databaseOperationTimes = new Map([
          ['initialQuestSave', 45], // Initial quest creation (estimated)
          ['finalQuestSave', actualFinalSaveDuration], // Actual measured duration
          ['organizationUpdate', 35], // Organization updates (estimated)
        ]);

        logger.info(
          `🔍 [DEBUG] Individual feature durations: ability=${abilityDuration}ms, data=${essentialDataDuration}ms, model=${modelSetupDuration}ms, history=${historyDuration}ms, artifact=${artifactDuration}ms, onComplete=${onCompleteDuration}ms`
        );

        // How generation ended. Computed here rather than at the promptMeta stamping
        // below because the settlement/usage-event write is the first consumer: a turn we
        // aborted ourselves still costs the provider tokens, so the billing row has to say
        // so a future refund sweep could find it.
        const providerStopReason = actualTokenUsage?.stopReason;
        const wasTruncated = providerStopReason === TRUNCATED_FINISH_REASON;
        const wasDegenerate = providerStopReason === DEGENERATE_FINISH_REASON;

        // Provider refusals that settle (HTTP 200) rather than throw; the catch above only sees throws.
        // Not awaited so recording does not delay credit settlement.
        if (isProviderRefusalStopReason(providerStopReason)) {
          void this.recordModerationHit('provider', [], quest.id, logger);
        }
        const earlyStopStamp = buildEarlyStopStamp(providerStopReason);

        // P6: Credits reconciliation - settle the pre-reserved credits against actual usage.
        // The balance was already adjusted atomically at pre-reservation time; this step
        // handles the delta and records audit-trail transactions.
        //
        // NOTE: the usage-event write below (including the degenerate/truncated status)
        // only fires when credit enforcement is on. A tenant with enforcement off gets no
        // row for a degenerate turn at all, so the Degenerate Rate KPI under-reports there
        // and there is nothing for a future refund sweep to find on that tenant.
        if (adminSettingsEnforceCredits) {
          if (!this.db.creditTransactions) {
            throw new BadRequestError('Enforce credits is enabled but credit transactions are not available');
          }
          // Adapter telemetry can omit delivered calls or be replaced by a text-only callback.
          const toolCreditsUsed = this.chargedToolCredits();
          const totalCreditsUsed = textCreditsUsed + toolCreditsUsed;
          // What the payer was debited, which the reply footer shows: nothing on a platform-paid turn.
          quest.creditsUsed = payer.kind === 'platform' ? 0 : totalCreditsUsed;
          if (summary.deliveredNothing) appendChargedEmptyTurnNotice(quest);

          // Clamp computed BEFORE the usage event so the event can carry the
          // written-off portion; summing creditsCharged alone would over-count
          // collected revenue whenever the clamp fires.
          // Claim the reservation before any await: releaseReservedCredits (a caller abandoning a
          // stuck turn) must not refund what this settlement already accounts for.
          const reservedAtSettlement = this.reservedCredits;
          this.reservedCredits = 0;
          this.reservationBasis = null;
          const billedOwner = this.billedOwner();
          const {
            delta: settlementDelta,
            writtenOffCredits,
            flooredCredits,
          } = this.reservedPayer
            ? this.holderSettlement(
                this.reservedPayer.ownerType,
                reservedAtSettlement,
                textCreditsUsed,
                toolCreditsUsed,
                this.reservedCreditHolder?.currentCredits ?? 0
              )
            : { delta: reservedAtSettlement - totalCreditsUsed, writtenOffCredits: 0, flooredCredits: 0 };
          if (writtenOffCredits > 0) {
            const floorCredits = this.turnCreditLimiter?.settlementFloorCredits() ?? 0;
            logger.warn('[BILLING_SHORTFALL_CLAMP] Settlement exceeds balance; flooring at the settlement floor', {
              questId: quest.id,
              ...billedOwner,
              shortfall: flooredCredits - reservedAtSettlement,
              floor: floorCredits,
              available: Math.max(0, (this.reservedCreditHolder?.currentCredits ?? 0) - floorCredits),
              writtenOff: writtenOffCredits,
            });
            this.recordSettlementEvent(logger, billedOwner.ownerType, 'debt_written_off', currentModel.id, {
              writtenOffCredits,
            });
          }

          // Same turns / tier basis the estimatedCost branches above priced on.
          const priceStamp = buildUsagePriceStamp(currentModel, {
            turns: hasProviderUsage ? actualTokenUsage.turnUsage : undefined,
            tierBasisTokens: hasProviderUsage
              ? settledInputTokens + cacheReadInputTokens + cacheCreationInputTokens
              : localInputTokens,
            localEstimate: !hasProviderUsage,
            cacheWrite1hTokens: cacheWrite1hInputTokens,
            at: inferenceSpan,
          });

          // Dual-write usage event: ties frozen COGS to credits debited
          // for margin reporting. Fire-and-forget - must never affect billing.
          const settledLedgerModel = this.ledgerModel(currentModel);
          const cheapLane =
            payer.kind !== 'organization' && !this.grantedModelId && laneModels?.includes(settledLedgerModel.id)
              ? true
              : undefined;
          const settledReasoning = chatReasoningOptionsFor(currentModel, explicitReasoningEffort, chatThinking);
          this.db.usageEvents
            ?.record({
              requestId: quest.id,
              userId: this.user.id,
              ...billedOwner,
              sessionId: quest.sessionId,
              projectId: this.turnProjectId,
              feature: 'chat',
              provider: settledLedgerModel.backend,
              model: settledLedgerModel.id,
              ...executedModelFields(settledLedgerModel, currentModel),
              // 'web' covers all callers of ChatCompletionProcess today (matches
              // the paired ledger writes below); no API-key auth on this path.
              source: 'web',
              // inputTokens/outputTokens are ALWAYS the local estimate (outputTokens plus any
              // estimatedThinkingTokens) and the provider* fields ALWAYS the provider counts, so drift and invoice
              // reconciliation stay comparable across rows; settledBasis says
              // which basis priced costUsd/creditsCharged.
              inputTokens,
              outputTokens,
              settledBasis,
              cachedInputTokens: cacheReadInputTokens,
              cacheWriteTokens: actualTokenUsage?.cacheCreationInputTokens ?? 0,
              providerInputTokens: actualTokenUsage?.inputTokens,
              providerOutputTokens: actualTokenUsage?.outputTokens,
              costUsd: estimatedCost,
              // A platform-paid turn debits no credits; its cost is the admin AI budget's (chatPayer.ts).
              creditsCharged: payer.kind === 'platform' ? 0 : textCreditsUsed,
              ...priceStamp,
              // Quest-level write-off (uncollected part of the settlement; text only on a
              // credit-capped personal turn), recorded on the chat settlement event so
              // collected revenue = sum(creditsCharged) - sum(writtenOffCredits).
              writtenOffCredits: writtenOffCredits > 0 ? writtenOffCredits : undefined,
              // The hold this turn reserved, so a settlement far above it is findable per account.
              reservedCredits: reservedAtSettlement > 0 ? reservedAtSettlement : undefined,
              // Not always 'ok': a turn we aborted as degenerate is priced like any other
              // (the provider tokens were really spent) but has to be findable for a refund.
              status: usageEventStatusForFinish(providerStopReason),
              latencyMs: Date.now() - processStartTime,
              requestMeta: {
                ...(cheapLane ? { cheapLane } : {}),
                ...buildChatRequestMeta({
                  stopReason: providerStopReason,
                  maxOutputTokens: safeMaxTokens,
                  limiter: this.turnCreditLimiter,
                  reasoningEffort:
                    settledReasoning.reasoningEffort ?? (queryComplexity ? `auto:${queryComplexity}` : undefined),
                  thinkingBudgetTokens:
                    settledReasoning.thinking?.enabled && currentModel.can_think
                      ? settledReasoning.thinking.budget_tokens
                      : undefined,
                  estimatedThinkingTokens,
                  functionCalls: quest.promptMeta?.functionCalls,
                  attachedFiles: quest.promptMeta?.context?.attachedFiles,
                  stopCause:
                    summary.stop?.cause ?? (this.turnCreditLimiter?.stoppedForCredits ? 'credit_cap' : undefined),
                  ...usageProgress(progress.snapshot()),
                }),
              },
            })
            .catch((usageEventError: unknown) => {
              logger.warn('Failed to record usage event', usageEventError);
            });

          try {
            // Reconcile on the pre-computed delta (see computeHolderSettlement for which
            // holders are floored at zero and which are charged into debt).
            const delta = settlementDelta;
            let reconciledHolder: ICreditHolder | null = this.reservedCreditHolder;

            // delta > 0: we over-reserved, refund the excess back
            // delta < 0: we under-reserved, charge the shortfall
            // delta = 0: only the hold is closed, so the sweep does not return it
            const movedHolder = await this.reservedPayer?.settleHeldCredits(totalCreditsUsed, delta);
            if (delta !== 0 && this.reservedPayer) {
              reconciledHolder = movedHolder ?? null;
              logger.info(
                `Credits reconciled for quest ${quest.id}: reserved=${reservedAtSettlement}, actual=${totalCreditsUsed}, delta=${delta}`
              );
              const debt = warnOnSettlementDebt(logger, reconciledHolder, {
                questId: quest.id,
                ...billedOwner,
                reserved: reservedAtSettlement,
                used: totalCreditsUsed,
              });
              if (debt) {
                this.recordSettlementEvent(logger, billedOwner.ownerType, 'balance_debt', currentModel.id, debt);
              }
            }

            // Record audit-trail transactions with skipBalanceUpdate (balance already settled)
            if (toolCreditsUsed > 0) {
              const toolNames = Array.from(this.toolCreditsMap)
                .filter(([, charges]) => charges.some(credits => credits > 0))
                .map(([name]) => name)
                .join(', ');
              // NOT currentModel.id: the charge belongs to whatever model the tools ran
              // on. One aggregate row can only name it when a single model charged (see
              // resolveAggregateToolModel).
              const toolUsageModel = resolveAggregateToolModel(this.toolCreditModels);
              await payer.recordToolUsage(
                {
                  model: toolUsageModel,
                  sessionId: quest.sessionId,
                  questId: quest.id,
                  credits: toolCreditsUsed,
                  description: `Tool usage: ${toolNames}`,
                  apiKeyId: this.turnApiKeyId,
                },
                reconciledHolder
              );
            }

            if (waivedShare < 1) {
              await payer.recordTextUsage(
                {
                  credits: textCreditsUsed,
                  sessionId: quest.sessionId,
                  questId: quest.id,
                  model: settledLedgerModel.id,
                  ...(cheapLane ? { cheapLane } : {}),
                  inputTokens,
                  outputTokens,
                  apiKeyId: this.turnApiKeyId,
                  cacheReadTokens: cacheReadInputTokens || undefined,
                  cacheWriteTokens: cacheCreationInputTokens || undefined,
                },
                reconciledHolder
              );
            }

            this.reservedCreditHolder = null;
          } catch (creditError) {
            logger.error(
              `Credits reconciliation failed for quest ${quest.id} (${totalCreditsUsed} credits used, ${reservedAtSettlement} reserved). Manual reconciliation needed.`,
              creditError
            );
            // Do not re-throw: the request has already been served. If the balance never settled, the held
            // credits stand as the charge; after a settlement (an audit trail failure) this is a no-op.
            await this.reservedPayer?.keepHeldCredits().catch((keepError: unknown) => {
              logger.error(
                `Failed to close the credit hold for quest ${quest.id} - left for the expired-hold sweep`,
                keepError
              );
            });
          }
        }

        const totalResponseTime = Date.now() - processStartTime;
        quest.promptMeta!.performance!.totalResponseTime = totalResponseTime;
        // Stamp when this completion's data was finalized so the debug report shows an
        // absolute date-time (durations alone don't tell you when the run happened).
        quest.promptMeta!.generatedAt = new Date().toISOString();

        // Phase 2: Populate context debug information
        if (!quest.promptMeta!.context) {
          quest.promptMeta!.context = {};
        }

        // Context window usage tracking
        // Shown against the requested model's window; the substitute's sized the actual run.
        const shownModel = this.shadowSubstitution?.requested;
        const shownSafeInput = shownModel
          ? safeInputWindow(shownModel, safeMaxTokens, safetyBuffer)
          : maxSafeInputTokens;
        const utilizationPercentage = (inputTokens / shownSafeInput) * 100;
        quest.promptMeta!.context!.contextWindowUsage = {
          contextLimit: shownModel ? effectiveContextWindow(shownModel) : contextLimit,
          maxOutputTokens: safeMaxTokens,
          safeMaxInputTokens: shownSafeInput,
          actualInputTokens: inputTokens,
          bufferTokens: safetyBuffer,
          utilizationPercentage: parseFloat(utilizationPercentage.toFixed(2)),
          overflowDetected: inputTokens > shownSafeInput,
          overflowAmount: inputTokens > shownSafeInput ? inputTokens - shownSafeInput : undefined,
          verbatimTurnsExcluded: verbatimExcludedCount > 0 ? verbatimExcludedCount : undefined,
        };

        // Message truncation tracking
        if (messageTruncationInfo) {
          quest.promptMeta!.context!.messageTruncation = messageTruncationInfo;
        }

        // Tool health tracking
        const toolHealthData = this.toolValidator.getAllToolsHealth(sessionId);
        if (toolHealthData.size > 0) {
          quest.promptMeta!.toolHealth = Array.from(toolHealthData.entries()).map(([toolName, health]) => ({
            toolName,
            available: health.available,
            failureCount: health.failureCount,
            lastError: health.lastError,
            lastChecked: health.lastChecked,
          }));
        }

        // Surface the stop reason so a reply that ended early is no longer silent:
        // 'max_tokens' (cut off against the output-token ceiling, which is what leaves a
        // large artifact unclosed) or 'degenerate_repetition' (we aborted a stream that
        // had started repeating itself). Persisted on promptMeta so the client can render
        // the matching notice instead of falling through to raw HTML.
        if (quest.promptMeta) {
          quest.promptMeta.finishReason = providerStopReason;
        }
        if (wasDegenerate) {
          logger.warn(
            `⚠️ [Degeneration] Stream aborted after the output began repeating itself (model=${currentModel.id}, outputTokens=${outputTokens}, requestedMaxTokens=${safeMaxTokens}). Reply is the partial prefix.`
          );
        }
        if (wasTruncated) {
          logger.warn(
            // NOTE: safeMaxTokens is the value this layer *requested*. For adaptive
            // thinking models the backend raises it to an internal floor (see
            // buildThinkingParams), so the effective API ceiling can be higher than
            // this number - hence "requested" rather than the actual ceiling.
            `⚠️ [Truncation] Response hit max_tokens ceiling (model=${currentModel.id}, outputTokens=${outputTokens}, requestedMaxTokens=${safeMaxTokens}). Output may be truncated mid-artifact.`
          );
        }
        // Membership-checked for the same reason buildElisionStamp takes priorWarnings: if this
        // block ever runs twice over a preserved promptMeta, the user must not see the warning
        // twice.
        if (earlyStopStamp && quest.promptMeta && !(quest.promptMeta.warnings ?? []).includes(earlyStopStamp.warning)) {
          quest.promptMeta.warnings = [...(quest.promptMeta.warnings ?? []), earlyStopStamp.warning];
        }

        setTerminalQuestStatus(quest, successStatus());
        clearStaleFallbackInfoIfNoAnswer();

        // Context Telemetry: Finalize and attach to promptMeta
        if (telemetryBuilder) {
          try {
            // Determine finish reason based on completion state. An early stop takes
            // precedence - both the max_tokens ceiling and a degeneration abort map to
            // the telemetry 'length' bucket (generation cut short against the output
            // budget) so neither is counted as a clean 'stop' in dashboards.
            const hasToolCalls = (quest.promptMeta?.functionCalls?.length ?? 0) > 0;
            const finishReason = wasTruncated || wasDegenerate ? 'length' : hasToolCalls ? 'tool_use' : 'stop';

            telemetryBuilder.setFinishReason(finishReason);
            telemetryBuilder.setUsedTools(hasToolCalls);

            // Set performance metrics (use promptMeta values which are set earlier). The TTFVT
            // pair is forwarded unaltered so a never-rendered turn stays distinguishable from
            // a fast one downstream; see performanceFromPromptMeta.
            telemetryBuilder.setPerformance(
              performanceFromPromptMeta(quest.promptMeta?.performance, totalResponseTime)
            );

            // Set context window metrics (for M3, but initialize here)
            telemetryBuilder.setContextWindow({
              inputTokens,
              outputTokens,
              contextWindowLimit: contextLimit,
              utilizationPercentage: parseFloat(utilizationPercentage.toFixed(2)),
              reservedOutputTokens: safeMaxTokens,
              overflowDetected: inputTokens > maxSafeInputTokens,
              overflowAmount: inputTokens > maxSafeInputTokens ? inputTokens - maxSafeInputTokens : undefined,
            });

            // Set costs (use quest.creditsUsed which is set in credits block)
            telemetryBuilder.setCosts({
              creditsUsed: quest.creditsUsed ?? 0,
            });

            // Set request metadata
            telemetryBuilder.setRequestMetadata({
              queryComplexity: isSimpleQuery ? 'simple' : 'complex',
              // Unlimited has no count of its own; report the page size it actually fetched.
              historyMessageCount: resolveHistoryFetchLimit(historyCount),
              attachedFileCount: sessionFabFileIds?.length ?? 0,
              mementoCount: quest.promptMeta?.context?.mementoCount ?? 0,
              enabledFeatures: Array.from(this.features.keys()),
            });

            // M4: Tool execution telemetry
            if (toolHealthData.size > 0 || (quest.promptMeta?.functionCalls?.length ?? 0) > 0) {
              const toolTelemetryMap = buildToolInvocationTelemetry(
                quest.promptMeta?.functionCalls ?? [],
                toolHealthData
              );

              // Enrich web_fetch with content-size + truncation metrics aggregated from the
              // citables it emitted. Silent truncation is invisible in invocation/success counts alone.
              const webFetchEntry = toolTelemetryMap.get('web_fetch');
              if (webFetchEntry) {
                const sizes = aggregateWebFetchContentTelemetry(quest.promptMeta?.citables);
                webFetchEntry.truncatedInvocationCount = sizes.truncatedInvocationCount;
                webFetchEntry.totalExtractedChars = sizes.totalExtractedChars;
                webFetchEntry.maxExtractedChars = sizes.maxExtractedChars;
              }

              // Set tools on telemetry builder
              if (toolTelemetryMap.size > 0) {
                telemetryBuilder.setTools(Array.from(toolTelemetryMap.values()));
                logger.info(`📊 [Telemetry] Tool telemetry captured for ${toolTelemetryMap.size} tools`);
              }
            }

            // M5: Sub-agent telemetry
            if (this.subagentTelemetryData.length > 0) {
              // Aggregate subagent data by agent name
              const subagentMap = new Map<
                string,
                {
                  delegationCount: number;
                  successCount: number;
                  failureCount: number;
                  timeoutCount: number;
                  totalDurationMs: number;
                  totalTokensUsed: number;
                  thoroughness?: 'quick' | 'medium' | 'very_thorough';
                }
              >();

              for (const data of this.subagentTelemetryData) {
                const existing = subagentMap.get(data.agentName);
                if (existing) {
                  existing.delegationCount++;
                  existing.successCount += data.success ? 1 : 0;
                  existing.failureCount += data.success ? 0 : 1;
                  existing.timeoutCount += data.isTimeout ? 1 : 0;
                  existing.totalDurationMs += data.durationMs;
                  existing.totalTokensUsed += data.totalTokensUsed;
                } else {
                  subagentMap.set(data.agentName, {
                    delegationCount: 1,
                    successCount: data.success ? 1 : 0,
                    failureCount: data.success ? 0 : 1,
                    timeoutCount: data.isTimeout ? 1 : 0,
                    totalDurationMs: data.durationMs,
                    totalTokensUsed: data.totalTokensUsed,
                    thoroughness: data.thoroughness,
                  });
                }
              }

              // Convert to SubagentTelemetry format
              const subagentTelemetry = Array.from(subagentMap.entries()).map(([agentName, stats]) => ({
                agentName,
                delegationCount: stats.delegationCount,
                successCount: stats.successCount,
                failureCount: stats.failureCount,
                timeoutCount: stats.timeoutCount,
                totalDurationMs: stats.totalDurationMs,
                totalTokensUsed: stats.totalTokensUsed,
                thoroughness: stats.thoroughness,
              }));

              telemetryBuilder.setSubagents(subagentTelemetry);
              logger.info(`📊 [Telemetry] Subagent telemetry captured for ${subagentTelemetry.length} agents`);

              // Clear subagent data for next quest
              this.subagentTelemetryData = [];
            }

            // Set truncation info if available
            if (messageTruncationInfo) {
              telemetryBuilder.setTruncation({
                wasTruncated: messageTruncationInfo.wasTruncated,
                originalMessageCount: messageTruncationInfo.originalMessageCount,
                finalMessageCount: messageTruncationInfo.truncatedMessageCount,
                truncatedMessageCount:
                  messageTruncationInfo.originalMessageCount - messageTruncationInfo.truncatedMessageCount,
                truncationMethod: messageTruncationInfo.truncationMethod,
                truncationPercentage:
                  messageTruncationInfo.originalMessageCount > 0
                    ? ((messageTruncationInfo.originalMessageCount - messageTruncationInfo.truncatedMessageCount) /
                        messageTruncationInfo.originalMessageCount) *
                      100
                    : 0,
              });
            }

            // Build and attach telemetry
            const contextTelemetry = telemetryBuilder.build();
            quest.promptMeta!.contextTelemetry = contextTelemetry;

            logger.info(
              `📊 [Telemetry] Context telemetry captured for quest ${questId} (anomaly score: ${contextTelemetry.anomalies.anomalyScore})`
            );

            // M6: Send anomaly alerts if configured
            try {
              const alertConfigRaw = getSettingsValue('contextTelemetryAlerts', defaultAdminSettings);
              if (alertConfigRaw && typeof alertConfigRaw === 'object') {
                const alertConfigParsed = ContextTelemetryAlertsSchema.safeParse(alertConfigRaw);
                // Only publish alerts for anomalyScore > 0 to reduce noise from healthy completions
                if (
                  alertConfigParsed.success &&
                  alertConfigParsed.data.enabled &&
                  contextTelemetry.anomalies.anomalyScore > 0
                ) {
                  // Use the EventBridge publisher if available (async processing by dedicated Lambda)
                  if (this.publishTelemetryAlert) {
                    // Await to ensure event is published before Lambda terminates
                    // The actual alert processing happens asynchronously in the subscriber Lambda
                    try {
                      await this.publishTelemetryAlert({
                        telemetry: contextTelemetry,
                        alertConfig: alertConfigParsed.data,
                        requestId: questId,
                      });
                      logger.debug('📊 [Telemetry] Alert event published to EventBridge');
                    } catch (alertError) {
                      // Log but don't fail the completion - alert delivery is best-effort
                      logger.warn(`📊 [Telemetry] Failed to publish alert event:`, alertError);
                    }
                  } else {
                    // Fallback to basic in-memory dedup (no Slack/GitHub without callback)
                    const alertService = new AnomalyAlertService({
                      logger,
                      alertConfig: alertConfigParsed.data,
                      cacheRepository: this.cacheRepository,
                    });
                    // Fire-and-forget: don't block completion for alerts
                    alertService.checkAndAlert(contextTelemetry).catch(alertError => {
                      logger.warn(`📊 [Telemetry] Alert check failed:`, alertError);
                    });
                  }
                }
              }
            } catch (alertConfigError) {
              logger.warn(`📊 [Telemetry] Failed to parse alert config:`, alertConfigError);
            }
          } catch (telemetryError) {
            logger.warn(`📊 [Telemetry] Failed to finalize telemetry:`, telemetryError);
          }
        }

        setTerminalQuestStatus(quest, successStatus());
        clearStaleFallbackInfoIfNoAnswer();

        timer.phase('save');
        // Before the terminal frame, so totalMs rides it and the awaited save below rather than
        // only the fire-and-forget final save.
        finishTurn();

        // P4-b: Fire-and-forget status update, don't block on WebSocket delivery
        this.sendStatusUpdate(quest, `Completed Quest`, { statusAt: new Date(), silent: true });

        // Run quest save in parallel with fire-and-forget on_complete features
        // EventBridge-publishing features don't need the quest to be saved first
        timer.phase('on_complete');
        const onCompleteStartTime = Date.now();

        const fireAndForgetFeatures: Array<featureNames> = [
          'slack',
          'autoNameSession', // Publishes event to EventBridge
          'summarizeNotebook', // Publishes event to EventBridge
          'contextSummarization', // Publishes event to EventBridge
        ];
        const postSaveFeatures: Array<featureNames> = ['mementos'];

        // P5-a: Truly fire-and-forget the EventBridge features - don't await them.
        fireAndForgetFeatures.forEach(feature => {
          this.features
            .get(feature)
            ?.onComplete({
              quest,
              session,
              messages,
              model: runModel,
              historyCount,
              oldestIncludedQuestId,
              verbatimExcludedCount,
            })
            ?.catch(err => logger.error(`Error in fire-and-forget ${feature} onComplete:`, err));
        });

        // P6: Await critical save - replies and status MUST persist to MongoDB before the
        // Lambda handler returns, otherwise Lambda may freeze the execution context and the
        // write is lost. The client already has the streamed response, but page refreshes
        // load from DB. (Perf note: only this save is awaited; P4-c metadata save below
        // remains fire-and-forget since losing perf data is harmless.)
        await saveQuest(quest);

        // P4-a: Post-save features (mementos) create side-effect documents -
        // they don't affect quest.reply/replies. Fire-and-forget to avoid blocking response.
        const postSavePromises = postSaveFeatures
          .map(feature =>
            this.features.get(feature)?.onComplete({
              quest,
              session,
              messages,
              model: runModel,
              historyCount,
              oldestIncludedQuestId,
              verbatimExcludedCount,
            })
          )
          .filter(p => p);

        // Don't await - let them run in background. Errors are caught and logged.
        Promise.allSettled(postSavePromises).then(results => {
          results.forEach(result => {
            if (result.status === 'rejected') {
              logger.error('Error in post-save feature onComplete:', result.reason);
            }
          });
        });

        // Capture actual onComplete duration
        actualOnCompleteDuration = Date.now() - onCompleteStartTime;

        logger.info(
          `⏱️ [${Date.now() - processStartTime}ms] OnComplete features finished in ${actualOnCompleteDuration}ms`
        );

        // Update feature execution times with actual onComplete duration
        quest.promptMeta!.performance!.featureExecutionTimes!.set('onCompleteFeatures', actualOnCompleteDuration);
        logger.info(`🔍 [DEBUG] Updated onCompleteFeatures performance data: ${actualOnCompleteDuration}ms`);

        // Store pipeline phases on quest and log structured summary
        timer.end();
        const phases = timer.toRecord();
        quest.promptMeta!.performance!.phases = phases;
        this.pipelinePhases = phases;
        logger.info(`📊 Pipeline phases:\n${timer.summary()}`);

        // P4-c: Fire-and-forget final save - only adds performance metadata to quest.
        // Critical data (replies, status) already saved in on_complete. Pipeline phases
        // are read from processService.pipelinePhases (in-memory) for the response.
        saveQuest(quest)
          .then(q => {
            finalQuest = q;
          })
          .catch(err => {
            logger.error('Error in final performance save:', err);
          });

        const totalProcessTime = Date.now() - processStartTime;
        logger.info(`⏱️ === LLM COMPLETION PROCESS FINISHED in ${totalProcessTime}ms ===`);
      } catch (postProcessError) {
        // Post-streaming processing failed, but the reply is already streamed.
        // Do NOT overwrite quest.reply, quest.replies, or quest.status - keep status as 'done'.
        logger.error(`❌ [POST_PROCESS] Error in post-streaming processing for quest ${questId}:`, postProcessError);
        setTerminalQuestStatus(quest, successStatus());
        clearStaleFallbackInfoIfNoAnswer();
        finishTurn();
        // Ensure quest is persisted as 'done' even if the error occurred before the normal save
        await saveQuest(quest);
      }
    } catch (err) {
      const totalResponseTime = Date.now() - processStartTime;
      // Every branch below that saves the quest keeps the failed turn's timing too.
      summary.failure = describeTurnFailure(err, summary.model ?? params.model);
      finishTurn();
      if (!summary.stop) recordStop(turnStopNow(stopCauseForError(err)));
      if (unrecordedShadowUsage) {
        const partial = unrecordedShadowUsage;
        unrecordedShadowUsage = undefined;
        await recordShadowTokenUsage(
          this.user,
          (partial.inputTokens ?? 0) +
            (partial.cacheReadInputTokens ?? 0) +
            (partial.cacheCreationInputTokens ?? 0) +
            (partial.outputTokens ?? 0),
          { cache: this.db.caches }
        );
      }

      // A Stop or disconnect that threw, or a later tool call refused for credits or account standing,
      // still bills what streamed and the tools already delivered; the rollback below then has nothing
      // left to refund. Any other failure draws on the uncharged-turn allowance if an attempt cost
      // anything (settleErroredTurn), and refunds the whole hold otherwise. Keyed on the basis, not the hold: a
      // hold the caller already released (a stuck turn) still bills the full actual.
      let emptyTurnSettled = false;
      if (
        this.reservationBasis &&
        this.reservedPayer &&
        (isAbortError(err) ||
          resolveQuestErrorCode(err) === 'insufficient_credits' ||
          err instanceof AiAccessRefusedError)
      ) {
        const deliveredNothing = turnDeliveredNothing();
        const settled = await this.settleAbortedReservation(quest, processStartTime, logger, deliveredNothing, {
          stopCause: summary.stop?.cause ?? stopCauseForError(err),
          reasoningEffort: summary.effort,
          ...usageProgress(progress.snapshot()),
        }).catch(settleError => {
          logger.error(`Failed to settle the aborted turn for quest ${questId}; refunding its hold`, settleError);
          return false;
        });
        emptyTurnSettled = settled && deliveredNothing;
        if (emptyTurnSettled && quest.creditsUsed) {
          this.errorChargeNotice = chargedEmptyTurnNotice(quest.creditsUsed, false);
        }
      } else {
        // The provider call finished and a later step threw before settlement.
        if (attemptCosts.running) attemptCosts.fail(this.failedAttemptCost(err, attemptCosts.streamedChars));
        const chargedCredits = await this.settleErroredTurn(quest, attemptCosts, processStartTime, logger, {
          stopCause: summary.stop?.cause ?? stopCauseForError(err),
          reasoningEffort: summary.effort,
          ...usageProgress(progress.snapshot()),
        });
        if (chargedCredits > 0) this.errorChargeNotice = chargedErroredTurnNotice(chargedCredits);
      }

      // Rollback reserved credits if we never completed reconciliation
      await this.releaseReservedCredits(questId, logger, this.holdReleaseReason());
      if (abortSignal?.aborted) {
        // Drain any in-flight save before handing the quest's terminal state to the caller: a
        // heartbeat that cleared the fence just before the abort would otherwise write `running`
        // back over the caller's settle. Every save after this returns early (still fenced).
        await questSaveMutex.runExclusive(async () => {});
        // The caller ended the turn and settles the quest from what streamed; an error reply
        // written here would be kept as content (and saveQuest is fenced anyway).
        logger.warn(`Quest ${questId} ended by caller abort`, { error: err });
        return;
      }

      quest.promptMeta!.performance!.totalResponseTime = totalResponseTime;
      quest.promptMeta!.generatedAt = new Date().toISOString();
      // extractReplies (client) prefers a non-empty replies[] over reply, so a stale partial
      // replies array left behind by the failed run (e.g. an unclosed '<think>' block) would
      // otherwise outrank this error message and the user sees a blank turn instead of the
      // error (#3223). Every branch below that overrides quest.reply must go through this so
      // the two never drift apart across the extra saveQuest calls those branches make.
      //
      // A slot that already has real visible text (an answer that streamed before the failure
      // hit) is kept ahead of the error rather than discarded, joined with no separator to match
      // extractReplies' own join rule. `quest.reply` mirrors the same joined text rather than
      // just the error - search indexing, export/curation and the public /api/chat response all
      // read `.reply` alone and expect the full answer, not a truncated error-only string.
      //
      // Snapshotted once, before any call: this catch block calls setErrorReply more than once
      // on some paths (an unconditional raw-message call up front, then a friendlier message in
      // the branch below) - reading quest.replies live would pick up the FIRST call's own error
      // text as if it were streamed content and stack every subsequent message on top of it.
      const streamedRepliesBeforeError = quest.replies;
      // The cancel watcher aborting before the first chunk throws here. That is the user's own
      // Stop, not a failure: end as stopped with whatever streamed rather than an error reply
      // (the error save below would also overwrite the 'stopped' status).
      // A failed lookup falls through to the error path below rather than escaping this handler.
      const latestQuest = isAbortError(err) ? await this.db.quests.findByIdWithStatus(questId).catch(() => null) : null;
      if (latestQuest?.status === 'stopped') {
        recordStop(latestQuest.turnStop);
        logger.log(`Chat completion was stopped by user for quest ${questId}`);
        setTerminalQuestStatus(quest, 'stopped');
        // Same rules as the success path, so an abort that rejects and one that resolves persist alike.
        flagNarratedToolCalls(applyNarratedToolCallStrip(quest, turnOfferedToolNames, { truncated: true }).toolNames);
        clearStaleFallbackInfoIfNoAnswer();
        if (emptyTurnSettled) {
          summary.noReplyText = true;
          appendChargedEmptyTurnNotice(quest);
        }
        finalQuest = await saveQuest(quest);
        return;
      }
      const narratedStripped = stripNarratedToolCallsFromReplies(streamedRepliesBeforeError ?? [], {
        offeredToolNames: turnOfferedToolNames,
        truncated: true,
      });
      flagNarratedToolCalls(narratedStripped.toolNames);
      const setErrorReply = (message: string) => {
        // Strip a trailing choices block (closed or cut mid-stream) before the error joins the
        // slot with no separator - otherwise an unterminated block swallows the appended error as
        // "part of the block", and once the error is the last slot the client no longer reads the
        // earlier slot's block at all, leaking the raw JSON.
        const choicesStripped = stripChoicesFromReplies(narratedStripped.replies).replies;
        const visiblePartial = choicesStripped.map(r => visibleReplyText(r)).filter(text => text.length > 0);
        const combined = [
          ...visiblePartial,
          this.errorChargeNotice ? `${message}\n\n${this.errorChargeNotice}` : message,
        ];
        quest.replies = combined;
        quest.reply = combined.join('');
      };
      const moderationRefused = err instanceof FlaggedContentError;
      // Provider text on a restricted-tier turn can name the substitute. Credit errors keep their
      // message, as do an account refusal (fixed text from accountState) and a moderation refusal
      // (fixed text from promptModeration); the categorized branches below overwrite this reply
      // with fixed text anyway.
      const masksMessage =
        this.shadowSubstitution &&
        !(
          err instanceof InsufficientCreditsError ||
          err instanceof AiAccessRefusedError ||
          moderationRefused ||
          resolveQuestErrorCode(err)
        );
      setErrorReply(masksMessage ? MODEL_UNAVAILABLE_ERROR_REPLY : (err as Error).message);
      quest.type = 'error';
      setTerminalQuestStatus(quest, 'done');
      // A turn can switch models and still fail; no model answered it, so it must not claim one did.
      quest.fallbackInfo = null;
      // Classifier for the client's "Add Credits" CTA. Chat reservation throws
      // InsufficientCreditsError (code unset by the dispute-pending fraud gates);
      // mid-turn generation tools throw a getQuestErrorCode-tagged 422.
      const questErrorCode = resolveQuestErrorCode(err);
      if (questErrorCode) {
        quest.errorCode = questErrorCode;
      } else if (moderationRefused) {
        quest.errorCode = 'content_blocked';
      }

      const errorSaveStartTime = Date.now();
      finalQuest = await saveQuest(quest);
      logger.info(
        `⏱️ [${Date.now() - processStartTime}ms] Error quest save completed in ${Date.now() - errorSaveStartTime}ms`
      );

      if (moderationRefused) {
        // Expected user outcome, already logged once at warn by the moderation service. Settled
        // rather than rethrown: a queue retry would only repeat the refusal, and the /api/chat
        // wait route answers with the quest body, where `errorCode` names the reason.
        return;
      } else if (err instanceof InsufficientCreditsError || questErrorCode) {
        // Terminal: nothing to retry until credits are added, so return without re-throwing
        // (a throw would route the queue handler to DLQ/retry). Quest already saved above.
        logger.log(`Insufficient credits for quest ${questId}`);
        return;
      } else if (err instanceof AiAccessRefusedError) {
        // Terminal like the credit refusal: a media tool found the account blocked mid-turn. The
        // quest already carries the refusal text; rethrowing would log it as a processing failure.
        logger.warn(`[Account refusal] Quest ${questId}: ${err.message}`);
        return;
      } else if (err instanceof Error && (err.message.toLowerCase().includes('aborted') || err.name === 'AbortError')) {
        logger.log(`Chat completion was stopped by user for quest ${questId}: ${err.message}`);
        setErrorReply('The request was interrupted. Please try sending your message again.');
        quest.type = 'error';
        setTerminalQuestStatus(quest, 'done');
        finalQuest = await saveQuest(quest);
        return;
      } else if (
        err instanceof ResponsesStreamTruncatedError ||
        (err instanceof Error && isTruncatedStreamError(err))
      ) {
        // WARN, not error: an upstream close mid-stream is recoverable by resending, and error
        // severity would trip the CloudWatch ERROR alert path.
        logger.warn(`[Truncated] Quest ${questId}: ${err.message}`);
        setErrorReply('The request was interrupted. Please try sending your message again.');
        quest.type = 'error';
        setTerminalQuestStatus(quest, 'done');
        finalQuest = await saveQuest(quest);
        return;
      } else if (err instanceof Error && isSlowModelTimeoutError(err)) {
        // Never error (it trips the CloudWatch alert); typed timeouts were already warned by the backend.
        const logTimeout = isLlmTimeoutError(err) ? logger.debug.bind(logger) : logger.warn.bind(logger);
        logTimeout(`[Timeout] Quest ${questId}: ${err.message}`);
        setErrorReply(SLOW_MODEL_ERROR_REPLY);
        quest.type = 'error';
        setTerminalQuestStatus(quest, 'done');
        finalQuest = await saveQuest(quest);
        return;
      } else if (isOutputBudgetExhaustedError(err)) {
        // WARN, not error: retrying with the same budget fails the same way, and error severity
        // would trip the CloudWatch ERROR alert. Settled rather than rethrown so the queue path
        // does not DLQ-retry a deterministic failure; the /api/chat wait route reads terminalError.
        logger.warn(`[Output Budget] Quest ${questId}: ${err.message}`);
        this.terminalError = err;
        setErrorReply(
          (params.max_tokens ?? 0) > 0 ? OUTPUT_BUDGET_EXHAUSTED_REPLY : OUTPUT_BUDGET_EXHAUSTED_SERVER_REPLY
        );
        quest.type = 'error';
        setTerminalQuestStatus(quest, 'done');
        finalQuest = await saveQuest(quest);
        return;
      } else if (isHiddenReasoningOnlyEmptyError(err)) {
        // Error, not warn: this survived a same-model retry and the fallback chain. Each earlier
        // occurrence was warned in the attempt loop.
        logger.error(`[Hidden Reasoning Only] Quest ${questId}: ${err.message}`);
        setErrorReply(HIDDEN_REASONING_ONLY_EMPTY_REPLY);
        quest.type = 'error';
        setTerminalQuestStatus(quest, 'done');
        finalQuest = await saveQuest(quest);
        return;
      } else if (err instanceof Error && isToolPairingError(err)) {
        // User-friendly error message instead of stuck spinner
        logger.error(`[Tool Pairing Error] Quest ${questId}: ${err.message}`);
        setErrorReply('I encountered an issue with the conversation history. Please try again or start a new session.');
        quest.type = 'error';
        setTerminalQuestStatus(quest, 'done');
        finalQuest = await saveQuest(quest);
        return;
      } else if (err instanceof Error && isProviderSpendLimitError(err)) {
        // Already logged at error once in the attempt loop; warn here so one request is one alert.
        logger.warn(`[Provider Spend Limit] Quest ${questId}: no fallback model could answer`);
        setErrorReply(PROVIDER_SPEND_LIMIT_REPLY);
        quest.type = 'error';
        setTerminalQuestStatus(quest, 'done');
        finalQuest = await saveQuest(quest);
        return;
      } else if (err instanceof Error && isOverloadedError(err)) {
        logger.error(`[Overloaded Error] Quest ${questId}: ${err.message}`);
        setErrorReply('The AI service is currently experiencing high demand. Please try again in a few minutes.');
        quest.type = 'error';
        setTerminalQuestStatus(quest, 'done');
        finalQuest = await saveQuest(quest);
        return;
      } else if (err instanceof UserApiKeyRejectedError) {
        // Expected user-side outcome, already warned once in the attempt loop. Settled rather than
        // rethrown, so /process logs no processing failure and emits no ProcessingFailed metric.
        setErrorReply(userApiKeyRejectedReply(err.provider));
        quest.type = 'error';
        setTerminalQuestStatus(quest, 'done');
        finalQuest = await saveQuest(quest);
        return;
      } else if (isEmptyConversationError(err)) {
        // Caller input (nothing readable to send), so warn, not error: it must not page. Thrown by the
        // pre-flight guard, or by a backend sanitizer as a backstop. Content-free by construction.
        logger.warn('[Empty Conversation] Request refused: no readable user or assistant message', { questId });
        setErrorReply(EMPTY_CONVERSATION_REPLY);
        quest.type = 'error';
        setTerminalQuestStatus(quest, 'done');
        finalQuest = await saveQuest(quest);
        return;
      } else if (isContextOverflowError(err)) {
        // Expected refusal (the request does not fit the chosen model), so warn, not error: it must
        // not page. The reply set from err.message above already carries the breakdown and remedy.
        logger.warn('[Context Overflow] Request refused: too large for the selected model', {
          questId,
          ...err.details,
        });
        return;
      }
      if (this.errorChargeNotice) {
        // Settled and saved above. A rethrow would have a queue run the same turn, and charge it, again.
        logger.error(`Chat completion failed for quest ${questId} after it was charged`, err);
        return;
      }
      throw err;
    } finally {
      // A throw inside the catch can reach here before any terminal write, so the pending
      // trailing send is dropped here too - the publish below is the only terminal frame.
      cancelPendingStreamingSend?.();
      if (cancelWatcherInterval) {
        clearInterval(cancelWatcherInterval);
      }
      if (streamingHeartbeatInterval) {
        clearInterval(streamingHeartbeatInterval);
        streamingHeartbeatInterval = null;
      }
      const finalStatusStartTime = Date.now();
      // Use quest directly - finalQuest may not be set if the final save was fire-and-forget
      if (finalQuest || quest) {
        this.sendStatusUpdate(finalQuest ?? quest, null, { skipPayloadOptimization: true });
      }
      logger.info(
        `⏱️ [${Date.now() - processStartTime}ms] Final status updates completed in ${
          Date.now() - finalStatusStartTime
        }ms`
      );

      const totalFinalTime = Date.now() - processStartTime;
      logger.info(`⏱️ === TOTAL PROCESS TIME: ${totalFinalTime}ms ===`);

      const performance = quest.promptMeta?.performance;
      logTurnSummary(
        {
          questId,
          sessionId,
          status: quest.status,
          stop: summary.stop,
          failure: summary.failure,
          finishReason: quest.promptMeta?.finishReason ?? summary.usage?.stopReason,
          requestedModel: params.model,
          model: summary.model,
          effort: summary.effort,
          diagnostics: quest.turnDiagnostics ?? diagnosticsNow(),
          timing: quest.turnTiming,
          firstVisibleMs: performance?.firstTokenTime,
          replyChars: summary.noReplyText
            ? 0
            : (quest.replies?.length ? quest.replies : [quest.reply])
                .map(slot => visibleReplyText(slot))
                .join('')
                .trim().length,
          hasOtherOutput:
            !!quest.images?.length ||
            questGenerationJobs(quest).length > 0 ||
            quest.pendingAction != null ||
            !!quest.researchModeResults?.length ||
            quest.deepResearchState != null,
          usage: summary.usage,
          creditsUsed: quest.creditsUsed,
          toolCallCount: quest.promptMeta?.functionCalls?.length ?? 0,
        },
        logger
      );
    }
  }

  private notifyStatusObserver(q: IChatHistoryItemDocument, status: string | null, silent?: boolean) {
    if (!this.onStatusUpdate || !status || silent) return;
    try {
      this.onStatusUpdate(String(q.id), status);
    } catch (error) {
      this.logger.warn('[onStatusUpdate] observer failed', { error });
    }
  }

  /** The injected frame sink when the host supplied one, else a websocket sender of our own. */
  private clientFrameSender(logger: Logger): ClientFrameSender {
    return this.injectedClientMessageSender ?? new ClientMessageSender(this.db, logger);
  }

  public async sendStatusUpdate(
    q: IChatHistoryItemDocument,
    status: string | null,
    options: {
      /** If true, the status message will not be sent to the client. */
      silent?: boolean;
      /** Skip throttling for immediate updates (like errors or completion) */
      immediate?: boolean;
      statusAt?: Date;
      skipPayloadOptimization?: boolean;
    } = {}
  ) {
    this.notifyStatusObserver(q, status, options.silent);
    if (!this.statusManager) {
      // IF NOT INITIALIZED, INITIALIZE IT
      this.statusManager = new StatusManager(
        this.clientFrameSender(this.logger),
        this.logger,
        this.wsHttpsUrl,
        this.user.id
      );
      this.logger.info('StatusManager initialized');

      return;
    }

    return this.statusManager.sendStatusUpdate(q, status, options);
  }

  public async sendStatusUpdateRapidReply(
    q: IChatHistoryItemDocument,
    status: string | null,
    options: {
      /** If true, the status message will not be sent to the client. */
      silent?: boolean;
      /** Skip throttling for immediate updates (like errors or completion) */
      immediate?: boolean;
      statusAt?: Date;
      skipPayloadOptimization?: boolean;
    } = {}
  ) {
    this.notifyStatusObserver(q, status, options.silent);
    if (!this.statusManager) {
      // IF NOT INITIALIZED, INITIALIZE IT
      this.statusManager = new StatusManager(
        this.clientFrameSender(this.logger),
        this.logger,
        this.wsHttpsUrl,
        this.user.id
      );
      this.logger.info('StatusManager initialized');

      return this.statusManager.sendStatusUpdate(q, status, options);
    }

    return this.statusManager.sendStatusUpdate(q, status, options);
  }

  private ledgerModel(modelInfo: ModelInfo): ModelInfo {
    const substitution = this.shadowSubstitution;
    return substitution && this.isSubstituteId(modelInfo.id) ? substitution.requested : modelInfo;
  }

  private isSubstituteId(id: string): boolean {
    return this.shadowSubstitution?.substituteIds.has(id) ?? false;
  }

  /**
   * Settle the turn's credit reservation against `usages` (plus `toolCredits`, the tool charges the
   * turn reserved) outside the normal completion path (a Research-mode turn, or one ended by a thrown
   * abort): the balance moves by the reservation's difference from the usage, settled like the main
   * settlement (computeHolderSettlement), and each usage gets its ledger row and usage event.
   * The reservation is claimed before the first await, like the main settlement, so a caller's
   * releaseReservedCredits cannot refund it as well; a hold that was already released settles at
   * the full actual. A failed balance update restores the claim for the caller's rollback to refund.
   */
  private async settleReservation(
    quest: { id: string; sessionId: string; creditsUsed?: number | null },
    usages: ReservationUsage[],
    processStartTime: number,
    logger: Logger,
    status: 'ok' | 'error' = 'ok',
    toolCredits = 0,
    requestMeta?: IUsageEventRequestMeta,
    /** Decides, from the usages' total cost, what share of it (0 to 1) is recorded but not charged. */
    waiveCharge?: (costUsd: number) => Promise<number>
  ): Promise<void> {
    const payer = this.reservedPayer;
    if (!payer) throw new Error(`No credit reservation to settle for quest ${quest.id}`);
    const { ownerId, ownerType } = payer;
    const reserved = this.reservedCredits;
    const basis = this.reservationBasis;
    this.reservedCredits = 0;
    this.reservationBasis = null;
    const costed = usages.map(usage => {
      const costUsd = usageCostUsd(usage, usage.modelInfo);
      const ledgerModelInfo = usage.ledgerModelInfo ?? this.ledgerModel(usage.modelInfo);
      return { ...usage, ledgerModelInfo, costUsd, chargedUsd: usageCostUsd(usage, ledgerModelInfo) };
    });
    const waivedShare = (await waiveCharge?.(costed.reduce((sum, usage) => sum + usage.costUsd, 0))) ?? 0;
    const priced = costed.map(({ chargedUsd, ...usage }) => ({
      ...usage,
      credits: usdToCreditsStochastic(chargedUsd * (1 - waivedShare)),
    }));
    const textCredits = priced.reduce((sum, usage) => sum + usage.credits, 0);
    const totalCredits = textCredits + toolCredits;
    const { delta, writtenOffCredits } = this.holderSettlement(
      ownerType,
      reserved,
      textCredits,
      toolCredits,
      this.reservedCreditHolder?.currentCredits ?? 0
    );
    let holder = this.reservedCreditHolder;
    try {
      const movedHolder = await payer.settleHeldCredits(totalCredits, delta);
      if (delta !== 0) holder = movedHolder;
    } catch (error) {
      this.reservedCredits += reserved;
      this.reservationBasis ??= basis;
      throw error;
    }
    logger.info(`Credits settled for quest ${quest.id}: reserved=${reserved}, actual=${totalCredits}, delta=${delta}`);
    const debt = warnOnSettlementDebt(logger, holder, {
      questId: quest.id,
      ownerId,
      ownerType,
      reserved,
      used: totalCredits,
    });
    if (debt) this.recordSettlementEvent(logger, ownerType, 'balance_debt', priced[0]?.ledgerModelInfo?.id, debt);
    this.reservedCreditHolder = null;
    quest.creditsUsed = payer.kind === 'platform' ? 0 : totalCredits;

    // The same aggregate tool_usage row the main settlement writes; each tool's own usage event was
    // recorded when it ran (ToolBuilder). Before the text rows, as in the main settlement: the platform
    // payer settles its budget hold on the text row, with the tool credits it has been handed so far.
    if (toolCredits > 0 && this.db.creditTransactions) {
      await payer.recordToolUsage(
        {
          model: resolveAggregateToolModel(this.toolCreditModels),
          sessionId: quest.sessionId,
          questId: quest.id,
          credits: toolCredits,
          description: `Tool usage: ${Array.from(this.toolCreditsMap.keys()).join(', ')}`,
          apiKeyId: this.turnApiKeyId,
        },
        holder
      );
    }

    const spendCapLifted = priced.length > 0 && (await resolveLlmSpendCapLifted(this.user, this.db.users));
    for (const usage of priced) {
      logLlmUsageSettled({
        backend: usage.modelInfo.backend,
        model: usage.modelInfo.id,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cacheReadTokens: usage.cacheReadInputTokens,
        cacheWriteTokens: usage.cacheCreationInputTokens,
        usd: usage.costUsd,
        source: 'chat',
        userId: this.user.id,
        accountCreatedAt: this.user.createdAt,
        spendCapLifted,
      });
      const usageLedgerModel = usage.ledgerModelInfo;
      const cheapLane = basis?.cheapLaneModels?.includes(usageLedgerModel.id) ? true : undefined;
      this.db.usageEvents
        ?.record({
          requestId: quest.id,
          userId: this.user.id,
          ownerId,
          ownerType,
          sessionId: quest.sessionId,
          projectId: this.turnProjectId,
          feature: 'chat',
          provider: usageLedgerModel.backend,
          model: usageLedgerModel.id,
          ...executedModelFields(usageLedgerModel, usage.modelInfo),
          source: 'web',
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          cachedInputTokens: usage.cacheReadInputTokens ?? 0,
          cacheWriteTokens: usage.cacheCreationInputTokens ?? 0,
          costUsd: usage.costRecorded ? 0 : usage.costUsd,
          creditsCharged: payer.kind === 'platform' ? 0 : usage.credits,
          // getTextModelCost above tiered on inputTokens (its default basis).
          ...buildUsagePriceStamp(usage.modelInfo, {
            tierBasisTokens: usage.inputTokens,
            cacheWrite1hTokens: usage.cacheWrite1hInputTokens,
            at: usage.pricedAt,
          }),
          writtenOffCredits: writtenOffCredits > 0 && usage === priced[0] ? writtenOffCredits : undefined,
          status,
          latencyMs: Date.now() - processStartTime,
          // The lane marker rides with the error path's meta, so neither replaces the other.
          ...(cheapLane || requestMeta || usage.estimatedThinkingTokens
            ? {
                requestMeta: {
                  ...requestMeta,
                  ...(cheapLane ? { cheapLane } : {}),
                  ...(usage.estimatedThinkingTokens ? { estimatedThinkingTokens: usage.estimatedThinkingTokens } : {}),
                },
              }
            : {}),
        })
        .catch((usageEventError: unknown) => logger.warn('Failed to record usage event', usageEventError));
      // A zero-credit row still settles a platform hold, which would otherwise stay charged in full.
      if ((usage.credits <= 0 && payer.kind !== 'platform') || !this.db.creditTransactions) continue;
      await payer.recordTextUsage(
        {
          credits: usage.credits,
          sessionId: quest.sessionId,
          questId: quest.id,
          model: usageLedgerModel.id,
          ...(cheapLane ? { cheapLane } : {}),
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          apiKeyId: this.turnApiKeyId,
          cacheReadTokens: usage.cacheReadInputTokens,
          cacheWriteTokens: usage.cacheCreationInputTokens,
        },
        holder
      );
    }
  }

  /** Adds a placeholder call per reserved charge beyond the recorded calls, so missing tool telemetry cannot drop charged credits from the per-call breakdown. */
  private withReservedToolCalls<T extends { name?: string }>(
    functionCalls: T[]
  ): Array<T | { name: string; parameters: Record<string, never> }> {
    const calls: Array<T | { name: string; parameters: Record<string, never> }> = [...functionCalls];
    for (const [name, charges] of this.toolCreditsMap) {
      const recordedCalls = functionCalls.filter(call => call.name === name).length;
      for (let index = recordedCalls; index < charges.length; index++) {
        calls.push({ name, parameters: {} });
      }
    }
    return calls;
  }

  /**
   * A turn ended by a thrown abort (a Stop, a disconnect) still spent what it streamed: settle the
   * reservation on the answering model, at the larger of the provider-reported counts and the input
   * estimate plus the streamed replies and the call's unreported thinking, the same for every adapter,
   * so a throwing adapter is billed like one that resolves on abort. Provider counts keep their cache
   * split, priced and recorded as the main settlement does. Tools that already ran (image, audio, ...)
   * bill their reserved charges (toolCreditsMap) as the main settlement does. A turn that delivered
   * nothing goes through waiveTurn, like the main settlement. With no output streamed or reported and
   * no tool charged, only a requested stop after the provider call started is settled; for any other,
   * the caller's rollback refunds the whole hold, unreported thinking included.
   * Returns whether the hold was settled.
   */
  private async settleAbortedReservation(
    quest: IChatHistoryItemDocument,
    processStartTime: number,
    logger: Logger,
    deliveredNothing: boolean,
    ending: Pick<IUsageEventRequestMeta, 'stopCause' | 'reasoningEffort' | 'endedInPhase' | 'charsShown'>
  ): Promise<boolean> {
    const basis = this.reservationBasis;
    if (!basis) return false;
    const streamedChars =
      this.withheldReasoningChars +
      (quest.replies?.length ? quest.replies : [quest.reply ?? '']).reduce(
        (sum, reply) => sum + (reply?.length ?? 0),
        0
      );
    const reported = basis.reported ?? {};
    const outputTokens = Math.max(
      reported.outputTokens ?? 0,
      streamedChars > 0 ? estimateStreamedOutputTokens(streamedChars, basis.modelInfo.id) : 0
    );
    const toolCredits = this.chargedToolCredits();
    const noUsage = outputTokens === 0 && toolCredits === 0;
    const stopRequested = !!ending.stopCause && REQUESTED_STOPS.has(ending.stopCause);
    if (noUsage && !(this.providerCallStarted && stopRequested)) return false;
    const usage = usageAgainstHold(basis, reported, outputTokens, this.thinkingMeter?.unreportedTokens() ?? 0);
    this.stampToolCallCredits(quest);
    const requestMeta = this.endedTurnRequestMeta(quest, ending);
    await this.settleReservation(
      quest,
      [usage],
      processStartTime,
      logger,
      'error',
      toolCredits,
      requestMeta,
      deliveredNothing
        ? costUsd =>
            this.waiveTurn(logger, 'empty', {
              questId: quest.id,
              model: basis.modelInfo.id,
              costUsd,
              stopCause: ending.stopCause,
            })
        : undefined
    );
    return true;
  }

  /**
   * What an attempt that threw `error` cost, or null when the provider billed nothing for it: a request
   * it refused, or one that never produced any output or reported any usage.
   */
  private failedAttemptCost(error: unknown, streamedChars: number): FailedAttempt<ReservationUsage> | null {
    const basis = this.reservationBasis;
    if (!basis) return null;
    const billed = timedOutUsageOf(error) ?? refusedUsageOf(error);
    const reported = billed ?? basis.reported ?? {};
    const outputTokens = Math.max(
      reported.outputTokens ?? 0,
      streamedChars > 0 ? estimateStreamedOutputTokens(streamedChars, basis.modelInfo.id) : 0
    );
    // An error that carries its usage has a usage event already, and the two must agree.
    const estimatedThinkingTokens = billed ? 0 : (this.thinkingMeter?.unreportedTokens() ?? 0);
    const toolCredits = this.chargedToolCredits();
    const reportedInput =
      (reported.inputTokens ?? 0) + (reported.cacheReadInputTokens ?? 0) + (reported.cacheCreationInputTokens ?? 0);
    const spent =
      reportedInput > 0 ||
      outputTokens > 0 ||
      estimatedThinkingTokens > 0 ||
      toolCredits > 0 ||
      // Thrown only after the model ran, and not always with its usage.
      isOutputBudgetExhaustedError(error) ||
      isHiddenReasoningOnlyEmptyError(error);
    if (!spent) return null;
    const usage = usageAgainstHold(basis, reported, outputTokens, estimatedThinkingTokens);
    const costUsd = usageCostUsd(usage, usage.modelInfo) + toolCredits / CREDITS_PER_USD_COST;
    return costUsd > 0 ? { usage, costUsd, costRecorded: !!billed } : null;
  }

  /**
   * Settle a turn that ended in an error after a provider attempt cost something. The cost of every
   * attempt is claimed from the daily allowance (waiveTurn), and what it does not cover is charged, up to
   * the cost of the last costly attempt. Returns the credits charged; a hold this leaves in place is
   * refunded by the caller's rollback.
   */
  private async settleErroredTurn(
    quest: IChatHistoryItemDocument,
    attempts: AttemptCosts<ReservationUsage>,
    processStartTime: number,
    logger: Logger,
    ending: Pick<IUsageEventRequestMeta, 'stopCause' | 'reasoningEffort' | 'endedInPhase' | 'charsShown'>
  ): Promise<number> {
    const attempt = attempts.last;
    if (!attempt || !this.reservationBasis || !this.reservedPayer || this.reservedPayer.kind === 'platform') return 0;
    quest.creditsUsed = 0;
    try {
      const waivedShare = await this.waiveTurn(logger, 'errored', {
        questId: quest.id,
        model: attempt.usage.modelInfo.id,
        costUsd: attempts.totalUsd,
        stopCause: ending.stopCause,
      });
      const uncoveredUsd = Math.min(attempt.costUsd, attempts.totalUsd * (1 - waivedShare));
      if (uncoveredUsd <= 0 && attempt.costRecorded) return 0;
      const toolCredits = this.chargedToolCredits();
      const chargedToolCredits = Math.min(toolCredits, Math.round(uncoveredUsd * CREDITS_PER_USD_COST));
      const textUsd = attempt.costUsd - toolCredits / CREDITS_PER_USD_COST;
      const uncoveredTextUsd = uncoveredUsd - chargedToolCredits / CREDITS_PER_USD_COST;
      const textChargedShare = textUsd > 0 ? Math.min(1, Math.max(0, uncoveredTextUsd / textUsd)) : 0;
      if (chargedToolCredits === toolCredits) this.stampToolCallCredits(quest);
      await this.settleReservation(
        quest,
        [{ ...attempt.usage, costRecorded: attempt.costRecorded }],
        processStartTime,
        logger,
        'error',
        chargedToolCredits,
        this.endedTurnRequestMeta(quest, ending),
        async () => 1 - textChargedShare
      );
    } catch (settleError) {
      logger.error(`Failed to settle the errored turn for quest ${quest.id}`, settleError);
    }
    // Read back rather than returned by the settlement, which can fail after the balance has moved.
    return quest.creditsUsed ?? 0;
  }

  private stampToolCallCredits(quest: IChatHistoryItemDocument): void {
    if (!quest.promptMeta) return;
    quest.promptMeta.functionCalls = settleToolCallCredits(
      this.withReservedToolCalls(quest.promptMeta.functionCalls ?? []),
      this.toolCreditsMap
    );
  }

  private endedTurnRequestMeta(
    quest: IChatHistoryItemDocument,
    ending: Pick<IUsageEventRequestMeta, 'stopCause' | 'reasoningEffort' | 'endedInPhase' | 'charsShown'>
  ) {
    return buildChatRequestMeta({
      ...ending,
      limiter: this.turnCreditLimiter,
      functionCalls: quest.promptMeta?.functionCalls,
      attachedFiles: quest.promptMeta?.context?.attachedFiles,
    });
  }

  /**
   * The share of a turn that delivered nothing, or ended in an error, that goes uncharged (see
   * claimEmptyTurnWaiver for the limits). A platform-paid turn debits the user nothing and must keep
   * recording its cost, so none of it is.
   */
  private async waiveTurn(
    logger: Logger,
    ending: 'empty' | 'errored',
    turn: { questId: string; model: string; costUsd: number; stopCause: TurnStopCause | undefined }
  ): Promise<number> {
    if (!this.reservedPayer || this.reservedPayer.kind === 'platform') return 0;
    const { keys, resolved } = await this.resolveEntitlementKeys();
    const waivedShare = await claimEmptyTurnWaiver(
      {
        user: this.user,
        hasPaidPlan: resolved && keys.includes(PAID_PLAN_ENTITLEMENT_KEY),
        costUsd: turn.costUsd,
        allowances: this.unchargedAllowances,
      },
      { cache: this.db.caches, logger }
    );
    const label = ending === 'empty' ? 'Empty' : 'Errored';
    logger.warn(
      waivedShare === 1
        ? `[UNCHARGED_TURN] ${label} turn not charged`
        : `[${ending.toUpperCase()}_TURN_CHARGED] ${label} turn charged`,
      { ...turn, waivedShare, userId: this.user.id }
    );
    return waivedShare;
  }

  /**
   * Send Research Mode streaming updates for individual configurations
   */
  private async sendResearchModeStreamUpdate(
    quest: IChatHistoryItemDocument,
    configurationId: string,
    streamedTexts: (string | null | undefined)[],
    completionInfo?: unknown
  ) {
    try {
      // Create a special Research Mode streaming payload
      const payload = {
        action: 'research_mode_stream' as const,
        quest: {
          id: quest.id,
          sessionId: quest.sessionId,
        },
        researchMode: {
          configurationId,
          streamedTexts,
          completionInfo,
        },
      };

      const clientMessageSender = this.clientFrameSender(this.logger);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await clientMessageSender.sendToClient(this.user.id, this.wsHttpsUrl, payload as any);
    } catch (error) {
      this.logger.error(`Failed to send Research Mode stream update for config ${configurationId}:`, error);
    }
  }

  public async fabFilesToMessages(
    fabFileIds: string[],
    quest: IChatHistoryItemDocument,
    embeddingFactory: EmbeddingRuntime,
    message: string,
    attachedFileTokenBudget: number,
    modelInfo: ModelInfo,
    projectContext?: {
      instructionFileIds: ReadonlySet<string>;
      quietIfUnreadable: ReadonlySet<string>;
    }
  ) {
    const scope = this.getScopeFilter(this.user, Permission.read, 'FabFile');
    const lakeAccess = await this.attachmentLakeAccess();
    // Resolve legacy hex IDs by their canonical spelling, while keeping the stored spelling for cleanup.
    const projectIds = projectContext && new Map(fabFileIds.map(id => [canonicalId(id), id]));
    const { files: convertedFabFiles, missingIds } = await fetchAndConvertFabFiles(
      projectIds ? [...projectIds.keys()] : fabFileIds,
      { scope, lakeAccess },
      { db: this.db, storage: this.storage, logger: this.logger }
    );
    const instructionTexts = new Map<string, { authorId: string; text: string }>();
    const {
      userMessages: promptMessages,
      deliveredFileIds,
      fullyDeliveredFileIds,
      fileNotices,
    } = await processFabFilesServer(
      embeddingFactory,
      convertedFabFiles,
      message,
      attachedFileTokenBudget,
      modelInfo,
      async status => {
        this.sendStatusUpdate(quest, status, { statusAt: new Date() });
      },
      {
        db: this.db,
        logger: this.logger,
        storage: this.storage,
        resizeImageForModel: ensureImageWithinDimensionLimit,
        takeProjectInstructionText: projectContext
          ? (file, text) => {
              if (!projectContext.instructionFileIds.has(file.id)) return false;
              instructionTexts.set(file.id, { authorId: file.userId, text });
              return true;
            }
          : undefined,
      }
    );

    // Add file metadata system message if there are files (for tools like edit_image).
    // Also require serveable so the LLM is never told the fabFileId of a
    // held/blocked image (that ID is what makes it reachable via edit_image, etc.).
    const imageFiles = convertedFabFiles.filter(file => isImageAttachment(file.mimeType) && isImageServeable(file));
    if (imageFiles.length > 0) {
      const fileList = imageFiles
        .map(file => `- "${file.fileName}" (fabFileId: ${file.id}, type: ${file.mimeType})`)
        .join('\n');

      promptMessages.unshift({
        role: 'system',
        content: `# Available Files

The user has attached ${imageFiles.length} image file${imageFiles.length > 1 ? 's' : ''} to this conversation:

${fileList}

When the user asks to upload/attach files, delegate via delegate_to_agent with the attachedFiles parameter using the exact filenames and fabFileIds above.
NEVER rename files based on image content — always use the exact filename shown.
When using tools that require file IDs (like edit_image), use the ID shown above.`,
      });
    }

    // An id `getAccessibleFiles` never returned reaches processFabFilesServer as nothing at all, so
    // it can only be reported here. The file name is unknown by definition - the id is what the user
    // and an operator can match against the attachment.
    const allNotices: FabFileNotice[] = [
      ...missingIds
        .filter(id => !projectContext?.quietIfUnreadable.has(id))
        .map(id => projectIds?.get(id) ?? id)
        .map(id => ({
          fabFileId: id,
          fileName: id,
          band: 'unresolved' as const,
          message: `An attached file (id ${id}) could not be found or is no longer accessible, so its content was not sent.`,
          delivered: false,
        })),
      ...fileNotices,
    ];

    if (allNotices.length > 0) {
      promptMessages.unshift({
        role: 'system',
        content: buildAttachmentNoticePrompt(allNotices),
      });
    }

    const result = {
      promptMessages,
      convertedFabFiles,
      deliveredFileIds,
      fullyDeliveredFileIds,
      instructionTexts,
      fileNotices: allNotices,
    };
    return result;
  }

  /**
   * Provide default admin settings for immediate LLM start.
   * Safe defaults that let the system function without waiting for DB.
   */
  private getDefaultAdminSettings(): Partial<Record<SettingKey, string>> {
    return {
      // Feature toggles - default to enabled for best user experience
      EnableMementos: 'true',
      EnableArtifacts: 'true',
      EnableAgents: 'true',
      AutoNameNotebook: 'true',
      EnableMCPServer: 'false',

      // Safety settings - default to secure
      ModerationEnabled: 'false', // Don't block on moderation by default
      enforceCredits: 'true', // Enforce credits by default (secure default)

      // System settings - safe defaults
      SystemFiles: '',

      // Demo keys - will be overridden by real settings when available
      openaiDemoKey: '',
      anthropicDemoKey: '',
      geminiDemoKey: '',
      bflApiKey: '',
      xaiApiKey: '',
      moonshotApiKey: '',
      deepseekApiKey: '',
      ollamaBackend: '',
      EnableOllama: 'false',
    };
  }

  /**
   * The models a chat-delegated subagent may run on: the user's runnable catalog under the rule
   * ChatCompletionInvoke admits the turn's model by (`filterRunnableModels`), plus the turn's own
   * model, which a subagent pinned to anything else falls back to. Fails closed to the turn's
   * model alone when the model configurations cannot be read.
   */
  private async loadSubagentModels(
    models: ModelInfo[],
    turnModel: ModelInfo,
    entitlementKeys: string[],
    logger: Logger
  ): Promise<ModelInfo[]> {
    let configurations: LLMModelConfig[];
    try {
      const setting = await this.db.adminSettings.findOne({ settingName: 'llmModelConfigurations' });
      configurations = Array.isArray(setting?.settingValue) ? (setting.settingValue as LLMModelConfig[]) : [];
    } catch (err) {
      logger.warn('[Delegation] failed to read model configurations; subagents run on the turn model only', err);
      return [turnModel];
    }
    const runnable = filterRunnableModels(
      models,
      configurations,
      this.user.tags ?? [],
      this.user.isAdmin ?? false,
      entitlementKeys
    );
    return runnable.includes(turnModel) ? runnable : [turnModel, ...runnable];
  }

  /**
   * Load admin settings in background (non-blocking).
   * Returns a promise that resolves when real settings are available.
   */
  private async loadAdminSettingsAsync(logger: Logger, processStartTime: number): Promise<Record<string, string>> {
    const adminSettingsStartTime = Date.now();

    try {
      logger.info(`⏱️ [${Date.now() - processStartTime}ms] Background admin settings fetch started`);

      // skipCache: the billing/access flags in this map gate money, and this process outlives an
      // admin write made by another one. One read here, once per turn - not per chunk.
      const adminSettings = await getSettingsMap(this.db, { logger, skipCache: true });

      const fetchTime = Date.now() - adminSettingsStartTime;
      logger.info(`⏱️ [${Date.now() - processStartTime}ms] Background admin settings completed in ${fetchTime}ms`);

      return adminSettings;
    } catch (error) {
      logger.warn(`Background admin settings fetch failed after ${Date.now() - adminSettingsStartTime}ms:`, error);
      // A stale-but-real map beats fabricated defaults here: getDefaultAdminSettings() hardcodes
      // enforceCredits 'true', which would charge a self-host deployment whose admin turned metering off.
      // Fall back to the cached map, and to the defaults only when there is no cached map either.
      try {
        return await getSettingsMap(this.db, { logger });
      } catch (cacheError) {
        logger.warn('Cached admin settings fallback failed too; using defaults:', cacheError);
        return this.getDefaultAdminSettings();
      }
    }
  }

  private async buildOptimizedFeatures(
    adminSettings: Record<string, string>,
    enableMementos: boolean | undefined,
    enableAgents: boolean,
    projectId?: string,
    optimizedFeatureList: featureNames[] = [],
    organization?: IOrganizationDocument | null,
    systemPromptText?: string,
    forceKnowledgeRetrieval?: boolean,
    retrievalTags?: string[],
    citationStyle?: 'named' | 'indexed',
    retrievalFilter?: RetrievalExclusionOptions,
    lakeScopeExplicit?: boolean,
    /** Already vetted against the request's authenticated principal by the caller - see ChatCompletionProcess's call site. */
    preauthorizedLakeIds?: string[],
    /** Already vetted against the request's authenticated principal by the caller (vetReaderConsentDatalakeTags). */
    readerConsentDatalakeTags?: string[],
    includeLibraryFiles?: boolean
  ) {
    const adminSettingsEnableMementos = getSettingsValue('EnableMementos', adminSettings);
    const adminSettingsEnableAgents = getSettingsValue('EnableAgents', adminSettings);
    const adminSettingsEnableLakeMemory = getSettingsValue('EnableLakeMemory', adminSettings);
    const adminSettingsAutoNameNotebook = getSettingsValue('AutoNameNotebook', adminSettings);

    // Only build features that are in the optimized list
    this.logger.log(`🛠️ Building optimized features: ${optimizedFeatureList.join(', ')}`);

    // Always-available lightweight features
    if (optimizedFeatureList.includes('slack')) {
      this.features.set('slack', new SlackFeature(this));
    }

    if (optimizedFeatureList.includes('summarizeNotebook')) {
      this.features.set('summarizeNotebook', new SummarizeNotebookFeature(this));
    }

    if (optimizedFeatureList.includes('contextSummarization')) {
      this.features.set('contextSummarization', new ContextSummarizationFeature(this));
    }

    // Conditional features - only build if requested AND enabled. Memento gating for BOTH
    // pipelines lives in resolveMementoGates (#1319): V1 needs explicit request intent plus
    // the admin setting; V2 rides the per-user opt-in but an explicit `enableMementos: false`
    // from the caller now disables it too - on the read side (the feature is never registered,
    // so nothing injects) and the write side (the flags below never fire). The two remain
    // mutually exclusive at inject time - MementoFeature picks which.
    //
    // MUST go through isExperimentalFeatureEnabled: `preferences.experimentalFeatures` is a Mongoose
    // Map at runtime, so reading it with dot access silently yields undefined and the feature never
    // runs. That is exactly the bug this line used to have - V2 memory was never injected into a
    // prompt even for a user who had opted in.
    const enableMementosV2 = isExperimentalFeatureEnabled(this.user, 'enableMementosV2');
    const mementoGates = resolveMementoGates(enableMementos, Boolean(adminSettingsEnableMementos), enableMementosV2);
    if (optimizedFeatureList.includes('mementos') && (mementoGates.v1 || mementoGates.v2)) {
      this.logger.log(`  - Enabling Mementos feature${mementoGates.v2 ? ' (V2 opt-in)' : ''}`);
      // Resolve the WRITE gates here, where the request flag, admin setting, and per-user opt-in
      // are all in scope, and hand them to the feature. Without explicit flags, the completion
      // event carried none and the subscriber defaulted V1 on - so chat kept writing V1 mementos
      // for a V2 user even with V1 off.
      this.features.set(
        'mementos',
        new MementoFeature(this, {
          writeV1: mementoGates.v1,
          writeV2: mementoGates.v2,
        })
      );
    }

    if (optimizedFeatureList.includes('autoNameSession') && adminSettingsAutoNameNotebook) {
      this.logger.log('  - Enabling AutoNameSession feature');
      this.features.set('autoNameSession', new AutoNameSessionFeature(this, adminSettingsAutoNameNotebook));
    }

    // Agent feature initialization
    if (optimizedFeatureList.includes('agentDetection') && enableAgents && adminSettingsEnableAgents) {
      this.logger.log('  - Enabling AgentDetection feature');
      this.features.set('agentDetection', new AgentDetectionFeature(this));
    }

    // Skills feature - expands `/skill-name args` invocations into the system
    // prompt. Always on when the optimized list requests it AND the host has
    // wired the skill repository (db.skills is optional, see ChatCompletionFeatures).
    if (optimizedFeatureList.includes('skills') && this.db.skills) {
      this.logger.log('  - Enabling Skills feature');
      this.features.set('skills', new SkillsFeature(this));
    }

    // Project feature - only if needed and available
    if (projectId) {
      const project = await this.db.projects.shareable.findAccessibleById(this.user, projectId);
      if (project) {
        this.logger.log('  - Enabling Project feature');
        this.features.set('project', new ProjectFeature(this, project));
      }
    }

    // Organization prompt feature - always enabled if user has an organization with a system prompt.
    // Injects organization-level context for enterprise customers (a firm scoping its assistant to a domain).
    // Use the organization from the current session context (passed in), not the user's default org.
    if (organization?.systemPrompt) {
      this.logger.log(`  - Enabling OrganizationPrompt feature for "${organization.name}"`);
      this.features.set('organizationPrompt', new OrganizationPromptFeature(this, organization));
    }

    // Per-lake system prompts are injected RETRIEVAL-SCOPED, not as an always-on feature (#1108):
    // a lake's prompt rides only turns that actually use that lake. Forced retrieval attaches it in
    // KnowledgeRetrievalFeature; the model-driven path attaches it in the search/retrieve knowledge
    // tools. The old always-on DataLakePromptFeature injected every trusted lake's prompt into every
    // turn (org-wide invisible steering) and has been removed.

    // Session prompt feature - generic per-session system prompt (e.g. product
    // surfaces that scope a session's behavior without a project record).
    if (systemPromptText?.trim()) {
      this.logger.log('  - Enabling SessionPrompt feature');
      this.features.set('sessionPrompt', new SessionPromptFeature(this, systemPromptText));
    }

    // Forced knowledge retrieval - generic per-session grounding (e.g. reference
    // products that must always answer from a curated lake with citations).
    if (forceKnowledgeRetrieval) {
      this.logger.log('  - Enabling KnowledgeRetrieval (forced) feature');
      this.features.set(
        'knowledgeRetrieval',
        new KnowledgeRetrievalFeature(
          this,
          retrievalTags,
          citationStyle,
          retrievalFilter,
          preauthorizedLakeIds,
          lakeScopeExplicit,
          readerConsentDatalakeTags,
          includeLibraryFiles
        )
      );

      // Lake memory hot-card (#1440) rides the same Data-Lake toggle: a durable identity/context layer
      // alongside the forced chunk retrieval. Gated on the SAME `EnableLakeMemory` flag as the producer,
      // so the flag is a complete kill-switch for BOTH sides: turning it off stops new extraction AND
      // stops injecting already-extracted beliefs (otherwise a lake extracted while it was on would keep
      // being read forever). Also needs the host to have wired the app-layer ledger read.
      if (adminSettingsEnableLakeMemory && this.recallLakeMemory) {
        this.logger.log('  - Enabling LakeMemory (hot-card) feature');
        this.features.set('lakeMemory', new LakeMemoryFeature(this, retrievalTags, retrievalFilter, lakeScopeExplicit));
      }
    }

    this.logger.log(`🛠️ Features enabled: ${Array.from(this.features.keys()).join(', ')}`);
  }

  /**
   * Gather all data sources: system files, session files, message files, URLs, and fab files.
   * Handles caching of system file IDs, deduplication, and parallel URL/fab file processing.
   */
  private async buildDataSources({
    fileInputsAllowed = true,
    defaultAdminSettings,
    sessionFabFileIds,
    messageFileIds,
    sessionKnowledgeIds,
    deferredKnowledgeIds = [],
    message,
    maxTokens,
    attachedFileTokenBudget,
    quest,
    embeddingFactory,
    modelInfo,
    logger,
    processStartTime,
    excludeUserSystemFiles = false,
  }: {
    fileInputsAllowed?: boolean;
    defaultAdminSettings: Record<string, string>;
    sessionFabFileIds: string[];
    messageFileIds: string[];
    sessionKnowledgeIds: string[];
    /** Subset of `sessionKnowledgeIds` to leave OUT of the inline merge and defer to retrieval
     *  (resolveCorpusInlinePlan). Full `sessionKnowledgeIds` is still reported in logs/telemetry. */
    deferredKnowledgeIds?: string[];
    message: string;
    maxTokens: number;
    attachedFileTokenBudget: number;
    quest: IChatHistoryItemDocument;
    embeddingFactory: EmbeddingRuntime;
    modelInfo: ModelInfo;
    logger: Logger;
    processStartTime: number;
    /** Set for a turn whose prompt the user did not author (request-level disableUserIntegrations). */
    excludeUserSystemFiles?: boolean;
  }): Promise<{
    urlMessages: IMessage[];
    remainingUserPrompt: string;
    fabMessages: IMessage[];
    convertedFabFiles: Array<{ id: string; fileName: string; mimeType: string; fileSize?: number }>;
    globalSystemFileIds: string[];
    enabledSystemFileIds: string[];
    allFileIdsBeforeDedup: string[];
    dedupedFileIds: string[];
    featureContextMessages: { [name: string]: IMessage[] };
    /** The `sessionKnowledgeIds` subset NOT deferred to retrieval AND actually delivered into a
     *  prompt message this turn (excludes a file silently dropped by processFabFilesServer -
     *  audio, an unserveable image, an unsupported/corrupted file) - the set the knowledge tools
     *  can truthfully call "already in the conversation above". */
    actuallyInlinedKnowledgeIds: string[];
    /** Subset of `actuallyInlinedKnowledgeIds` whose ENTIRE content is in the prompt, not a cosine
     *  excerpt or a truncated-to-budget head - the set the knowledge tools can truthfully call
     *  "you already have everything, no need to search/retrieve further" for (#1163 review: the
     *  wording was claiming this for a merely-inlined file, which can still be a partial delivery). */
    fullyInlinedAttachmentIds: string[];
    /** User-facing lines for every attachment that did not arrive intact, already said to the model
     *  in a system message inside `fabMessages`. Stored on the quest so the transcript says the same
     *  thing - an attachment must never fail silently (#2228). */
    attachmentNotices: string[];
    /** The same notices before they were flattened to prose. Carries `band`, which is the only thing
     *  separating "this id resolved to no document" from "this live file could not be inlined this
     *  turn" - a distinction `attachmentNotices` and `attachmentDelivery.droppedIds` both lose, and
     *  which `scrubMissingKnowledgeIds` must have before it detaches anything. */
    fileNotices: FabFileNotice[];
    /** Affirmative delivery report - the counts behind the notices, and the only record of a turn
     *  whose attachments ALL arrived (which produces no notices at all). `undefined` when the turn
     *  carried no attachments, so a caller can tell "none sent" from "none arrived". */
    attachmentDelivery?: IAttachmentDelivery;
  }> {
    // Load feature contexts in parallel with data sources
    const featureContextPromise = Promise.all(
      Array.from(this.features.entries()).map(async ([key, feature]) => {
        const featureContextIndividualStartTime = Date.now();
        try {
          const messages = await feature.getContextMessages(
            quest,
            embeddingFactory,
            message,
            modelInfo,
            attachedFileTokenBudget
          );

          const elapsed = Date.now() - featureContextIndividualStartTime;
          logger.info(
            `⏱️ [${Date.now() - processStartTime}ms] Feature '${key}' context messages (${
              messages.length
            } messages) retrieved in ${elapsed}ms`
          );

          return [key, messages] as [string, IMessage[]];
        } catch (error) {
          logger.error(`Feature '${key}' context loading failed:`, error);
          return [key, []] as [string, IMessage[]];
        }
      })
    );

    // Cache system file IDs to avoid redundant parsing
    const systemFilesCacheKey = `system-files-${this.user.id}`;
    if (!this.systemFilesCache) {
      this.systemFilesCache = new Map();
    }

    let globalSystemFileIds: string[];
    let enabledSystemFileIds: string[];

    const cachedSystemFiles = this.systemFilesCache.get(systemFilesCacheKey);
    if (cachedSystemFiles) {
      [globalSystemFileIds, enabledSystemFileIds] = cachedSystemFiles;
    } else {
      globalSystemFileIds =
        (getSettingsValue('SystemFiles', defaultAdminSettings) || undefined)
          ?.split(',')
          .map((id: string) => id.trim()) ?? [];
      enabledSystemFileIds = (this.user.systemFiles ?? []).filter(file => file.enabled).map(file => file.fileId);
      this.systemFilesCache.set(systemFilesCacheKey, [globalSystemFileIds, enabledSystemFileIds]);
    }
    if (excludeUserSystemFiles) enabledSystemFileIds = [];

    // Cache the configured IDs above, then apply this turn's admission without poisoning the cache.
    if (!fileInputsAllowed) enabledSystemFileIds = [];

    // Defer the retrievable-corpus subset out of the inline set (resolveCorpusInlinePlan); the
    // offered search_knowledge_base tool fetches those on demand. Only knowledge IDs are affected -
    // message/session fab files and system files always inline.
    const deferred = new Set(deferredKnowledgeIds);
    const inlineKnowledgeIds = fileInputsAllowed ? sessionKnowledgeIds.filter(id => !deferred.has(id)) : [];

    // Pre-compute file dedup (synchronous) before deciding whether to skip
    const allFileIdsBeforeDedup = [
      ...(fileInputsAllowed ? sessionFabFileIds : []),
      ...(fileInputsAllowed ? messageFileIds : []),
      ...enabledSystemFileIds,
      ...globalSystemFileIds,
      ...inlineKnowledgeIds,
    ];
    const dedupedFileIds = Array.from(new Set(allFileIdsBeforeDedup));

    let fabMessages: IMessage[] = [];
    let convertedFabFiles: Array<{ id: string; fileName: string; mimeType: string; fileSize?: number }> = [];
    let fabResultPromise: Promise<Awaited<ReturnType<typeof this.fabFilesToMessages>> | undefined> =
      Promise.resolve(undefined);

    // URL processing runs regardless of whether there are files
    const urlResultPromise = processUrlsFromPrompt(
      message,
      maxTokens,
      this.user.id,
      async status => {
        this.sendStatusUpdate(quest, status, { statusAt: new Date() });
      },
      logger
    );

    if (dedupedFileIds.length > 0) {
      // Full data sources processing path
      const fabFilesStartTime = Date.now();

      logger.info('🔍 System Prompt Sources:', {
        globalSystemFiles: globalSystemFileIds,
        userSystemFiles: enabledSystemFileIds,
        sessionKnowledgeIds,
        messageFileIds,
        allFileIdCount: dedupedFileIds.length,
      });

      if (dedupedFileIds.length > 10) {
        this.sendStatusUpdate(quest, `Processing ${dedupedFileIds.length} data sources...`, { statusAt: new Date() });
      }

      const duplicateCount = allFileIdsBeforeDedup.length - dedupedFileIds.length;
      if (duplicateCount > 0) {
        logger.warn(`⚠️ Found ${duplicateCount} duplicate file IDs in system prompts`, {
          beforeDedup: allFileIdsBeforeDedup.length,
          afterDedup: dedupedFileIds.length,
          duplicates: allFileIdsBeforeDedup.filter((id, index) => allFileIdsBeforeDedup.indexOf(id) !== index),
        });
      }

      // Start fab file processing (awaited in parallel with URL and feature contexts below)
      fabResultPromise = this.fabFilesToMessages(
        dedupedFileIds,
        quest,
        embeddingFactory,
        message,
        attachedFileTokenBudget,
        modelInfo
      ).then(result => {
        logger.info(
          `⏱️ [${Date.now() - processStartTime}ms] Data sources processed in ${Date.now() - fabFilesStartTime}ms (${dedupedFileIds.length} files)`
        );
        return result;
      });
    } else {
      logger.info(`⏱️ [${Date.now() - processStartTime}ms] Data sources: no files, URL-only fast path`);
    }

    // Await all three in parallel: URL processing, feature contexts, and fab file processing
    const [urlResult, featureContextResults, fabResult] = await Promise.all([
      urlResultPromise,
      featureContextPromise,
      fabResultPromise,
    ]);
    if (fabResult) {
      fabMessages = fabResult.promptMessages;
      convertedFabFiles = fabResult.convertedFabFiles;
    }
    const featureContextMessages: { [name: string]: IMessage[] } = Object.fromEntries(featureContextResults);

    // The intersection with `inlineKnowledgeIds` (not `fabResult.deliveredFileIds` alone) matters:
    // `deliveredFileIds` covers every id `fabFilesToMessages` was given (session/message/system
    // files too), and a knowledge id can be IN `inlineKnowledgeIds` but still end up undelivered
    // (audio, an unserveable image, an unsupported/corrupted file - see processFabFilesServer).
    // Only a knowledge id present in BOTH sets actually has its content in the prompt right now.
    const deliveredKnowledgeIds = new Set(fabResult?.deliveredFileIds ?? []);
    const actuallyInlinedKnowledgeIds = inlineKnowledgeIds.filter(id => deliveredKnowledgeIds.has(id));
    const fullyDeliveredKnowledgeIds = new Set(fabResult?.fullyDeliveredFileIds ?? []);
    const fullyInlinedAttachmentIds = actuallyInlinedKnowledgeIds.filter(id => fullyDeliveredKnowledgeIds.has(id));

    const fileNotices: FabFileNotice[] = fabResult?.fileNotices ?? [];
    let attachmentDelivery: IAttachmentDelivery | undefined;
    if (dedupedFileIds.length > 0) {
      // The one line a production attachment report is read from: what was asked for, what actually
      // reached the model, and why the rest did not. Requested-minus-delivered is computed here (not
      // taken from the notice list) so the counts stay true even if a drop site stops reporting.
      const delivered = new Set(fabResult?.deliveredFileIds ?? []);
      const droppedIds = dedupedFileIds.filter(id => !delivered.has(id));
      const bandTally = fileNotices.reduce<Record<string, number>>((acc, notice) => {
        acc[notice.band] = (acc[notice.band] ?? 0) + 1;
        return acc;
      }, {});
      attachmentDelivery = {
        // Counts everything handed to fabFilesToMessages - the turn's own attachments AND the
        // session/message/system files inlined alongside them. So `delivered > 0` is not by itself
        // proof that a CALLER's attachment arrived; `droppedIds` is what answers that exactly.
        requested: dedupedFileIds.length,
        delivered: delivered.size,
        fullyDelivered: fullyDeliveredKnowledgeIds.size,
        dropped: droppedIds.length,
        droppedIds,
      };
      const summary = { ...attachmentDelivery, bands: bandTally };
      if (droppedIds.length > 0 || fileNotices.length > 0) {
        logger.warn('📎 Attachment delivery summary', summary);
      } else {
        logger.info('📎 Attachment delivery summary', summary);
      }
    }

    return {
      urlMessages: urlResult.userMessages,
      remainingUserPrompt: urlResult.remainingPrompt,
      fabMessages,
      convertedFabFiles,
      globalSystemFileIds,
      enabledSystemFileIds,
      allFileIdsBeforeDedup,
      dedupedFileIds,
      featureContextMessages,
      actuallyInlinedKnowledgeIds,
      fullyInlinedAttachmentIds,
      attachmentNotices: toAttachmentNoticeStrings(fileNotices),
      fileNotices,
      attachmentDelivery,
    };
  }

  /**
   * Records a blocked prompt's hit and returns the error to throw: the original, or a copy whose
   * message warns how close the account is to being rate-limited.
   */
  private async recordPromptModerationHit(
    source: 'openai' | 'bedrock',
    flag: FlaggedContentError,
    questId: string,
    logger: Logger
  ): Promise<FlaggedContentError> {
    const warning = await this.recordModerationHit(source, flag.categories, questId, logger, flag.scores);
    return warning ? new FlaggedContentError(`${flag.message}\n\n${warning}`, flag.categories, flag.scores) : flag;
  }

  /** Records the hit and escalates per the policy. Returns the strike warning for the user, if any. */
  private async recordModerationHit(
    source: ModerationHitSource,
    categories: string[],
    questId: string,
    logger: Logger,
    scores?: Record<string, number>
  ): Promise<string | null> {
    try {
      const hit = { at: new Date(), categories, source, questId, strike: isModerationStrike({ categories, scores }) };
      const decision = await applyModerationHit({ users: this.db.users, userId: this.user.id, hit });
      logger.warn(
        `[Moderation] User ${this.user.id} flagged by ${source}` +
          (categories.length ? ` (${categories.join(', ')})` : '') +
          (hit.strike ? '' : ' [not a strike]') +
          `; ${decision.hitsInWindow} strike(s) in window -> status ${decision.status}`
      );
      this.sendModerationEscalationAlert(moderationEscalationAlert(this.user.id, hit, decision), logger);
      return moderationStrikeWarning(hit, decision);
    } catch (recordError) {
      logger.error(`[Moderation] Failed to record ${source} moderation hit for user ${this.user.id}:`, recordError);
      return null;
    }
  }

  /**
   * Whether the key that authenticated this turn is excepted from every category the check
   * flagged. Only an API-key turn can be, and a failed lookup keeps the block.
   */
  private async keyModerationExceptionApplies(
    source: 'openai' | 'bedrock',
    categories: string[],
    questId: string,
    logger: Logger
  ): Promise<boolean> {
    const userApiKeys = this.db.userApiKeys;
    if (!this.turnApiKeyId || !userApiKeys) return false;
    try {
      const keyCategories = await findKeyModerationExceptionCategories(this.turnApiKeyId, this.user.id, {
        userApiKeys,
      });
      if (!moderationExceptionCovers(categories, keyCategories)) return false;
    } catch (lookupError) {
      logger.warn(`[Moderation] Key exception lookup failed for quest ${questId}; keeping the block`, lookupError);
      return false;
    }
    logger.info(`[Moderation] Quest ${questId} continued under its API key exception`, {
      source,
      categories,
      apiKeyId: this.turnApiKeyId,
    });
    return true;
  }

  /** Fire-and-forget: alert delivery never delays or fails the chat request. */
  private sendModerationEscalationAlert(alert: ModerationEscalationAlert | null, logger: Logger): void {
    const notify = this.notifyModerationEscalation;
    if (!alert || !notify) return;
    void Promise.resolve()
      .then(() => notify(alert))
      .catch(alertError =>
        logger.warn(`[Moderation] Failed to send the escalation alert for user ${this.user.id}:`, alertError)
      );
  }

  private getBedrockGuardrailsService(
    guardrailId: string,
    guardrailVersion: string,
    logger: Logger
  ): BedrockGuardrailsService {
    const key = `${guardrailId}:${guardrailVersion}`;
    if (!this._bedrockSvc.has(key)) {
      this._bedrockSvc.set(key, new BedrockGuardrailsService(guardrailId, guardrailVersion, logger));
    }
    return this._bedrockSvc.get(key)!;
  }
}
